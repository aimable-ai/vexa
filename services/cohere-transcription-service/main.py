"""Batch transcription on Cohere Transcribe 2 (AIM-3036), with the Whisper worker's API:
POST /v1/audio/transcriptions (multipart `file`, optional `hotwords` and `language`) -> verbose_json with word times.
`language` may list several ("nl,en"): Cohere then picks the likeliest of those and writes in it.

Cohere takes no hint words, so names are fixed per 35 s chunk (names.py): the plain beam-4 text is kept, a boosted
decode (boost.py) and Dutch sound-alike matching propose hint names, and Cohere's own score on the chunk's audio
decides each swap. Word times come from Cohere's alignment heads on the final text.
"""
import asyncio
import hmac
import logging
import os
import subprocess
import zlib
import threading
import time
from collections import OrderedDict, deque
from contextlib import contextmanager, nullcontext

import numpy as np
import torch
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor, CompileConfig, LogitsProcessorList

import names
import silence
from boost import NameBoost

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("cohere-transcription")

MODEL_ID = os.getenv("MODEL_ID", "CohereLabs/cohere-transcribe-2.0")
MODEL_REVISION = os.getenv("MODEL_REVISION", "48365bd792a8542f8a833ee468c261106a9dc80d")
API_TOKEN = os.getenv("API_TOKEN", "").strip()
DEFAULT_LANGUAGE = os.getenv("DEFAULT_LANGUAGE", "").strip() or None  # empty: Cohere writes whatever language it hears
CHUNKS_PER_BATCH = int(os.getenv("CHUNKS_PER_BATCH", "4"))
BEAMS = int(os.getenv("BEAMS", "4"))
BOOST_ALPHA = float(os.getenv("BOOST_ALPHA", "2"))
LIVE_BEAMS = int(os.getenv("LIVE_BEAMS", "1"))
NAME_BONUS = float(os.getenv("NAME_BONUS", "10"))  # 10 with names.STOP_PENALTY: more names, no more false ones (AIM-3036 hill climb)
# Live has no boosted decode; 0.65 finds more names live (+9 of 178 held-out) but adds ~1 false name per 2 meetings
LIVE_FUZZY_MIN = float(os.getenv("LIVE_FUZZY_MIN", str(names.FUZZY_MIN)))
SAMPLE_RATE = 16000
DEVICE = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
# The GPU is shared with the PII service and the Whisper workers: past this cap a request fails here instead of
# starving them (peak measured ~5.7 GB with 4 chunks per batch).
GPU_MEMORY_GB = float(os.getenv("GPU_MEMORY_GB", "7"))
if DEVICE == "cuda":
    torch.cuda.set_per_process_memory_fraction(min(1.0, GPU_MEMORY_GB * 2**30 / torch.cuda.get_device_properties(0).total_memory))

