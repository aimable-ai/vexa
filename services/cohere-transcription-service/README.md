# Cohere transcription service

Batch transcription for Aimable Capture on [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) (Apache 2.0), with the Whisper worker's API: `POST /v1/audio/transcriptions` with `file`, optional `hotwords` (comma-separated names) and `language`; returns verbose_json with word timestamps.

Cohere takes no hint words, so names are fixed per 35 s chunk:

1. The plain beam-4 text is kept.
2. A second decode with a name boost (NeMo's GPU phrase boosting, `boost.py`) and Dutch sound-alike matching (`names.py`) propose hint names.
3. Cohere scores each proposal on the chunk's audio; a swap is kept only if `score(swapped) + NAME_BONUS >= score(original)`.

Word times come from Cohere's alignment heads on the final text.

## Run

```bash
API_TOKEN=... HF_TOKEN=... docker compose up -d --build
```

The model (about 4 GB) downloads into `./models` on first start. Set the platform's `MEETING_STT_BATCH_URL` to `http://<host>:8084` and `MEETING_STT_BATCH_TOKEN` to the token.

| Env | Default | |
|---|---|---|
| `NAME_BONUS` | 8 | Higher finds more names but invents more (15 doubled the false names on our test meetings) |
| `DEFAULT_LANGUAGE` | empty | Empty: Cohere detects the language per chunk |
| `CHUNKS_PER_BATCH` | 4 | Chunks decoded together; lower it if the GPU runs out of memory |
| `MODEL_REVISION` | `48365bd` | Pinned model revision |
