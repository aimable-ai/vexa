"""Unit tests for Cohere silence cutting and clock restoration."""
import importlib
import importlib.util
import sys
import types
from pathlib import Path
from unittest.mock import patch

import numpy as np

SERVICE_DIR = str(Path(__file__).resolve().parent)
if SERVICE_DIR not in sys.path:
    sys.path.insert(0, SERVICE_DIR)


def _load_silence():
    stubs = {}
    if "silero_vad" not in sys.modules and importlib.util.find_spec("silero_vad") is None:
        silero = types.ModuleType("silero_vad")
        silero.load_silero_vad = lambda: object()
        silero.get_speech_timestamps = lambda *a, **kw: []
        stubs["silero_vad"] = silero
    if "torch" not in sys.modules and importlib.util.find_spec("torch") is None:
        torch_stub = types.ModuleType("torch")
        torch_stub.get_num_threads = lambda: 1
        torch_stub.set_num_threads = lambda n: None
        torch_stub.from_numpy = lambda arr: arr
        stubs["torch"] = torch_stub
    with patch.dict(sys.modules, stubs):
        return importlib.import_module("silence")


silence = _load_silence()

SR = 16_000


def test_keep_spans_empty_talk_keeps_short_clip_intact():
    # A 5 s recording where Silero misses quiet speech must NOT have 0.4s-4.6s cut out.
    n = 5 * SR
    assert silence.keep_spans([], n, SR) == [(0, n)]
    # Exactly at MAX_UNFILTERED (35 s) still stays intact.
    n35 = int(silence.MAX_UNFILTERED * SR)
    assert silence.keep_spans([], n35, SR) == [(0, n35)]


def test_keep_spans_empty_talk_drops_long_silence():
    n = int((silence.MAX_UNFILTERED + 10) * SR)
    assert silence.keep_spans([], n, SR) == []
    assert silence.keep_spans([], 0, SR) == []


def test_keep_spans_trims_leading_and_trailing_silence_without_stubs():
    # Speech from 5s-10s in a 15s recording: keep only 4.6s-10.4s (no 0.0-0.4s or 14.6-15.0s stubs).
    spans = silence.keep_spans([(5 * SR, 10 * SR)], 15 * SR, SR)
    assert spans == [(int(4.6 * SR), int(10.4 * SR))]


def test_keep_spans_preserves_short_gaps_and_cuts_long_gaps():
    talk = [(2 * SR, 3 * SR), (3.5 * SR, 4.5 * SR), (7 * SR, 8 * SR)]
    spans = silence.keep_spans(talk, 10 * SR, SR)
    assert spans == [
        (int(1.6 * SR), int(4.9 * SR)),
        (int(6.6 * SR), int(8.4 * SR)),
    ]


def test_keep_spans_keeps_short_leading_and_trailing_silence():
    # Leading 0.2s and trailing 0.3s are both < MIN_QUIET (1.0s): whole clip kept.
    spans = silence.keep_spans([(int(0.2 * SR), int(4.7 * SR))], 5 * SR, SR)
    assert spans == [(0, 5 * SR)]


def test_speech_seconds_leaves_out_a_long_pause():
    audio = np.zeros(int(5.5 * SR), dtype=np.float32)

    def seconds(talk):
        with patch.multiple(silence, load_silero_vad=lambda: None, speech=lambda *a: talk):
            return silence.speech_seconds(audio, SR)

    assert seconds([(0, 2 * SR)]) == 2.4
    assert seconds([(0, int(5.2 * SR))]) == 5.5  # a pause under 1 s counts
    assert seconds([]) == 0.0


def test_cut_and_restore_roundtrip_and_edge_cases():
    audio = np.arange(10 * SR, dtype=np.float32)
    spans = [(int(1.6 * SR), int(3.4 * SR)), (int(6.6 * SR), int(8.4 * SR))]
    kept, pieces = silence.cut(audio, spans, SR)
    assert len(kept) == int(3.6 * SR)
    words = [
        {"word": " hi", "start": 0.4, "end": 0.8},
        {"word": " there", "start": 2.2, "end": 2.6},
    ]
    silence.restore(words, pieces)
    assert words[0]["start"] == 2.0 and words[0]["end"] == 2.4
    assert words[1]["start"] == 7.0 and words[1]["end"] == 7.4

    # Edge cases: empty pieces and negative midpoint must not raise StopIteration.
    neg = [{"word": " early", "start": -0.2, "end": -0.1}]
    silence.restore(neg, pieces)
    assert neg[0]["start"] == 1.4 and neg[0]["end"] == 1.5

    empty = [{"word": " noop", "start": 0.1, "end": 0.2}]
    silence.restore(empty, [])
    assert empty[0]["start"] == 0.1
