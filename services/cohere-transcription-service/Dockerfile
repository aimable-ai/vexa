# torch + torchaudio (word times use torchaudio's forced alignment) with CUDA
FROM pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime

# gcc, g++: torch.compile builds its kernels (live decode) with them
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl gcc g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py names.py boost.py silence.py ./

HEALTHCHECK --interval=30s --timeout=10s --start-period=300s --retries=3 CMD curl -f http://localhost:8000/health || exit 1
EXPOSE 8000
CMD ["python", "main.py"]
