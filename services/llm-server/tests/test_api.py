import asyncio
import sys
from pathlib import Path
from uuid import uuid4
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import httpx
from app import create_app
from contracts import TaskResult
from settings import Settings


class FakeRunner:
    prompt_version = "sha256:test"
    def __init__(self):
        self.calls = 0
        self.closed = False
    async def preflight(self, text):
        pass
    async def generate(self, text):
        self.calls += 1
        return TaskResult(title="Задача", description=text)
    async def unload_all(self):
        pass
    async def running(self):
        return []
    async def close(self):
        self.closed = True


def payload(**updates):
    return {"mode": "task", "request_id": str(uuid4()), "recording_id": str(uuid4()), "text": "Не удалять 12 файлов.", **updates}


def test_contract_and_auth(capsys):
    asyncio.run(contract_and_auth())
    logs = capsys.readouterr().err
    assert "test-key" not in logs
    assert "Не удалять 12 файлов" not in logs


async def contract_and_auth():
    runner = FakeRunner()
    app = create_app(Settings(key="test-key", gpu_mode="dedicated"), runner)
    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/health")).status_code == 200
        assert (await client.get("/openapi.json")).status_code == 200
        assert (await client.post("/v2/process", json=payload())).status_code == 401
        client.headers["Authorization"] = "Bearer test-key"
        response = await client.post("/v2/process", json=payload())
        assert response.status_code == 200, response.text
        assert response.json()["description"] == "Не удалять 12 файлов."
        assert response.json()["mock"] is False
        for data in (payload(extra=1), payload(request_id="bad"), payload(text=" "), payload(text=1)):
            assert (await client.post("/v2/process", json=data)).status_code == 422
        assert (await client.post("/v2/process", json=payload(mode="diary"))).json()["error"]["code"] == "MODE_NOT_SUPPORTED"
        assert (await client.post("/v2/process", json=payload(text="я"*32769))).status_code == 413
        assert (await client.post("/v2/process", content=b"x"*524289)).status_code == 413
        assert runner.calls == 1
    assert runner.closed


def test_results_are_not_truncated():
    import pytest
    for data in ({"title": "x"*301, "description": "valid"}, {"title": "a\nb", "description": "valid"},
                 {"title": "valid", "description": "я"*32769}, {"title": "valid", "description": " "}):
        with pytest.raises(ValueError):
            TaskResult(**data)
