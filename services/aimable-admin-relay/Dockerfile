FROM python:3.12-slim
RUN pip install --no-cache-dir fastapi==0.115.6 uvicorn==0.34.0 httpx==0.28.1
WORKDIR /app
COPY relay.py .
RUN mkdir /data && chown nobody /data
USER nobody
CMD ["uvicorn", "relay:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]
