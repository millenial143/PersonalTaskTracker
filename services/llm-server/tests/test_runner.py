import asyncio
import json
import sys
from pathlib import Path
import httpx
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner import OllamaRunner
from settings import Settings
from contracts import ServiceError


def test_real_langchain_wire_contract_and_output():
    async def run():
        sent = []
        def handler(request):
            if request.url.path == "/api/ps":
                return httpx.Response(200, json={"models": []})
            data = json.loads(request.content)
            sent.append(data)
            return httpx.Response(200, text=json.dumps({"model": "phi4", "message": {
                "role": "assistant", "content": json.dumps({"title": "Не удалять", "description": "Не удалять 12 файлов."})},
                "done": True, "done_reason": "stop"})+"\n")
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(handler))
        result = await runner.generate("Не удалять 12 файлов.")
        assert result.description == "Не удалять 12 файлов."
        assert len(sent) == 1
        data = sent[0]
        assert data["truncate"] is False and data["shift"] is False
        assert data["stream"] is True
        assert data["options"]["num_ctx"] == 4096
        assert data["options"]["num_predict"] == 1024
        assert data["format"]["additionalProperties"] is False
        assert len(data["messages"]) == 2
        await runner.close()
    asyncio.run(run())


def test_cancel_closes_real_langchain_httpx_stream():
    async def run():
        entered, closed = asyncio.Event(), asyncio.Event()
        class Endless(httpx.AsyncByteStream):
            async def __aiter__(self):
                entered.set()
                await asyncio.Event().wait()
                yield b"unreachable"
            async def aclose(self):
                closed.set()
        async def handler(request):
            return httpx.Response(200, stream=Endless())
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(handler))
        task = asyncio.create_task(runner.generate("test"))
        await asyncio.wait_for(entered.wait(), 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert closed.is_set()
        await runner.close()
    asyncio.run(run())


@pytest.mark.parametrize("content,reason", [('{"title":"a","description":"b"}', "length"),
                                           ('{"title":"a","description":"b","extra":1}', "stop"),
                                           ('not json', "stop")])
def test_invalid_or_incomplete_model_output(content, reason):
    async def run():
        def handler(request):
            return httpx.Response(200, text=json.dumps({"model":"phi4", "message":{"role":"assistant","content":content},
                                 "done":True, "done_reason":reason})+"\n")
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(handler))
        with pytest.raises(ServiceError) as error:
            await runner.generate("test")
        assert error.value.code == "INVALID_MODEL_OUTPUT"
        await runner.close()
    asyncio.run(run())