proc = AutoProcessor.from_pretrained(MODEL_ID, revision=MODEL_REVISION)
model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL_ID, revision=MODEL_REVISION, dtype=torch.bfloat16).to(DEVICE).eval()
tok = proc.tokenizer
# Cohere's decoder natively predicts the <|lang|> token at step 5 right after <|verbatim|>.
# Precompute the 5-token prefix and candidate language token ids once so language detection reuses `enc` in one step.
_LID_LANGS = ("ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh")
_LID_PREFIX = proc.apply_transcription_request(np.zeros(SAMPLE_RATE, dtype=np.float32), language=None)["decoder_input_ids"][0, :-1].to(DEVICE)
_LID_IDS = torch.tensor(
    [proc.apply_transcription_request(np.zeros(SAMPLE_RATE, dtype=np.float32), language=l)["decoder_input_ids"][0, -1].item() for l in _LID_LANGS],
    dtype=torch.long, device=DEVICE,
)
# A dictation's final pass leaves its candidate languages only for this much speech and this sure of another one.
ESCAPE_SECONDS = 5
ESCAPE_PROBABILITY = 0.95
LIVE_MODEL = "cohere-live"  # the bot's `model` for live windows
DICTATE_MODEL = "cohere-dictate"  # dictation's final pass: a person waits for it, so a full decode ahead of recordings
# Live windows decode on a static cache with a compiled decoder step (CUDA only; MPS can't compile this model):
# the step is mostly launch overhead, so this ~1.7x faster per window on pii. Recordings stay eager (NameBoost).
# No CUDA graphs: they gain nothing here and must be recorded in one thread, while each request runs in its own.
LIVE_GEN = dict(cache_implementation="static", compile_config=CompileConfig(dynamic=True, mode="default")) if DEVICE == "cuda" else {}
LIVE_GROUP = int(os.getenv("LIVE_GROUP", "4"))  # live windows decoded together in one GPU turn
recordings = threading.Lock()  # one post-meeting recording at a time (live windows still go first)
waiting = threading.Condition()  # guards the GPU flag, the live queue and the results; notified on every change
gpu_busy = False
live_waiting = 0
live_queue: list[dict] = []  # live windows not yet decoded, oldest first
# Speculative live decode: the bot resends a speaker's window from the same start every ~2 s, so its first second is
# byte-identical to the previous window's. That window's text is the draft; the model checks it in one pass.
drafts: OrderedDict = OrderedDict()  # first second of a live window -> its last text
GPU_SHARE_MAX = float(os.getenv("GPU_SHARE_MAX", "0.8"))  # under overload, leave the PII service the rest of the GPU
RECORDING_MAX_WAIT = float(os.getenv("RECORDING_MAX_WAIT", "2"))  # seconds a recording step gives way to live windows
holds: deque = deque()  # (start, end) of our GPU turns in the last 10 s


acct = threading.local()  # per request (one thread each): seconds holding the GPU and seconds waiting for it


@contextmanager
def gpu_turn(live: bool, skip=None):
    """One user of the GPU at a time. Live windows go first: a recording waits before each GPU step while any live
    window is waiting, but at most RECORDING_MAX_WAIT, so a recording still finishes under constant live load.
    Yields whether this caller got the turn: not if `skip()` (checked under `waiting`) became true while it waited."""
    global live_waiting, gpu_busy
    t = time.time()
    with waiting:
        if live:
            live_waiting += 1
        else:
            waiting.wait_for(lambda: live_waiting == 0, timeout=RECORDING_MAX_WAIT)
        waiting.wait_for(lambda: not gpu_busy or (skip is not None and skip()))
        skipped = skip is not None and skip()  # else the GPU is free
        if skipped:
            if live:
                live_waiting -= 1
                waiting.notify_all()
        else:
            gpu_busy = True
    if skipped:
        acct.wait = getattr(acct, "wait", 0.0) + time.time() - t
        yield False
        return
    held = None
    live_counted = live
    try:
        now = time.time()
        while holds and holds[0][1] < now - 10:
            holds.popleft()
        busy = sum(e - max(s, now - 10) for s, e in holds)
        if 0 < GPU_SHARE_MAX < 1 and busy > GPU_SHARE_MAX * 10:  # rest so these 10 s plus the rest stay at the cap
            time.sleep(busy / GPU_SHARE_MAX - 10)
        held = time.time(); acct.wait = getattr(acct, "wait", 0.0) + held - t
        if live_counted:
            with waiting:
                live_waiting -= 1
                live_counted = False
                waiting.notify_all()
        yield True
    finally:
        if held is not None:
            end = time.time()
            holds.append((held, end))
            acct.gpu = getattr(acct, "gpu", 0.0) + end - held
        with waiting:
            if live_counted:
                live_waiting -= 1
            gpu_busy = False
            waiting.notify_all()
app = FastAPI(title="Cohere transcription service", docs_url=None, redoc_url=None)


def check_token(request: Request) -> None:
    if not API_TOKEN:
        return
    auth = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
    key = request.headers.get("X-API-Key", "")
    if not (hmac.compare_digest(key.encode(), API_TOKEN.encode()) or hmac.compare_digest(auth.encode(), API_TOKEN.encode())):
        raise HTTPException(status_code=401, detail="Invalid or missing API token")


