"""Generic inference wire contract; no application-specific content validation."""
from typing import Literal
import json
from uuid import UUID
from pydantic import BaseModel, ConfigDict, Field, field_validator

TEXT_LIMIT = 65536
BODY_LIMIT = 524288


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Message(StrictModel):
    role: Literal["system", "user", "assistant"]
    content: str

    @field_validator("content")
    @classmethod
    def valid_utf8(cls, value):
        value.encode("utf-8")
        return value


class Options(StrictModel):
    temperature: float = Field(default=0, ge=0, le=2, allow_inf_nan=False)
    num_ctx: int | None = Field(default=None, ge=128)
    num_predict: int | None = Field(default=None, ge=1)


class GenerateInput(StrictModel):
    request_id: str
    messages: list[Message] = Field(min_length=1, max_length=128)
    response_format: dict | None = None
    options: Options = Field(default_factory=Options)

    @field_validator("response_format")
    @classmethod
    def finite_json_schema(cls, value):
        try:
            json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except RecursionError:
            raise ValueError("schema nesting exceeds JSON parser limit") from None
        return value

    @field_validator("request_id")
    @classmethod
    def valid_uuid(cls, value):
        UUID(value)
        return value


class GenerateOutput(StrictModel):
    request_id: str
    content: str
    model: str
    done_reason: Literal["stop", "length"]
    mock: Literal[False] = False


class RecoveryInput(StrictModel):
    request_id: str
    expected_generation: int = Field(ge=0)
    confirm_ollama_restarted: bool

    @field_validator("request_id")
    @classmethod
    def valid_uuid(cls, value):
        UUID(value)
        return value


class ServiceError(Exception):
    def __init__(self, code, status=503, retryable=True):
        self.code, self.status, self.retryable = code, status, retryable
        super().__init__(code)


def resolved_options(settings, payload):
    context = payload.options.num_ctx or settings.context
    output = payload.options.num_predict or settings.output_tokens
    if context > settings.context or output > settings.output_tokens or output >= context:
        raise ServiceError("INVALID_REQUEST", 422, False)
    return {"temperature": payload.options.temperature, "num_ctx": context, "num_predict": output}
