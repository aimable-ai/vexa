# Cohere transcription service

Batch transcription for Aimable Capture on [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) (Apache 2.0), with the Whisper worker's API: `POST /v1/audio/transcriptions` with `file`, optional `hotwords` (comma-separated names) and `language`; returns verbose_json with word timestamps.

Cohere takes no hint words, so names are fixed per 35 s chunk:

1. The plain beam-4 text is kept.
2. A second decode with a name boost (NeMo's GPU phrase boosting, `boost.py`) and Dutch sound-alike matching (`names.py`) propose hint names.
3. Cohere scores each proposal on the chunk's audio; a swap is kept only if `score(swapped) + NAME_BONUS >= score(original)`. A swap that only replaces function words or fillers ("ik vind" → Pim) needs 4 more, a name inserted between two words 2 more.

Word times come from Cohere's alignment heads on the final text.

**Silence and noise:** before decoding a recording, Silero voice detection (threshold 0.35) finds the speech, and every stretch without speech of 1 s or more is cut, keeping 0.4 s on each side; word times are moved back onto the recording's clock (`silence.py`). Speech of 0.5 s or more that still got no words is decoded again on its own. In a 35 s chunk that is mostly silence or background noise the model drops short lines or loops. A chunk that still loops is decoded again without repeated 4-grams.

**Live captions:** the meeting bot sends short windows with `model=cohere-live` and the meeting's hint words as `hotwords`. Live windows use a faster decode (`LIVE_BEAMS`, default 1) and sound-alike proposals only, and go before post-meeting recordings: a recording waits between its batches of chunks while a live window is waiting.

## Run

```bash
API_TOKEN=... HF_TOKEN=... docker compose up -d --build
```

The model (about 4 GB) downloads into `./models` on first start. Set the platform's `MEETING_STT_COHERE_URL` to `http://<host>:8084` and `MEETING_STT_COHERE_TOKEN` to the token.

Docker publishes 8084 on every interface (IPv4 and IPv6), so allow only Aimable hosts, as for Whisper on 8083. On the GPU box
the allow-list is the root-owned `/usr/local/sbin/aimable-gpu-firewall`: add the port to its `PORTS` line, then

```bash
sudo systemctl restart aimable-gpu-firewall
curl -m 5 http://<host>:8084/health   # from a host outside the allow-list: must time out
```

| Env | Default | |
|---|---|---|
| `NAME_BONUS` | 10 | Higher finds more names but invents more. 10 found more names than 8 with no more false ones on held-out meetings; 15 doubled the false names |
| `LIVE_FUZZY_MIN` | 0.8 | Sound-alike similarity that proposes a name in live windows. 0.65 finds more names live but adds about one false name per two meetings |
| `DEFAULT_LANGUAGE` | empty | Used when a request names no language. Empty: Cohere detects it via a 1-step decoder pass (`language` + `language_probability` in the response) and reuses Pass 1's language on short Pass-2 stretches; set it (e.g. `nl`) only if a caller sends short live windows without language detection |
| `GPU_MEMORY_GB` | 7 | Hard cap on this service's GPU memory, so it cannot starve the PII service or Whisper on a shared GPU |
| `CHUNKS_PER_BATCH` | 4 | Chunks decoded together; lower it if the GPU runs out of memory |
| `MODEL_REVISION` | `48365bd` | Pinned model revision |
