#!/usr/bin/env python3
"""Exercise dependencies using generated silence only; no transcription quality claim."""
from importlib.metadata import version
from pathlib import Path
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".cache/mobile-tools"


def check() -> None:
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError(f"Expected Python 3.12, got {sys.version}")
    for line in (ROOT / "tooling/requirements-services.txt").read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        package, expected = line.split("==")
        actual = version(package)
        if actual != expected:
            raise RuntimeError(f"{package}: expected {expected}, found {actual}")
        print(f"{package} {actual}")
    import fastapi, uvicorn, httpx, pydantic, faster_whisper, ctranslate2, av, onnxruntime, tokenizers  # noqa: F401
    print(f"Python {sys.version.split()[0]}; runtime imports passed")


def smoke() -> None:
    import numpy as np
    from faster_whisper import WhisperModel
    from faster_whisper.audio import decode_audio

    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="asr-smoke-", dir=CACHE) as temporary:
        mp3 = Path(temporary) / "synthetic-silence.mp3"
        subprocess.run([
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
            "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-c:a", "libmp3lame", str(mp3),
        ], check=True, timeout=30)
        audio = decode_audio(str(mp3), sampling_rate=16000)
        assert audio.dtype == np.float32 and 15000 <= len(audio) <= 17000
        assert np.isfinite(audio).all()
        model = WhisperModel(str(CACHE / "models/whisper-medium"), device="cpu",
            compute_type="int8", cpu_threads=2, num_workers=1, local_files_only=True)
        segments, info = model.transcribe(audio, language="ru", beam_size=1,
            condition_on_previous_text=False, temperature=0, vad_filter=False)
        count = len(list(segments))  # The generator must be consumed to run inference.
        assert info.language == "ru" and info.duration > 0
    print(f"Whisper medium CPU int8: decoded synthetic MP3 and completed inference in {time.monotonic()-started:.1f}s; segments={count}")
    print("Silence is a dependency smoke fixture, not a recognition-quality test.")


if __name__ == "__main__":
    if sys.argv[1:] == ["check"]:
        check()
    elif sys.argv[1:] == ["smoke"]:
        smoke()
    else:
        raise SystemExit("Usage: smoke_services.py check|smoke")
