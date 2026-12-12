"""Standalone authenticated task-processing HTTP API."""
import asyncio
from contextlib import asynccontextmanager, suppress
import hmac
import json
import time
from uuid import uuid4
from fastapi import FastAPI, Request, Depends
from fastapi.security import HTTPBearer
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from contracts import BODY_LIMIT, TEXT_LIMIT, ProcessInput, ProcessOutput, RecoveryInput, ServiceError
from lifecycle import Lifecycle, log
from settings import Settings


def create_app(settings=None, runner=None, lifecycle=None):
    @asynccontextmanager
    async def lifespan(app):
        nonlocal settings, runner, lifecycle
        settings = settings or Settings.from_env()
        if runner is None:
            from runner import OllamaRunner
            runner = OllamaRunner(settings)
        lifecycle = lifecycle or Lifecycle(settings, runner)
        await lifecycle.start()
        try:
            yield
        finally:
            await lifecycle.close()

    api = FastAPI(title="PTS LLM API", version="2.0.0", lifespan=lifespan)
    documented_bearer = HTTPBearer(auto_error=False)

    def failure(error, request_id):
        return JSONResponse({"error": {"code": error.code, "message": error.code,
                             "retryable": error.retryable}, "request_id": request_id}, status_code=error.status)

    @api.middleware("http")
    async def boundary(request, call_next):
        request.state.request_id = str(uuid4())
        http_request_id = request.state.request_id
        began = time.monotonic()
        route = request.url.path if request.url.path in ("/health", "/docs", "/openapi.json", "/v2/process", "/v2/admin/gpu-state", "/v2/admin/recover-gpu") else "unknown"
        log("http_request_started", request_id=request.state.request_id, route=route, method=request.method)
        if route.startswith("/v2/"):
            supplied = request.headers.get("authorization", "")
            if not hmac.compare_digest(supplied.encode(), ("Bearer " + settings.key).encode()):
                response = failure(ServiceError("UNAUTHORIZED", 401, False), request.state.request_id)
            else:
                body = bytearray()
                async for part in request.stream():
                    body.extend(part)
                    if len(body) > BODY_LIMIT:
                        break
                if len(body) > BODY_LIMIT:
                    response = failure(ServiceError("TEXT_TOO_LARGE", 413, False), request.state.request_id)
                else:
                    request._body = bytes(body)
                    response = await call_next(request)
        else:
            response = await call_next(request)
        log("http_request_finished", request_id=http_request_id, client_request_id=request.state.request_id, route=route,
            status=response.status_code, duration_ms=int((time.monotonic()-began)*1000))
        return response

    @api.exception_handler(ServiceError)
    async def service_error(request, error):
        return failure(error, request.state.request_id)

    @api.exception_handler(RequestValidationError)
    async def validation_error(request, error):
        return failure(ServiceError("INVALID_REQUEST", 422, False), request.state.request_id)

    @api.get("/health")
    async def health():
        return {"status": "ok", "model_loaded": "not_checked", "gpu_recovery_required": lifecycle.recovery}

    @api.post("/v2/process", response_model=ProcessOutput, dependencies=[Depends(documented_bearer)])
    async def process(payload: ProcessInput, request: Request):
        request.state.request_id = payload.request_id
        if payload.mode != "task":
            raise ServiceError("MODE_NOT_SUPPORTED", 422, False)
        if len(payload.text.encode("utf-8")) > TEXT_LIMIT:
            raise ServiceError("TEXT_TOO_LARGE", 413, False)
        log("chain_started", request_id=payload.request_id, recording_id=payload.recording_id,
            model=settings.model, prompt_version=runner.prompt_version)
        began = time.monotonic()
        task = asyncio.create_task(lifecycle.process(payload))
        try:
            # A disconnected sync client must not leave detached generation running.
            while not task.done():
                await asyncio.sleep(.1)
                if await request.is_disconnected():
                    task.cancel()
                    with suppress(asyncio.CancelledError):
                        await task
                    raise ServiceError("MODEL_TIMEOUT")
            result = await task
            output = ProcessOutput(**result.model_dump(), model=settings.model, prompt_version=runner.prompt_version)
            if len(output.model_dump_json().encode()) > BODY_LIMIT:
                raise ServiceError("INVALID_MODEL_OUTPUT", 502)
            log("chain_finished", request_id=payload.request_id, outcome="success", duration_ms=int((time.monotonic()-began)*1000))
            return output
        except ServiceError as error:
            log("chain_finished", request_id=payload.request_id, outcome="error", error_code=error.code,
                duration_ms=int((time.monotonic()-began)*1000))
            raise
        except asyncio.CancelledError:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            raise
        except Exception:
            log("chain_finished", request_id=payload.request_id, outcome="error", error_code="OLLAMA_UNAVAILABLE")
            raise ServiceError("OLLAMA_UNAVAILABLE") from None

    @api.get("/v2/admin/gpu-state", dependencies=[Depends(documented_bearer)])
    async def gpu_state():
        return lifecycle.snapshot()

    @api.post("/v2/admin/recover-gpu", dependencies=[Depends(documented_bearer)])
    async def recover(payload: RecoveryInput, request: Request):
        request.state.request_id = payload.request_id
        return await lifecycle.recover(payload)

    return api


app = create_app()
