"""Private CPU Whisper medium API. No audio/transcript logging."""
import asyncio
from contextlib import asynccontextmanager
import hmac
import os
from pathlib import Path
import subprocess
import tempfile

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
import numpy as np

MAX_BYTES = 128 * 1024 * 1024
MAX_SECONDS = 7200
MODEL = None
LOCK = asyncio.Lock()


def setting(name: str, default: str = "") -> str:
    return os.environ.get(name, os.environ.get(name.replace("PTS_", "LTT_", 1), default))


def error(status, code, message):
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
    segments, info = MODEL.transcribe(audio, language="ru", beam_size=3, condition_on_previous_text=False)
    parts, total = [], 0
    for segment in segments:
        total += len(segment.text.encode("utf-8"))
        if total > 3 * 1024 * 1024:
            raise ValueError("Transcript too large")
        parts.append(segment.text.strip())
    return {"text": " ".join(parts).strip(), "language": info.language, "model": "medium", "duration_seconds": len(audio) / 16000}


@asynccontextmanager
async def lifespan(_app):
    global MODEL
    if not setting("PTS_ASR_KEY"):
        raise RuntimeError("PTS_ASR_KEY is required")
    from faster_whisper import WhisperModel
    MODEL = WhisperModel(setting("PTS_MODEL_DIR", "/models/medium"), device="cpu", compute_type="int8", cpu_threads=2, num_workers=1, local_files_only=True)
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {"status": "ok" if MODEL is not None else "loading", "model": "medium"}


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
                return await asyncio.to_thread(decode_and_transcribe, source, output)
            except (ValueError, subprocess.TimeoutExpired):
                return error(422, "INVALID_AUDIO", "Unable to decode the recording within audio limits")
            except Exception:
                return error(503, "ASR_UNAVAILABLE", "Speech processing failed")
