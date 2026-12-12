"""LangChain chain with owned HTTP transport and explicit Ollama lifecycle."""
import asyncio
from contextlib import aclosing
import hashlib
import json
import time
from pathlib import Path
import httpx
from langchain_core.messages import SystemMessage, HumanMessage
from langchain_ollama import ChatOllama
from pydantic import ValidationError
from contracts import BODY_LIMIT, ServiceError, TaskResult
from context_guard import check_context
from lifecycle import log


class NoTruncationTransport(httpx.AsyncBaseTransport):
    """Pinned Ollama accepts fields not yet exposed by ollama-python ChatRequest."""
    def __init__(self, inner=None):
        self.inner = inner or httpx.AsyncHTTPTransport(retries=0)

    async def handle_async_request(self, request):
        if request.url.path == "/api/chat":
            data = json.loads(await request.aread())
            data["truncate"] = False
            data["shift"] = False
            headers = dict(request.headers)
            headers.pop("content-length", None)
            request = httpx.Request(request.method, request.url, headers=headers,
                                    json=data, extensions=request.extensions)
        return await self.inner.handle_async_request(request)

    async def aclose(self):
        await self.inner.aclose()


class OllamaRunner:
    def __init__(self, settings, transport=None):
        self.settings = settings
        self.prompt = Path(settings.prompt_path).read_text()
        if not self.prompt.strip():
            raise ValueError("Empty task prompt")
        self.prompt_version = "sha256:" + hashlib.sha256(self.prompt.encode()).hexdigest()
        self.transport = transport
        self.on_active = lambda: None
        self.http = httpx.AsyncClient(base_url=settings.ollama_url, timeout=10, trust_env=False, transport=transport)

    async def _json(self, method, path, **kwargs):
        began, status, outcome = time.monotonic(), None, "error"
        log("ollama_request_started", method=method, route=path)
        try:
            response = await self.http.request(method, path, **kwargs)
            status = response.status_code
            if response.status_code == 404:
                raise ServiceError("MODEL_NOT_READY")
            response.raise_for_status()
            if len(response.content) > 2*1024*1024:
                raise ValueError("response too large")
            result = response.json()
            if not isinstance(result, dict):
                raise ValueError("bad object")
            outcome = "success"
            return result
        except ServiceError:
            raise
        except (httpx.HTTPError, ValueError):
            raise ServiceError("OLLAMA_UNAVAILABLE") from None
        finally:
            log("ollama_request_finished", method=method, route=path, status=status,
                outcome=outcome, duration_ms=int((time.monotonic()-began)*1000))

    async def preflight(self, text):
        tags = (await self._json("GET", "/api/tags")).get("models")
        if not isinstance(tags, list):
            raise ServiceError("OLLAMA_UNAVAILABLE")
        name = self.settings.model if ":" in self.settings.model.rsplit("/",1)[-1] else self.settings.model + ":latest"
        tag = next((t for t in tags if isinstance(t,dict) and t.get("name") == name), None)
        if tag is None:
            raise ServiceError("MODEL_NOT_READY")
        shown = await self._json("POST", "/api/show", json={"model": self.settings.model})
        check_context(self.settings, self.prompt, text, tag, shown)

    async def generate(self, text):
        # A fresh per-chain client has no detached calls and can be forcibly closed.
        llm = ChatOllama(model=self.settings.model, base_url=self.settings.ollama_url,
                         temperature=0, num_ctx=self.settings.context, num_predict=self.settings.output_tokens,
                         keep_alive=int(self.settings.deadline+self.settings.idle+30),
                         format=TaskResult.model_json_schema(),
                         client_kwargs={"timeout": self.settings.deadline, "trust_env": False},
                         async_client_kwargs={"transport": NoTruncationTransport(self.transport)})
        content = ""
        final = {}
        started = False
        began, outcome = time.monotonic(), "error"
        log("model_request_started", model=self.settings.model, route="/api/chat")
        try:
            async with aclosing(llm.astream([SystemMessage(content=self.prompt), HumanMessage(content=text)])) as stream:
                async for chunk in stream:
                    if not started:
                        self.on_active()
                        started = True
                    if not isinstance(chunk.content, str):
                        raise ServiceError("INVALID_MODEL_OUTPUT", 502)
                    content += chunk.content
                    if len(content.encode()) > BODY_LIMIT:
                        raise ServiceError("INVALID_MODEL_OUTPUT", 502)
                    final.update(chunk.response_metadata)
            if final.get("done_reason") != "stop":
                raise ServiceError("INVALID_MODEL_OUTPUT", 502)
            try:
                result = TaskResult.model_validate_json(content)
            except (ValidationError, ValueError):
                raise ServiceError("INVALID_MODEL_OUTPUT", 502) from None
            try:
                for model in await self.running():
                    log("model_placement", model=model["name"], placement="unknown",
                        size=model.get("size"), size_vram=model.get("size_vram"))
            except ServiceError:
                log("model_placement", model=self.settings.model, placement="unknown")
            outcome = "success"
            return result
        except ServiceError:
            raise
        except asyncio.CancelledError:
            outcome = "cancelled"
            log("model_request_cancelled", model=self.settings.model)
            raise
        except Exception as error:
            # Classify only; never log exception text (it may contain input/output).
            raw = str(error).lower()
            code = "MODEL_OOM" if "out of memory" in raw or "cuda error" in raw else "OLLAMA_UNAVAILABLE"
            raise ServiceError(code) from None
        finally:
            # Pinned langchain-ollama wraps ollama.AsyncClient -> httpx.AsyncClient.
            # Closing the owned pool guarantees the underlying in-flight HTTP is closed.
            await llm._async_client._client.aclose()
            llm._client._client.close()
            log("model_request_transport_closed", model=self.settings.model)
            log("model_request_finished", model=self.settings.model, outcome=outcome,
                duration_ms=int((time.monotonic()-began)*1000))

    async def running(self):
        data = await self._json("GET", "/api/ps")
        models = data.get("models")
        if not isinstance(models, list) or any(not isinstance(m,dict) or not isinstance(m.get("name"),str) or not m["name"] for m in models):
            raise ServiceError("OLLAMA_UNAVAILABLE")
        return models

    async def unload_all(self):
        models = await self.running()
        # Always unload configured model, including an in-flight load not yet in /ps.
        names = {self.settings.model, *(m["name"] for m in models)}
        for name in sorted(names):
            await self._json("POST", "/api/generate", json={"model": name, "keep_alive": 0, "stream": False})
        while await self.running():
            await asyncio.sleep(.2)

    async def close(self):
        await self.http.aclose()
