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


@pytest.fixture(autouse=True)
def isolated_selection(monkeypatch):
    monkeypatch.setenv("PTS_ASR_ENGINE", "openai")
    monkeypatch.setenv("PTS_ASR_MODEL", "medium")
    monkeypatch.setattr(app, "ENGINE", "openai")
    monkeypatch.setattr(app, "MODEL_NAME", "medium")
    monkeypatch.setattr(app, "MODEL", None)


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


@pytest.mark.parametrize("engine", ["openai", "faster"])
@pytest.mark.parametrize("model_name", ["tiny", "base", "small", "medium", "large-v3"])
def test_startup_requires_cuda_and_uses_selected_engine_model_cache(monkeypatch, tmp_path, capsys, engine, model_name):
    import sys
    from types import SimpleNamespace
    from unittest.mock import Mock
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    monkeypatch.setenv("PTS_MODEL_DIR", str(tmp_path))
    monkeypatch.setenv("PTS_ASR_ENGINE", engine)
    monkeypatch.setenv("PTS_ASR_MODEL", model_name)
    official, faster = Mock(return_value=object()), Mock(return_value=object())
    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)))
    monkeypatch.setitem(sys.modules, "whisper", SimpleNamespace(load_model=official))
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=faster))
    monkeypatch.setitem(sys.modules, "ctranslate2", SimpleNamespace(get_cuda_device_count=lambda: 1, get_supported_compute_types=lambda _device: {"float16"}))
    with pytest.raises(RuntimeError, match="CUDA GPU is required"):
        with TestClient(app.app):
            pass
    official.assert_not_called(); faster.assert_not_called()
    assert '"error_code": "CUDA_UNAVAILABLE"' in capsys.readouterr().err
    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True)))
    with TestClient(app.app) as client:
        if engine == "openai":
            official.assert_called_once_with(model_name, device="cuda", download_root=str(tmp_path / "openai"))
            faster.assert_not_called()
        else:
            faster.assert_called_once_with(model_name, device="cuda", compute_type="float16", download_root=str(tmp_path / "faster"))
            official.assert_not_called()
        assert client.get("/health").json() == {"status": "ok", "model": model_name, "engine": engine, "device": "cuda"}
    assert app.MODEL is None


@pytest.mark.parametrize("name,value", [("PTS_ASR_ENGINE", "cpu"), ("PTS_ASR_ENGINE", ""), ("PTS_ASR_MODEL", "../../checkpoint"), ("PTS_ASR_MODEL", "turbo"), ("PTS_ASR_MODEL", "")])
def test_invalid_engine_and_model_fail_before_loading(monkeypatch, name, value):
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    monkeypatch.setenv(name, value)
    with pytest.raises(RuntimeError, match=name):
        with TestClient(app.app):
            pass
    assert app.MODEL is None


@pytest.mark.parametrize("device_count,compute_types", [(0, {"float16"}), (1, {"float32"})])
def test_faster_rejects_missing_cuda_or_float16_without_fallback(monkeypatch, device_count, compute_types):
    import sys
    from types import SimpleNamespace
    from unittest.mock import Mock
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    monkeypatch.setenv("PTS_ASR_ENGINE", "faster")
    load = Mock()
    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True)))
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=load))
    monkeypatch.setitem(sys.modules, "ctranslate2", SimpleNamespace(get_cuda_device_count=lambda: device_count, get_supported_compute_types=lambda _device: compute_types))
    with pytest.raises(RuntimeError, match="CTranslate2 CUDA float16 support"):
        with TestClient(app.app):
            pass
    load.assert_not_called()


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="FFmpeg is required")
@pytest.mark.parametrize("engine", ["openai", "faster"])
def test_selected_model_receives_bounded_float_audio_and_cuda_options(tmp_path, monkeypatch, engine):
    from unittest.mock import Mock
    from types import SimpleNamespace
    import numpy as np
    source = tmp_path / "input.mp3"
    with wave.open(str(source), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(16000)
        stream.writeframes(b"\0\0" * 16000)
    consumed = []
    def segments():
        consumed.append(True)
        yield SimpleNamespace(text="  Проверка ")
        yield SimpleNamespace(text=" GPU  ")
    transcribe = Mock(return_value={"text": "  Проверка GPU  "} if engine == "openai" else (segments(), None))
    monkeypatch.setattr(app, "ENGINE", engine)
    monkeypatch.setattr(app, "MODEL_NAME", "small")
    monkeypatch.setattr(app, "MODEL", SimpleNamespace(transcribe=transcribe))
    result = app.decode_and_transcribe(source, tmp_path / "audio.f32")
    audio = transcribe.call_args.args[0]
    assert audio.dtype == np.float32 and len(audio) == 16000
    options = {"language": "ru", "task": "transcribe", "beam_size": 3, "temperature": 0.0, "condition_on_previous_text": False}
    if engine == "openai":
        options.update(fp16=True, verbose=None)
    else:
        assert consumed == [True]
    assert transcribe.call_args.kwargs == options
    assert result == {"text": "Проверка GPU", "language": "ru", "model": "small", "duration_seconds": 1.0}
    oversized = "я" * (3 * 1024 * 1024)
    transcribe.return_value = {"text": oversized} if engine == "openai" else (iter([SimpleNamespace(text=oversized)]), None)
    with pytest.raises(ValueError, match="Transcript too large"):
        app.decode_and_transcribe(source, tmp_path / "large.f32")


def test_failed_inference_is_retryable_and_logs_no_payload(monkeypatch, capsys):
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    def fail(_source, _output):
        raise RuntimeError("secret traceback transcript payload")
    monkeypatch.setattr(app, "decode_and_transcribe", fail)
    client = TestClient(app.app)
    result = client.post("/v1/transcribe", content=b"private audio payload", headers={"Authorization": "Bearer isolated-test-key", "Content-Type": "audio/mpeg"})
    assert result.status_code == 503
    assert result.json()["error"]["retryable"] is True
    assert result.json()["error"]["code"] == "ASR_UNAVAILABLE"
    logged = capsys.readouterr().err
    assert '"error_code": "ASR_UNAVAILABLE"' in logged
    for secret in ["isolated-test-key", "private audio", "transcript payload", "traceback"]:
        assert secret not in logged and secret not in result.text


def test_concurrent_request_is_busy_and_cancellation_keeps_gpu_lock(monkeypatch):
    import asyncio
    import threading
    from starlette.requests import Request
    monkeypatch.setenv("PTS_ASR_KEY", "isolated-test-key")
    started, release = threading.Event(), threading.Event()
    def inference(source, _output):
        started.set()
        assert release.wait(5)
        assert source.exists()  # A cancelled request must retain its temp files.
        return {"text": "test", "language": "ru", "model": "medium", "duration_seconds": 1}
    monkeypatch.setattr(app, "decode_and_transcribe", inference)
    def request():
        async def receive():
            return {"type": "http.request", "body": b"fixture", "more_body": False}
        return Request({"type": "http", "headers": [(b"authorization", b"Bearer isolated-test-key"), (b"content-type", b"audio/mpeg")]}, receive)
    async def scenario():
        monkeypatch.setattr(app, "LOCK", asyncio.Lock())
        first = asyncio.create_task(app.transcribe(request()))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            assert (await app.transcribe(request())).status_code == 503
            first.cancel()
            await asyncio.sleep(0)
            assert app.LOCK.locked()
            assert (await app.transcribe(request())).status_code == 503
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert not app.LOCK.locked()
    asyncio.run(scenario())