def decode_audio(data: bytes) -> np.ndarray:
    # aresample follows container packet timestamps so WebM recordings with dropped Opus frames stay synced with
    # the wall clock (~0.06 s vs ~40 s/hr drift), matching aimable-platform's MP4 mux (AIM-2937). Contiguous WAVs pass through unchanged.
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", "pipe:0", "-af", "aresample=async=1000:min_comp=0.03",
         "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "pipe:1"],
        input=data, capture_output=True, check=True,
    ).stdout
    return np.frombuffer(out, dtype=np.float32)


@torch.inference_mode()
def _detect_languages(enc, candidates: list) -> list[tuple[str, float, str, float]]:
    """Native 1-step decoder language ID reusing `enc`, per chunk: (iso_code, probability) picked among the chunk's
    candidate languages when it has them (a tuple), then the same for all languages. The probability stays the one
    over all languages: callers lock a language on it, and over two candidates it would never fall below 0.5."""
    n = enc.last_hidden_state.shape[0]
    ids = _LID_PREFIX.unsqueeze(0).expand(n, -1)
    logits = model(encoder_outputs=enc, decoder_input_ids=ids).logits[:, -1, :].float()
    probs = torch.softmax(logits, -1)[:, _LID_IDS]
    pick = probs.clone()
    for k, c in enumerate(candidates):
        if isinstance(c, tuple):
            pick[k] = torch.where(torch.tensor([lang in c for lang in _LID_LANGS], device=probs.device), pick[k], -1.0)
    best_i = pick.argmax(-1)
    best_p = probs.gather(1, best_i[:, None])[:, 0]
    free_p, free_i = probs.max(-1)
    return [(_LID_LANGS[i.item()], float(p.item()), _LID_LANGS[fi.item()], float(fp.item()))
            for i, p, fi, fp in zip(best_i, best_p, free_i, free_p)]


def _texts(seqs) -> list[str]:
    return [t.strip() for t in proc.decode(seqs.sequences if hasattr(seqs, "sequences") else seqs, skip_special_tokens=True)]


@torch.inference_mode()
def _scores(enc, row: int, prompt: list[int], texts: list[str]) -> list[float]:
    """Cohere's log-probability of each text on chunk `row` (teacher forcing on the kept encoder output)."""
    eos, pad = tok.eos_token_id, tok.pad_token_id
    seqs = [prompt + tok(t, add_special_tokens=False).input_ids + [eos] for t in texts]
    out = []
    for s in range(0, len(seqs), 16):
        part = seqs[s:s + 16]; n = len(part); L = max(map(len, part))
        ids = torch.full((n, L), pad, dtype=torch.long); mask = torch.zeros((n, L), dtype=torch.long)
        for k, q in enumerate(part):
            ids[k, :len(q)] = torch.tensor(q); mask[k, :len(q)] = 1
        ids, mask = ids.to(DEVICE), mask.to(DEVICE)
        e = type(enc)(last_hidden_state=enc.last_hidden_state[row:row + 1].expand(n, -1, -1),
                      attention_mask=enc.attention_mask[row:row + 1].expand(n, -1) if enc.attention_mask is not None else None)
        logits = model(encoder_outputs=e, decoder_input_ids=ids[:, :-1], decoder_attention_mask=mask[:, :-1]).logits.float()
        lp = torch.log_softmax(logits, -1).gather(-1, ids[:, 1:, None])[..., 0]
        keep = mask[:, 1:].clone(); keep[:, :len(prompt) - 1] = 0  # transcript tokens and end only
        out += (lp * keep).sum(-1).tolist()
    return out


def looped(text: str) -> bool:
    """A decode stuck repeating itself ("Hard. Hard. Hard. ..."), which this model does on long near-silent
    chunks: text that compresses far better than speech does (Whisper's compression-ratio test)."""
    raw = text.encode()
    return len(raw) > 40 and len(raw) / len(zlib.compress(raw)) > 2.4


