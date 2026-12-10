"""Long silences come out of a recording before Cohere hears it, and word times go back onto the recording's clock.

Cohere reads a recording in 35 s chunks. A chunk that is mostly silence makes it loop or drop the few words in it
(an opening line, a late joiner), and bot recordings are often half digital silence. Only quiet runs of MIN_QUIET s
or more are cut, keeping KEEP s of quiet on each side, so every cut leaves a natural pause before the next speech.
"""
import numpy as np

GATE = 0.0025  # RMS under which the meeting bot treats a window as near-silent
FRAME = 0.1  # seconds per loudness frame
MIN_QUIET = 1.0
KEEP = 0.4


def keep_spans(audio: np.ndarray, sr: int) -> list[tuple[int, int]]:
    """Sample ranges to keep, in order."""
    f = int(FRAME * sr)
    n = -(-len(audio) // f)
    padded = np.zeros(n * f, dtype=np.float32)
    padded[:len(audio)] = audio
    quiet = np.sqrt((padded.reshape(n, f) ** 2).mean(axis=1)) < GATE
    keep, start, i = [], 0, 0
    while i < n:
        j = i
        while j < n and quiet[j] == quiet[i]:
            j += 1
        if quiet[i] and (j - i) * FRAME >= MIN_QUIET:
            cut_from, cut_to = i * f + int(KEEP * sr), min(len(audio), j * f) - int(KEEP * sr)
            if cut_from > start:
                keep.append((start, cut_from))
            start = cut_to
        i = j
    if start < len(audio):
        keep.append((start, len(audio)))
    return keep


def cut(audio: np.ndarray, sr: int) -> tuple[np.ndarray, list[tuple[float, float]]]:
    """The kept audio joined end to end, and per kept piece (start in the kept audio, start in the recording)."""
    spans = keep_spans(audio, sr)
    pieces, at = [], 0
    for s, e in spans:
        pieces.append((at / sr, s / sr))
        at += e - s
    return (np.concatenate([audio[s:e] for s, e in spans]) if spans else audio[:0]), pieces


def restore(words: list[dict], pieces: list[tuple[float, float]]) -> None:
    """Moves each word onto the recording's clock by the piece holding its midpoint."""
    for w in words:
        mid = (w["start"] + w["end"]) / 2
        shift = next(orig - kept for kept, orig in reversed(pieces) if kept <= mid)
        w["start"], w["end"] = round(w["start"] + shift, 2), round(w["end"] + shift, 2)
