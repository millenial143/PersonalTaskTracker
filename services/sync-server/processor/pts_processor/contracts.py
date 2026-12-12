"""Strict transcript/task contracts; text is validated, never clipped."""
from typing import Literal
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
        return str(UUID(value))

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
    mode: Literal["task"] = "task"
    model: str = Field(min_length=1, max_length=300)
    prompt_version: str
    mock: Literal[False] = False


class GatewayOutput(StrictModel):
    request_id: str
    content: str
    model: str = Field(min_length=1, max_length=300)
    done_reason: Literal["stop", "length"]
    mock: Literal[False]

    @field_validator("mock", mode="before")
    @classmethod
    def real_result(cls, value):
        if value is not False:
            raise ValueError("mock must be JSON false")
        return value


class ServiceError(Exception):
    def __init__(self, code, status=503, retryable=True):
        self.code, self.status, self.retryable = code, status, retryable
        super().__init__(code)