def transcribe(audio: np.ndarray, hotwords: str, language: str | tuple | None, live: bool = False, dictate: bool = False) -> dict:
    """Batch: beam search, names proposed by the boosted decode and sound-alike matching. Live (short windows the bot
    resubmits every ~2 s): faster decode, sound-alike proposals only. A swap on a word cut off at the window's end
    does not reach the live transcript: the bot only confirms words two consecutive windows agree on.
    A live window keeps the GPU for its whole (short) run; a recording gives way between its GPU steps, and is
    transcribed without its long stretches of silence or noise; speech that got no words is decoded again (silence.py)."""
    if live:
        key = hash(audio[:SAMPLE_RATE].tobytes()) if len(audio) > SAMPLE_RATE else None
        job = {"audio": audio, "hotwords": hotwords, "language": language, "key": key}
        with waiting:
            job["draft"] = drafts.get(key, "")
            live_queue.append(job)
        # a window another window's group takes along needs no turn of its own: it waits for that group's result
        with gpu_turn(True, skip=lambda: job.get("taken", False)) as turn:
            if turn:
                with waiting:
                    # windows with a draft together (one without empties the group's draft), then nearest in length:
                    # a group pads to its longest window
                    others = sorted((j for j in live_queue if j is not job),
                                    key=lambda j: (bool(j["draft"]) != bool(job["draft"]), abs(len(j["audio"]) - len(audio))))
                    group = [job] + others[:LIVE_GROUP - 1]
                    live_queue[:] = [j for j in live_queue if all(j is not g for g in group)]  # by identity: jobs hold arrays
                    for j in group:
                        j["taken"] = True
                    waiting.notify_all()
                try:
                    try:
                        results = _transcribe_live(group)
                    except Exception:  # one bad window must not fail the others: each is decoded on its own
                        if len(group) == 1:
                            raise
                        logger.warning("live group of %d failed, each window decoded on its own", len(group), exc_info=True)
                        results = []
                        for j in group:
                            try:
                                results += _transcribe_live([j])
                            except Exception as exc:
                                results.append(exc)
                    with waiting:
                        for j, r in zip(group, results):
                            if isinstance(r, Exception):
                                j["error"] = r
                                continue
                            j["result"] = r
                            if j["key"] is not None:
                                drafts[j["key"]] = r["text"]; drafts.move_to_end(j["key"])
                        while len(drafts) > 1000:
                            drafts.popitem(last=False)
                finally:  # the others wait on this group: never leave one without an answer
                    with waiting:
                        for j in group[1:]:
                            if "result" not in j and "error" not in j:
                                j["error"] = RuntimeError("its live group failed")
                        waiting.notify_all()
        with waiting:
            waiting.wait_for(lambda: "result" in job or "error" in job)
        if "error" in job:
            raise job["error"]
        return job["result"]
    if dictate:  # ahead of recordings, but per GPU step so live windows still get in between
        result = _transcribe([audio], [hotwords], [language], False, lambda: gpu_turn(True))[0]
        heard, p = result["_heard"]
        # The whole clip may leave the candidates when it is long and plainly another language: an Arabic speaker
        # gets Arabic, and the client adds it to the candidates of its next drafts. Short speech never does, however
        # long the pause after it (2.5 s of Dutch read as Arabic at 0.97).
        if (isinstance(language, tuple) and heard not in language and p >= ESCAPE_PROBABILITY
                and silence.speech_seconds(audio, SAMPLE_RATE) >= ESCAPE_SECONDS):
            logger.info("dictation heard %s (%.2f) outside %s, decoded again in it", heard, p, ",".join(language))
            result = _transcribe([audio], [hotwords], [heard], False, lambda: gpu_turn(True))[0]
        return result
    t = time.time()
    with recordings:
        acct.wait = getattr(acct, "wait", 0.0) + time.time() - t  # waiting for the recording before this one
        talk = silence.speech(audio, SAMPLE_RATE)
        kept, pieces = silence.cut(audio, silence.keep_spans(talk, len(audio), SAMPLE_RATE), SAMPLE_RATE)
        if len(kept):
            result = _transcribe([kept], [hotwords], [language], False, lambda: gpu_turn(False))[0]
            words = _on_recording_clock(result, pieces)
        else:
            result = {
                "text": "",
                "language": language if isinstance(language, str) else None,
                "language_probability": 1.0 if isinstance(language, str) else 0.0,
                "segments": [],
                "name_swaps": 0,
            }
            words = []
        again = silence.missed(talk, words, len(audio), SAMPLE_RATE)
        if again:  # speech Cohere returned no words for, decoded again on its own
            extra, pieces = silence.cut(audio, again, SAMPLE_RATE)
            # Reuse Pass 1's detected language so short (<4 s) missed stretches never hallucinate another language.
            pass2_lang = language if isinstance(language, str) else (result["language"] if (result.get("language_probability") or 0.0) >= 0.5 else language)
            more = _transcribe([extra], [hotwords], [pass2_lang], False, lambda: gpu_turn(False))[0]
            extra_words = silence.new_words_only(_on_recording_clock(more, pieces), words)
            words = sorted(words + extra_words, key=lambda w: w["start"])
            result["name_swaps"] += more["name_swaps"]
    logger.info("%.0f s of %.0f s audio decoded, %d stretches of speech without words decoded again",
                len(kept) / SAMPLE_RATE, len(audio) / SAMPLE_RATE, len(again))
    result["segments"] = _sentences(words)
    result["text"] = " ".join(seg["text"].strip() for seg in result["segments"])
    result["duration"] = round(len(audio) / SAMPLE_RATE, 2)
    return result


