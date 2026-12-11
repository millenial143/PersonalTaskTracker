"""Private selectable Whisper CUDA API. No audio/transcript logging."""
import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hmac
import json
import os
from pathlib import Path
import subprocess
import tempfile
import sys

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
import numpy as np

MAX_BYTES = 128 * 1024 * 1024
MAX_SECONDS = 7200
MODEL = None
ENGINE = "openai"
MODEL_NAME = "medium"
ENGINES = ("openai", "faster")
MODELS = ("tiny", "base", "small", "medium", "large-v3")
LOCK = asyncio.Lock()


def setting(name: str, default: str = "") -> str:
    return os.environ.get(name, os.environ.get(name.replace("PTS_", "LTT_", 1), default))


def error(status, code, message):
    print(json.dumps({"timestamp": datetime.now(timezone.utc).isoformat(),
                      "event": "asr_request_failed", "error_code": code,
                      "status": status}), file=sys.stderr, flush=True)
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message, "retryable": status == 503}})


def decode_and_transcribe(source, output):
    # Decode with a time cap before allocating NumPy/model input. No shell.
    result = subprocess.run([
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "2",
        "-i", str(source), "-t", str(MAX_SECONDS + 1), "-ar", "16000", "-ac", "1",
        "-f", "f32le", str(output),
    ], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=300)
    if result.returncode or not output.exists():
        raise ValueError("Invalid audio")
    size = output.stat().st_size
    if not size or size > MAX_SECONDS * 16000 * 4 or size % 4:
        raise ValueError("Audio is empty or longer than two hours")
    audio = np.fromfile(output, dtype=np.float32)
    if not np.isfinite(audio).all():
        raise ValueError("Invalid samples")
    if ENGINE == "openai":
        result = MODEL.transcribe(audio, language="ru", task="transcribe", beam_size=3,
                                  temperature=0.0, condition_on_previous_text=False,
                                  fp16=True, verbose=None)
        text = result["text"].strip()
    else:
        segments, _info = MODEL.transcribe(audio, language="ru", task="transcribe", beam_size=3,
                                           temperature=0.0, condition_on_previous_text=False)
        parts, size = [], 0
        # Faster Whisper starts inference lazily while consuming its segments.
        for segment in segments:
            part = segment.text.strip()
            size += len(part.encode("utf-8")) + (1 if parts else 0)
            if size > 3 * 1024 * 1024:
                raise ValueError("Transcript too large")
            parts.append(part)
        text = " ".join(parts).strip()
    if len(text.encode("utf-8")) > 3 * 1024 * 1024:
        raise ValueError("Transcript too large")
    return {"text": text, "language": "ru", "model": MODEL_NAME, "duration_seconds": len(audio) / 16000}


@asynccontextmanager
async def lifespan(_app):
    global MODEL, ENGINE, MODEL_NAME
    if not setting("PTS_ASR_KEY"):
        raise RuntimeError("PTS_ASR_KEY is required")
    engine, model_name = setting("PTS_ASR_ENGINE", "openai"), setting("PTS_ASR_MODEL", "medium")
    if engine not in ENGINES:
        raise RuntimeError("PTS_ASR_ENGINE must be openai or faster")
    if model_name not in MODELS:
        raise RuntimeError("PTS_ASR_MODEL must be tiny, base, small, medium or large-v3")
    import torch
    if not torch.cuda.is_available():
        print(json.dumps({"event": "asr_startup_failed", "error_code": "CUDA_UNAVAILABLE"}), file=sys.stderr, flush=True)
        raise RuntimeError("CUDA GPU is required; check NVIDIA driver and Container Toolkit")
    cache = str(Path(setting("PTS_MODEL_DIR", "/models")) / engine)
    if engine == "openai":
        import whisper
        # Official loader validates the checkpoint checksum before loading it.
        MODEL = whisper.load_model(model_name, device="cuda", download_root=cache)
    else:
        import ctranslate2
        from faster_whisper import WhisperModel
        if ctranslate2.get_cuda_device_count() < 1 or "float16" not in ctranslate2.get_supported_compute_types("cuda"):
            raise RuntimeError("CTranslate2 CUDA float16 support is required; CPU fallback is disabled")
        MODEL = WhisperModel(model_name, device="cuda", compute_type="float16", download_root=cache)
    ENGINE, MODEL_NAME = engine, model_name
    try:
        yield
    finally:
        MODEL = None


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {"status": "ok" if MODEL is not None else "loading", "model": MODEL_NAME, "engine": ENGINE, "device": "cuda"}


@app.post("/v1/transcribe")
async def transcribe(request: Request):
    expected = setting("PTS_ASR_KEY")
    if not expected or not hmac.compare_digest(request.headers.get("authorization", "").encode(), ("Bearer " + expected).encode()):
        return error(401, "UNAUTHORIZED", "Valid ASR key required")
    if request.headers.get("content-type", "").split(";")[0] != "audio/mpeg":
        return error(422, "INVALID_AUDIO", "Expected MP3 audio")
    if LOCK.locked():
        return error(503, "BUSY", "Speech service is busy")
    async with LOCK:
        with tempfile.TemporaryDirectory(prefix="pts-asr-") as temporary:
            source, output = Path(temporary) / "input.mp3", Path(temporary) / "decoded.f32"
            size = 0
            try:
                with source.open("wb") as stream:
                    async for chunk in request.stream():
                        size += len(chunk)
                        if size > MAX_BYTES:
                            return error(413, "TOO_LARGE", "Audio exceeds 128 MiB")
                        stream.write(chunk)
                if not size:
                    return error(422, "INVALID_AUDIO", "Empty audio")
                # Keep the lock and temporary files until GPU work finishes even
                # if the requesting client disconnects/cancels its coroutine.
                inference = asyncio.create_task(asyncio.to_thread(decode_and_transcribe, source, output))
                try:
                    return await asyncio.shield(inference)
                except asyncio.CancelledError:
                    await inference
                    raise
            except (ValueError, subprocess.TimeoutExpired):
                return error(422, "INVALID_AUDIO", "Unable to decode the recording within audio limits")
            except Exception:
                return error(503, "ASR_UNAVAILABLE", "Speech processing failed")
