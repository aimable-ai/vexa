"""Speech in a recording: long stretches without it come out before Cohere hears it, speech Cohere returned no words for
is decoded again on its own, and word times go back onto the recording's clock.

Cohere reads a recording in 35 s chunks. A chunk that is mostly silence or background noise (a fan, typing) makes it
drop the few lines in it or loop. Silero voice detection finds the speech; every stretch without speech of MIN_QUIET s
or more is cut, keeping KEEP s on each side, so every cut leaves a natural pause before the next speech.
"""
import numpy as np
import torch
from silero_vad import get_speech_timestamps, load_silero_vad

THRESHOLD = 0.35  # Silero speech probability: 0.5 drops quiet speech, 0.25 lets more noise through
MIN_QUIET = 1.0
KEEP = 0.4
MAX_UNFILTERED = 35.0  # one Cohere chunk: pass short clips intact when Silero hears no speech
MIN_MISSED = 0.5  # whole speech span this long with no words is decoded again
MIN_PARTIAL_GAP = 1.0  # uncovered speech stretch this long inside a partially transcribed span
WORD_CLEARANCE = 0.6  # margin around transcribed words so normal intra-sentence pauses aren't re-decoded
vad = load_silero_vad()  # keeps state per call: one recording at a time


def speech(audio: np.ndarray, sr: int, model=vad) -> list[tuple[int, int]]:
    """Sample ranges Silero hears speech in. One CPU thread: the box's cores belong to the GPU services."""
    threads = torch.get_num_threads()
    torch.set_num_threads(1)
    try:
        # Silero's default min_speech_duration_ms=250 drops sub-250 ms noise blips that otherwise block silence cuts.
        ts = get_speech_timestamps(torch.from_numpy(audio.copy()), model, sampling_rate=sr, threshold=THRESHOLD,
                                   speech_pad_ms=0, min_silence_duration_ms=100, min_speech_duration_ms=250)
    finally:
        torch.set_num_threads(threads)
    return [(t["start"], t["end"]) for t in ts]


def keep_spans(talk: list[tuple[int, int]], n: int, sr: int) -> list[tuple[int, int]]:
    """Sample ranges to keep: all but the stretches without speech of MIN_QUIET s or more, keeping KEEP s around speech.

    When Silero finds no speech on a short recording (up to one 35 s chunk), keep the whole recording so Cohere
    still gets a chance to hear quiet or muffled speech; on longer all-silent recordings, return empty instead of
    splicing 0.4 s edges from start and end.
    """
    if n <= 0:
        return []
    if not talk:
        return [(0, n)] if n <= MAX_UNFILTERED * sr else []
    edges = [0] + [x for s, e in talk for x in (s, e)] + [n]
    keep, start, pad = [], 0, int(KEEP * sr)
    for q0, q1 in zip(edges[::2], edges[1::2]):  # stretches without speech: before, between and after
        if q1 - q0 >= MIN_QUIET * sr:
            if q0 > 0 and min(n, q0 + pad) > start:
                keep.append((start, min(n, q0 + pad)))
            start = n if q1 >= n else max(0, q1 - pad)
    if start < n:
        keep.append((start, n))
    return keep


def speech_seconds(audio: np.ndarray, sr: int) -> float:
    """Length without the stretches keep_spans cuts, 0 when Silero hears no speech. Loads its own Silero (~30 ms), as
    `vad` may be busy with a recording."""
    talk = speech(audio, sr, load_silero_vad())
    return sum(e - s for s, e in keep_spans(talk, len(audio), sr)) / sr if talk else 0.0


def missed(talk: list[tuple[int, int]], words: list[dict], n: int, sr: int) -> list[tuple[int, int]]:
    """Sample ranges (with KEEP s around them) of speech that got no words — both whole spans >= MIN_MISSED s
    and uncovered stretches >= MIN_PARTIAL_GAP s inside a longer span that was only partly transcribed."""
    pad = int(KEEP * sr)
    clear = int(WORD_CLEARANCE * sr)
    # Build merged covered intervals from Pass-1 words (each expanded by WORD_CLEARANCE on both sides).
    cov: list[tuple[int, int]] = []
    for ws, we in sorted((int(w["start"] * sr) - clear, int(w["end"] * sr) + clear) for w in words):
        if cov and ws <= cov[-1][1]:
            cov[-1] = (cov[-1][0], max(cov[-1][1], we))
        else:
            cov.append((ws, we))
    mids = np.sort([(w["start"] + w["end"]) / 2 * sr for w in words])
    out: list[tuple[int, int]] = []

    def add(a: int, b: int) -> None:
        a, b = max(0, a - pad), min(n, b + pad)
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))

    for s, e in talk:
        if e - s < MIN_MISSED * sr:
            continue
        if np.searchsorted(mids, s - pad) == np.searchsorted(mids, e + pad):
            add(s, e)
            continue
        # Partially covered span: find uncovered sub-stretches >= MIN_PARTIAL_GAP s.
        cur = s
        for cs, ce in cov:
            if ce <= cur:
                continue
            if cs >= e:
                break
            if cs - cur >= MIN_PARTIAL_GAP * sr:
                add(cur, cs)
            cur = max(cur, ce)
        if e - cur >= MIN_PARTIAL_GAP * sr:
            add(cur, e)
    return out


def new_words_only(extra_words: list[dict], base_words: list[dict], margin: float = 0.15) -> list[dict]:
    """Keep Pass-2 words whose midpoint does not fall on an already-transcribed Pass-1 word (the KEEP pad
    around a missed stretch can re-hear the neighbour word at its edge)."""
    if not base_words:
        return extra_words
    starts = np.array([w["start"] - margin for w in base_words])
    ends = np.array([w["end"] + margin for w in base_words])
    out = []
    for w in extra_words:
        mid = (w["start"] + w["end"]) / 2
        if not np.any((starts <= mid) & (mid <= ends)):
            out.append(w)
    return out


def cut(audio: np.ndarray, spans: list[tuple[int, int]], sr: int) -> tuple[np.ndarray, list[tuple[float, float]]]:
    """The spans joined end to end, and per span (start in the joined audio, start in the recording)."""
    pieces, at = [], 0
    for s, e in spans:
        pieces.append((at / sr, s / sr))
        at += e - s
    return (np.concatenate([audio[s:e] for s, e in spans]) if spans else audio[:0]), pieces


def restore(words: list[dict], pieces: list[tuple[float, float]]) -> None:
    """Moves each word onto the recording's clock by the piece holding its midpoint."""
    if not pieces:
        return
    fallback = pieces[0][1] - pieces[0][0]
    for w in words:
        mid = (w["start"] + w["end"]) / 2
        shift = next((orig - kept for kept, orig in reversed(pieces) if kept <= mid), fallback)
        w["start"], w["end"] = round(w["start"] + shift, 2), round(w["end"] + shift, 2)