def _transcribe_live(group: list[dict]) -> list[dict]:
    return _transcribe([j["audio"] for j in group], [j["hotwords"] for j in group], [j["language"] for j in group], True, nullcontext,
                       [j["draft"] for j in group])


def _on_recording_clock(result: dict, pieces: list[tuple[float, float]]) -> list[dict]:
    """The result's words, moved onto the recording's clock."""
    words = [w for seg in result["segments"] for w in seg["words"]]
    silence.restore(words, pieces)
    return words


@torch.inference_mode()
def _draft_prefix(e, prompt: torch.Tensor, texts: list[str]) -> torch.Tensor | None:
    """The start of each draft text that greedy decoding would write anyway (one teacher-forced pass), cut to the
    shortest such start in the group so the group continues from one length; None when nothing is reusable."""
    ids = [tok(t, add_special_tokens=False).input_ids for t in texts]
    n, P = prompt.shape; L = max(map(len, ids))
    if not L or not all(ids):
        return None
    full = torch.full((n, P + L), tok.pad_token_id, dtype=torch.long, device=DEVICE)
    mask = torch.zeros((n, P + L), dtype=torch.long, device=DEVICE)
    full[:, :P] = prompt; mask[:, :P] = 1
    for k, d in enumerate(ids):
        full[k, P:P + len(d)] = torch.tensor(d, device=DEVICE); mask[k, :P + len(d)] = 1
    pred = model(encoder_outputs=e, decoder_input_ids=full, decoder_attention_mask=mask).logits[:, P - 1:-1].argmax(-1).cpu()
    keep = min(next((i for i, t in enumerate(d) if pred[k, i].item() != t), len(d)) for k, d in enumerate(ids))
    return full[:, P:P + keep] if keep else None


