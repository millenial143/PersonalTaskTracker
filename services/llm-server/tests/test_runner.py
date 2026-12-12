import asyncio
import json
import sys
from pathlib import Path
from uuid import uuid4
import httpx
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner import OllamaRunner
from settings import Settings
from contracts import GenerateInput, ServiceError


def payload(**kwargs):
    return GenerateInput(request_id=str(uuid4()), messages=[{"role":"system","content":"generic instructions"},
                         {"role":"user","content":"input"}], **kwargs)


@pytest.mark.parametrize("reason", ["stop", "length"])
@pytest.mark.parametrize("schema", [None, {"type":"object"}])
def test_generic_wire_contract_raw_content_and_completion_reason(reason, schema):
    async def run():
        sent = []
        def handler(request):
            if request.url.path == "/api/ps": return httpx.Response(200, json={"models":[]})
            assert request.extensions["timeout"]["connect"] == 10
            sent.append(json.loads(request.content))
            return httpx.Response(200, text=json.dumps({"model":"phi4","message":{"role":"assistant","content":"unstructured raw text"},
                                  "done":True,"done_reason":reason})+"\n")
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(handler))
        request = payload(response_format=schema)
        result = await runner.generate(request)
        assert result.content == "unstructured raw text" and result.done_reason == reason
        assert result.request_id == request.request_id
        assert len(sent) == 1
        data = sent[0]
        assert data["truncate"] is False and data["shift"] is False and data["stream"] is True
        assert data["options"] == {"temperature":0,"num_ctx":4096,"num_predict":1024}
        if schema is None:
            assert "format" not in data
        else:
            assert data["format"] == schema
        assert data["messages"] == [m.model_dump() for m in request.messages]
        await runner.close()
    asyncio.run(run())


def test_cancel_closes_httpx_stream():
    async def run():
        entered, closed = asyncio.Event(), asyncio.Event()
        class Endless(httpx.AsyncByteStream):
            async def __aiter__(self):
                entered.set()
                await asyncio.Event().wait()
                yield b"unreachable"
            async def aclose(self): closed.set()
        async def handler(request): return httpx.Response(200, stream=Endless())
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(handler))
        task = asyncio.create_task(runner.generate(payload()))
        await asyncio.wait_for(entered.wait(), 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError): await task
        assert closed.is_set()
        await runner.close()
    asyncio.run(run())


@pytest.mark.parametrize("line", ["not-json", '{"done":true,"done_reason":"unknown","message":{"content":"x"}}',
    '{"done":false,"message":{"content":"unfinished"}}', '{"done":true,"done_reason":"stop","message":{"content":12}}'])
def test_malformed_stream_not_published(line):
    async def run():
        runner = OllamaRunner(Settings(key="k", gpu_mode="dedicated"), httpx.MockTransport(lambda request: httpx.Response(200,text=line+"\n")))
        with pytest.raises(ServiceError) as error: await runner.generate(payload())
        assert error.value.code == "INVALID_MODEL_OUTPUT"
        await runner.close()
    asyncio.run(run())
