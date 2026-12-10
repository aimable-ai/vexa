"""Batch transcription on Cohere Transcribe 2 (AIM-3036), with the Whisper worker's API:
POST /v1/audio/transcriptions (multipart `file`, optional `hotwords` and `language`) -> verbose_json with word times.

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
from contextlib import contextmanager, nullcontext

import numpy as np
import torch
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor, LogitsProcessorList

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
LIVE_MODEL = "cohere-live"  # the bot's `model` for live windows
gpu = threading.Lock()
recordings = threading.Lock()  # one post-meeting recording at a time (live windows still go first)
waiting = threading.Condition()
live_waiting = 0


@contextmanager
def gpu_turn(live: bool):
    """One user of the GPU at a time. Live windows go first: a recording waits before each GPU step while any live
    window is waiting."""
    global live_waiting
    with waiting:
        if live:
            live_waiting += 1
        else:
            waiting.wait_for(lambda: live_waiting == 0)
    gpu.acquire()
    if live:
        with waiting:
            live_waiting -= 1
            waiting.notify_all()
    try:
        yield
    finally:
        gpu.release()
app = FastAPI(title="Cohere transcription service", docs_url=None, redoc_url=None)


def check_token(request: Request) -> None:
    if not API_TOKEN:
        return
    auth = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
    key = request.headers.get("X-API-Key", "")
    if not (hmac.compare_digest(key.encode(), API_TOKEN.encode()) or hmac.compare_digest(auth.encode(), API_TOKEN.encode())):
        raise HTTPException(status_code=401, detail="Invalid or missing API token")


def decode_audio(data: bytes) -> np.ndarray:
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "pipe:1"],
                         input=data, capture_output=True, check=True).stdout
    return np.frombuffer(out, dtype=np.float32)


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


def transcribe(audio: np.ndarray, hotwords: str, language: str | None, live: bool = False) -> dict:
    """Batch: beam search, names proposed by the boosted decode and sound-alike matching. Live (short windows the bot
    resubmits every ~2 s): faster decode, sound-alike proposals only. A swap on a word cut off at the window's end
    does not reach the live transcript: the bot only confirms words two consecutive windows agree on.
    A live window keeps the GPU for its whole (short) run; a recording gives way between its GPU steps, and is
    transcribed without its long stretches of silence or noise; speech that got no words is decoded again (silence.py)."""
    if live:
        with gpu_turn(True):
            return _transcribe(audio, hotwords, language, True, nullcontext)
    with recordings:
        talk = silence.speech(audio, SAMPLE_RATE)
        kept, pieces = silence.cut(audio, silence.keep_spans(talk, len(audio), SAMPLE_RATE), SAMPLE_RATE)
        result = _transcribe(kept, hotwords, language, False, lambda: gpu_turn(False))
        segments = _on_recording_clock(result["segments"], pieces)
        again = silence.missed(talk, [w for seg in segments for w in seg["words"]], len(audio), SAMPLE_RATE)
        if again:  # speech Cohere returned no words for, decoded again on its own
            extra, pieces = silence.cut(audio, again, SAMPLE_RATE)
            more = _transcribe(extra, hotwords, language, False, lambda: gpu_turn(False))
            segments = sorted(segments + _on_recording_clock(more["segments"], pieces), key=lambda seg: seg["start"])
            result["name_swaps"] += more["name_swaps"]
    logger.info("%.0f s of %.0f s audio decoded, %d stretches of speech without words decoded again",
                len(kept) / SAMPLE_RATE, len(audio) / SAMPLE_RATE, len(again))
    result["segments"] = [dict(seg, id=i) for i, seg in enumerate(segments)]
    result["text"] = " ".join(seg["text"].strip() for seg in segments)
    result["duration"] = round(len(audio) / SAMPLE_RATE, 2)
    return result


def _on_recording_clock(segments: list[dict], pieces: list[tuple[float, float]]) -> list[dict]:
    for seg in segments:
        silence.restore(seg["words"], pieces)
        seg["start"], seg["end"] = seg["words"][0]["start"], seg["words"][-1]["end"]
    return segments


@torch.inference_mode()
def _transcribe(audio: np.ndarray, hotwords: str, language: str | None, live: bool, step) -> dict:
    beams = LIVE_BEAMS if live else BEAMS
    phrases, _ = names.hint_terms(hotwords)
    inp = proc.apply_transcription_request(audio, language=language)
    n_chunks = len(inp["audio_chunk_index"])
    hop = proc.feature_extractor.hop_length / proc.feature_extractor.sampling_rate
    texts, words, swaps, offset = [], [], 0, 0.0
    for b in range(0, n_chunks, CHUNKS_PER_BATCH):
        with step():
            sub = {k: (v[b:b + CHUNKS_PER_BATCH].to(DEVICE, dtype=model.dtype) if torch.is_floating_point(v) else v[b:b + CHUNKS_PER_BATCH].to(DEVICE))
                   for k, v in inp.items() if k != "audio_chunk_index"}
            enc = model.model.encoder(sub["input_features"], attention_mask=sub["attention_mask"], output_hidden_states=True)
            base = _texts(model.generate(**sub, num_beams=beams))
        redo = [k for k, t in enumerate(base) if looped(t)]
        if redo:  # decode again without repeated 4-grams: a silent chunk then comes out empty or short
            with step():
                for k, t in zip(redo, _texts(model.generate(**{n: v[redo] for n, v in sub.items()}, num_beams=beams, no_repeat_ngram_size=4))):
                    base[k] = t
            logger.info("%d looping chunk(s) decoded again", len(redo))
        boosted = [""] * len(base)
        rows = [k for k, t in enumerate(base) if t and k not in redo]  # no name proposals on silent or looping chunks
        if rows and phrases and not live:
            with step():
                ss = {k: v[rows] for k, v in sub.items()}
                lp = NameBoost(tok, phrases, ss["decoder_input_ids"].shape[1], BOOST_ALPHA, DEVICE)
                for k, t in zip(rows, _texts(model.generate(**ss, num_beams=beams, logits_processor=LogitsProcessorList([lp])))):
                    boosted[k] = t
        final = []
        for k, text in enumerate(base):
            cands = names.candidates(text, boosted[k], hotwords or "", LIVE_FUZZY_MIN if live else names.FUZZY_MIN)
            if cands:
                split = text.split()
                with step():
                    sc = _scores(enc, k, sub["decoder_input_ids"][k].tolist(), [text] + [names.apply(split, c) for c in cands])
                text, log = names.choose(text, cands, sc[0], sc[1:], NAME_BONUS)
                swaps += len(log)
            final.append(text)
        # word times for this batch now (one audio of its chunks), so the alignment scores never pile up
        with step():
            al = model.get_alignment_logits(enc, sub["input_features"], sub["attention_mask"])
            ts = proc.align_word_timestamps(final, al, sub["attention_mask"], language=language, audio_chunk_index=[(0, k) for k in range(len(final))])[0]
        words += [{"word": " " + w["text"], "start": round(offset + w["timestamp"][0], 2), "end": round(offset + w["timestamp"][1], 2)}
                  for w in ts["chunks"]]
        offset += float(sub["attention_mask"].sum()) * hop
        texts += final
    segments, cur = [], []
    for w in words:  # one segment per sentence
        cur.append(w)
        if w["word"].rstrip().endswith((".", "?", "!")):
            segments.append(cur); cur = []
    if cur:
        segments.append(cur)
    return {
        "text": " ".join(t for t in texts if t),
        "language": language,  # Cohere names no language when it detects one
        "duration": round(len(audio) / SAMPLE_RATE, 2),
        "segments": [{"id": i, "start": s[0]["start"], "end": s[-1]["end"], "text": "".join(w["word"] for w in s), "words": s}
                     for i, s in enumerate(segments)],
        "name_swaps": swaps,
    }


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
    result = await asyncio.to_thread(transcribe, audio, hotwords or "", language or DEFAULT_LANGUAGE, model_name == LIVE_MODEL)
    logger.info("%.0f s audio in %.1f s, %d name swaps, language %s", len(audio) / SAMPLE_RATE, time.time() - t0,
                result["name_swaps"], result["language"])
    return result


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