@torch.inference_mode()
def _transcribe(audios: list[np.ndarray], hotwords: list[str], languages: list[str | tuple | None], live: bool, step,
                draft: list[str] | None = None) -> list[dict]:
    """One result per audio. A recording comes alone, in batches of its chunks; live windows come grouped, all in one batch.
    A language is one code, None (Cohere writes whatever it hears) or a tuple of codes (it picks one of those)."""
    beams = LIVE_BEAMS if live else BEAMS
    phrases, _ = names.hint_terms(hotwords[0])  # the boosted decode is for recordings, which come alone
    fixed = [lang if isinstance(lang, str) else None for lang in languages]
    inp = proc.apply_transcription_request(audios, language=fixed)
    index = inp["audio_chunk_index"]  # (audio, chunk) of each row
    per_batch = max(CHUNKS_PER_BATCH, LIVE_GROUP) if live else CHUNKS_PER_BATCH
    hop = proc.feature_extractor.hop_length / proc.feature_extractor.sampling_rate
    out = [{"texts": [], "words": [], "swaps": 0, "offset": 0.0, "votes": {}, "probs": {}, "heard": {}, "heard_p": {}} for _ in audios]
    for b in range(0, len(index), per_batch):
        owner = [a for a, _ in index[b:b + per_batch]]
        with step():
            sub = {k: (v[b:b + per_batch].to(DEVICE, dtype=model.dtype) if torch.is_floating_point(v) else v[b:b + per_batch].to(DEVICE))
                   for k, v in inp.items() if k != "audio_chunk_index"}
            enc = model.model.encoder(sub["input_features"], attention_mask=sub["attention_mask"], output_hidden_states=True)
            lid = _detect_languages(enc, [languages[a] for a in owner]) if None in fixed else []
            # Picking among candidates: decode in the picked one. Left free, a 2 s Dutch "Hey, hoe" came out Arabic.
            row_lang = [fixed[a] or (lid[k][0] if isinstance(languages[a], tuple) else None) for k, a in enumerate(owner)]
            for k, a in enumerate(owner):
                if isinstance(languages[a], tuple):
                    sub["decoder_input_ids"][k, -1] = _LID_IDS[_LID_LANGS.index(row_lang[k])]

            def decode(rows, drafts_=None, **kw):  # on the encoder output above, not a second encoder pass
                e = type(enc)(last_hidden_state=enc.last_hidden_state[rows], attention_mask=enc.attention_mask[rows])
                ids = sub["decoder_input_ids"][rows]
                prefix = _draft_prefix(e, ids, drafts_) if drafts_ and beams == 1 else None  # greedy only: beams may start otherwise
                if prefix is not None:
                    ids = torch.cat([ids, prefix], 1)
                return _texts(model.generate(encoder_outputs=e, attention_mask=sub["attention_mask"][rows],
                                             decoder_input_ids=ids, num_beams=beams,
                                             **(LIVE_GEN | warm_up if live else {}), **kw))
            base = decode(list(range(len(owner))), [draft[a] for a in owner] if live and draft and len(index) == len(audios) else None)
        redo = [k for k, t in enumerate(base) if looped(t)]
        if redo:  # decode again without repeated 4-grams: a silent chunk then comes out empty or short
            with step():
                for k, t in zip(redo, decode(redo, no_repeat_ngram_size=4)):
                    base[k] = t
            logger.info("%d looping chunk(s) decoded again", len(redo))
        boosted = [""] * len(base)
        rows = [k for k, t in enumerate(base) if t and k not in redo]  # no name proposals on silent or looping chunks
        if rows and phrases and not live:
            with step():
                lp = NameBoost(tok, phrases, sub["decoder_input_ids"].shape[1], BOOST_ALPHA, DEVICE)
                for k, t in zip(rows, decode(rows, logits_processor=LogitsProcessorList([lp]))):
                    boosted[k] = t
        final = []
        for k, text in enumerate(base):
            cands = names.candidates(text, boosted[k], hotwords[owner[k]] or "", LIVE_FUZZY_MIN if live else names.FUZZY_MIN)
            if cands:
                split = text.split()
                with step():
                    sc = _scores(enc, k, sub["decoder_input_ids"][k].tolist(), [text] + [names.apply(split, c) for c in cands])
                text, log = names.choose(text, cands, sc[0], sc[1:], NAME_BONUS)
                out[owner[k]]["swaps"] += len(log)
            final.append(text)
        # word times for this batch now, so the alignment scores never pile up
        with step():
            # live: the CTC head's 80 ms times are enough for the bot's segment ends; recordings refine with the boundary head
            al = (model.get_word_timestamp_logits(enc) if live else
                  model.get_alignment_logits(enc, sub["input_features"], sub["attention_mask"]))
            ts = proc.align_word_timestamps(final, al, sub["attention_mask"], language=row_lang)
        for k, a in enumerate(owner):
            o = out[a]
            o["words"] += [{"word": " " + w["text"], "start": round(o["offset"] + w["timestamp"][0], 2),
                            "end": round(o["offset"] + w["timestamp"][1], 2)} for w in ts[k]["chunks"]]
            o["offset"] += float(sub["attention_mask"][k].sum()) * hop
            o["texts"].append(final[k])
            if lid and fixed[a] is None and (wcount := len(final[k].split())):
                lg, pr, heard, heard_p = lid[k]
                o["votes"][lg] = o["votes"].get(lg, 0.0) + wcount
                o["probs"][lg] = o["probs"].get(lg, 0.0) + wcount * pr
                o["heard"][heard] = o["heard"].get(heard, 0.0) + wcount
                o["heard_p"][heard] = o["heard_p"].get(heard, 0.0) + wcount * heard_p
    results = []
    for audio, language, o in zip(audios, fixed, out):
        if language is not None:
            det_lang, det_prob = language, 1.0
        elif o["votes"]:
            det_lang = max(o["votes"], key=o["votes"].get)
            det_prob = o["probs"][det_lang] / o["votes"][det_lang]
        else:
            det_lang, det_prob = None, 0.0
        heard = max(o["heard"], key=o["heard"].get) if o["heard"] else None
        results.append({
            "_heard": (heard, o["heard_p"][heard] / o["heard"][heard]) if heard else (None, 0.0),  # all languages; not sent
            "text": " ".join(t for t in o["texts"] if t),
            "language": det_lang,
            "language_probability": round(det_prob, 4),
            "duration": round(len(audio) / SAMPLE_RATE, 2),
            "segments": _sentences(o["words"]),
            "name_swaps": o["swaps"],
        })
    return results


