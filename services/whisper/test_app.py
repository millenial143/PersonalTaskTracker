"""Boundary checks without loading a model or using personal audio."""
import importlib.util
from pathlib import Path
import shutil
import wave

from fastapi.testclient import TestClient
import pytest

SPEC = importlib.util.spec_from_file_location("pts_whisper", Path(__file__).with_name("app.py"))
app = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(app)


def test_auth_type_empty_and_upload_limit(monkeypatch):
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    monkeypatch.setattr(app, "MAX_BYTES", 4)
    client = TestClient(app.app)  # No lifespan/model load is required for rejected inputs.
    route = "/v1/transcribe"
    assert client.post(route, content=b"x").status_code == 401
    headers = {"Authorization": "Bearer isolated-test-key"}
    assert client.post(route, content=b"x", headers=headers).status_code == 422
    headers["Content-Type"] = "audio/mpeg"
    assert client.post(route, content=b"", headers=headers).json()["error"]["code"] == "INVALID_AUDIO"
    assert client.post(route, content=b"12345", headers=headers).status_code == 413


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="FFmpeg is required")
def test_decode_rejects_bad_audio_and_duration_before_model(tmp_path, monkeypatch):
    source = tmp_path / "input.mp3"
    source.write_bytes(b"not audio")
    with pytest.raises(ValueError):
        app.decode_and_transcribe(source, tmp_path / "invalid.f32")
    monkeypatch.setattr(app, "MAX_SECONDS", 1)
    with wave.open(str(source), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(16000)
        stream.writeframes(b"\0\0" * 32000)
    with pytest.raises(ValueError, match="longer"):
        app.decode_and_transcribe(source, tmp_path / "long.f32")
    assert (tmp_path / "long.f32").stat().st_size <= 2 * 16000 * 4
