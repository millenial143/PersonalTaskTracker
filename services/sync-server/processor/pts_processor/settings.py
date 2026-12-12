from dataclasses import dataclass
import math
import os
from pathlib import Path
import ssl
from urllib.parse import urlsplit


def boolean(value):
    if value.lower() not in ("true", "false", "1", "0"):
        raise ValueError("PTS_LLM_GATEWAY_ALLOW_HTTP must be true or false")
    return value.lower() in ("true", "1")


@dataclass(frozen=True)
class Settings:
    key: str
    gateway_url: str
    gateway_key: str
    gateway_ca_file: str = ""
    allow_http: bool = False
    deadline: float = 1770
    prompt_path: str = str(Path(__file__).parent.parent / "prompts/task.txt")

    def __post_init__(self):
        for value in (self.key, self.gateway_key):
            if not value or len(value.encode()) > 4096 or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in value):
                raise ValueError("Set nonempty processor/gateway bearer keys without whitespace")
        try:
            url = urlsplit(self.gateway_url)
            valid_port = url.port is None or 1 <= url.port <= 65535
        except ValueError:
            raise ValueError("Invalid LLM gateway URL") from None
        if (url.scheme not in ("http", "https") or not url.hostname or not valid_port or url.username is not None
                or url.password is not None or url.query or url.fragment or url.path not in ("", "/")
                or any(c.isspace() or ord(c) < 32 for c in self.gateway_url)):
            raise ValueError("LLM gateway URL must contain only scheme, hostname and optional port")
        if url.scheme == "http" and not self.allow_http:
            raise ValueError("LLM gateway requires HTTPS; explicitly set PTS_LLM_GATEWAY_ALLOW_HTTP for trusted HTTP")
        if not math.isfinite(self.deadline) or self.deadline <= 0 or self.deadline > 86400:
            raise ValueError("Processor timeout must be positive and at most one day")

    def tls_context(self):
        context = ssl.create_default_context()
        if self.gateway_ca_file:
            context.load_verify_locations(cafile=self.gateway_ca_file)
        return context

    @classmethod
    def from_env(cls):
        return cls(key=os.environ.get("PTS_PROCESSOR_KEY", ""),
                   gateway_url=os.environ.get("PTS_LLM_GATEWAY_URL", ""),
                   gateway_key=os.environ.get("PTS_LLM_GATEWAY_KEY", ""),
                   gateway_ca_file=os.environ.get("PTS_LLM_GATEWAY_CA_FILE", ""),
                   allow_http=boolean(os.environ.get("PTS_LLM_GATEWAY_ALLOW_HTTP", "false")),
                   deadline=float(os.environ.get("PTS_PROCESSOR_TIMEOUT_SECONDS", "1770")))