warm_up: dict = {}  # generate options while compiling at start


def _compile_live() -> None:
    """Compile the live decode before serving (~20 s with the inductor cache, ~80 s without), not on a meeting's first windows. Silence would end at once,
    so each warm-up decode is held to 16 tokens; three batch shapes make the compiled step dynamic."""
    if not LIVE_GEN:
        return
    t = time.time()
    warm_up["min_new_tokens"] = 16
    try:
        for n, secs in ((1, 2), (4, 10), (2, 30)):
            _transcribe([np.zeros(secs * SAMPLE_RATE, dtype=np.float32)] * n, [""] * n, ["nl"] * n, True, nullcontext)
        logger.info("live decode compiled in %.0f s", time.time() - t)
    except Exception:  # serve anyway: live decodes uncompiled, recordings never use this
        logger.exception("compiling the live decode failed, live windows decode uncompiled")
        LIVE_GEN.clear()
    finally:
        warm_up.clear()


def _sentences(words: list[dict]) -> list[dict]:
    """One segment per sentence."""
    out, cur = [], []
    for w in words:
        cur.append(w)
        if w["word"].rstrip().endswith((".", "?", "!")):
            out.append(cur); cur = []
    if cur:
        out.append(cur)
    return [{"id": i, "start": s[0]["start"], "end": s[-1]["end"], "text": "".join(w["word"] for w in s), "words": s}
            for i, s in enumerate(out)]


@app.get("/health")
async def health():
    return {"status": "ok", "model": MODEL_ID, "revision": MODEL_REVISION, "device": DEVICE}


@app.post("/v1/audio/transcriptions", dependencies=[Depends(check_token)])
async def transcriptions(file: UploadFile = File(...), hotwords: str | None = Form(None), language: str | None = Form(None),
                         model_name: str = Form("", alias="model")):
    try:
        audio = await asyncio.to_thread(decode_audio, await file.read())
    except subprocess.CalledProcessError as exc:
        raise HTTPException(status_code=400, detail=f"could not decode audio: {exc.stderr[:200]!r}")
    t0 = time.time()

    def run():
        acct.gpu = acct.wait = 0.0
        # a language Cohere doesn't know is detected instead: it would fail the whole live group
        known = tuple(dict.fromkeys(l for l in (language or DEFAULT_LANGUAGE or "").replace(" ", "").split(",") if l in _LID_LANGS))
        lang = known[0] if len(known) == 1 else known or None
        return transcribe(audio, hotwords or "", lang, model_name == LIVE_MODEL,
                          model_name == DICTATE_MODEL), acct.gpu, acct.wait

    result, held, waited = await asyncio.to_thread(run)
    result.pop("_heard", None)
    # gpu = time holding the GPU, waited = time queued behind other requests (load monitor on pii reads both)
    logger.info("%.0f s audio in %.1f s (gpu %.2f s, waited %.2f s), %d name swaps, language %s", len(audio) / SAMPLE_RATE,
                time.time() - t0, held, waited, result["name_swaps"], result["language"])
    return result


if __name__ == "__main__":
    import uvicorn
    _compile_live()
    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
