"""Versioned public contract. No implicit truncation or model-output coercion."""
from uuid import UUID
from pydantic import BaseModel, ConfigDict, Field, field_validator

TEXT_LIMIT = 65536
BODY_LIMIT = 524288


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ProcessInput(StrictModel):
    mode: str
    recording_id: str
    request_id: str
    text: str

    @field_validator("recording_id", "request_id")
    @classmethod
    def valid_uuid(cls, value):
        UUID(value)
        return value

    @field_validator("text")
    @classmethod
    def nonempty(cls, value):
        if not value.strip():
            raise ValueError("empty text")
        value.encode("utf-8")
        return value


class TaskResult(StrictModel):
    title: str = Field(min_length=1, max_length=300)
    description: str = Field(min_length=1)

    @field_validator("title")
    @classmethod
    def title_valid(cls, value):
        if not value.strip() or any(c in value for c in "\r\n\u2028\u2029"):
            raise ValueError("invalid title")
        value.encode("utf-8")
        return value

    @field_validator("description")
    @classmethod
    def description_valid(cls, value):
        if not value.strip() or len(value.encode("utf-8")) > TEXT_LIMIT:
            raise ValueError("invalid description")
        return value


class ProcessOutput(TaskResult):
    mode: str = "task"
    model: str
    prompt_version: str
    mock: bool = False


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
