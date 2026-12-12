import asyncio
import sys
from pathlib import Path
from uuid import uuid4
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import httpx
from app import create_app
from contracts import GenerateOutput
from settings import Settings


def test_response_schema_requires_finite_valid_json():
    import pytest
    from contracts import GenerateInput
    with pytest.raises(ValueError):
        GenerateInput(request_id=str(uuid4()), messages=[{"role":"user","content":"input"}], response_format={"default":float("nan")})


class FakeRunner:
    def __init__(self):
        self.calls = 0
        self.closed = False
    async def preflight(self, payload): pass
    async def generate(self, payload):
        self.calls += 1
        return GenerateOutput(request_id=payload.request_id, content=payload.messages[-1].content, model="phi4", done_reason="stop")
    async def unload_all(self): pass
    async def running(self): return []
    async def close(self): self.closed = True


def payload(**updates):
    return {"request_id": str(uuid4()), "messages": [{"role":"user","content":"Не удалять 12 файлов."}], **updates}


def test_contract_and_auth(capsys):
    asyncio.run(contract_and_auth())
    logs = capsys.readouterr().err
    assert "test-key" not in logs and "Не удалять 12 файлов" not in logs


async def contract_and_auth():
    runner = FakeRunner()
    app = create_app(Settings(key="test-key", gpu_mode="dedicated"), runner)
    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/health")).status_code == 200
        assert (await client.get("/openapi.json")).status_code == 200
        assert (await client.post("/v1/generate", json=payload())).status_code == 401
        client.headers["Authorization"] = "Bearer test-key"
        data = payload()
        response = await client.post("/v1/generate", json=data)
        assert response.status_code == 200, response.text
        assert response.json() == {"request_id":data["request_id"],"content":"Не удалять 12 файлов.","model":"phi4","done_reason":"stop","mock":False}
        for data in (payload(extra=1), payload(request_id="bad"), payload(messages=[]), payload(messages=[{"role":"tool","content":"x"}]),
                     payload(options={"num_ctx":8192}), payload(options={"num_predict":2048}), payload(options={"temperature":3}),
                     payload(options={"num_ctx":128,"num_predict":128}), payload(response_format=[]), payload(model="other")):
            assert (await client.post("/v1/generate", json=data)).status_code == 422
        assert (await client.post("/v2/process", json={"mode":"task"})).status_code == 404
        assert (await client.post("/v1/generate", json=payload(messages=[{"role":"user","content":"я"*32769}]))).status_code == 413
        assert (await client.post("/v1/generate", content=b"x"*524289)).status_code == 413
        assert runner.calls == 1
    assert runner.closed


def test_http_disconnect_reaches_generation_before_deadline():
    import json
    async def run():
        entered, closed = asyncio.Event(), asyncio.Event()
        class WaitingRunner(FakeRunner):
            async def generate(self, payload):
                entered.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    closed.set()
        runner = WaitingRunner()
        app = create_app(Settings(key="k", gpu_mode="dedicated", deadline=6), runner)
        incoming, sent = asyncio.Queue(), []
        body = json.dumps(payload()).encode()
        await incoming.put({"type":"http.request", "body":body, "more_body":False})
        async def receive(): return await incoming.get()
        async def send(message): sent.append(message)
        scope = {"type":"http", "asgi":{"version":"3.0"}, "http_version":"1.1", "method":"POST",
                 "path":"/v1/generate", "raw_path":b"/v1/generate", "query_string":b"", "scheme":"http",
                 "headers":[(b"authorization",b"Bearer k"),(b"content-type",b"application/json")],
                 "server":("test",80), "client":("test",123)}
        async with app.router.lifespan_context(app):
            request = asyncio.create_task(app(scope, receive, send))
            await asyncio.wait_for(entered.wait(), 1)
            await incoming.put({"type":"http.disconnect"})
            await asyncio.wait_for(closed.wait(), .5)
            await asyncio.wait_for(request, 1)
            assert next(m["status"] for m in sent if m["type"] == "http.response.start") == 503
    asyncio.run(run())


def test_repeated_parent_cancellation_does_not_cancel_cleanup():
    from app import cancel_and_join
    async def run():
        active, cleanup, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()
        completed = []
        async def operation():
            active.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleanup.set()
                await finish.wait()
                completed.append(True)
        worker = asyncio.create_task(operation())
        await active.wait()
        join = asyncio.create_task(cancel_and_join(worker))
        await cleanup.wait()
        join.cancel()
        await asyncio.sleep(0)
        join.cancel()
        await asyncio.sleep(0)
        assert not worker.done()
        finish.set()
        await asyncio.wait_for(join, 1)
        assert completed == [True]
    asyncio.run(run())
