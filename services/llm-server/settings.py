from dataclasses import dataclass
import os
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    key: str
    model: str = "phi4"
    ollama_url: str = "http://ollama:11434"
    gpu_mode: str = "shared"
    gpu_directory: str = "/gpu-state"
    gpu_id: str = "0"
    context: int = 4096
    output_tokens: int = 1024
    deadline: float = 1740
    cleanup_timeout: float = 30
    gpu_wait: float = 30
    idle: float = 10
    watchdog: float = 60
    prompt_path: str = str(Path(__file__).parent / "prompts/task.txt")

    def __post_init__(self):
        if not self.key or any(c.isspace() for c in self.key):
            raise ValueError("Set a nonempty bearer key without whitespace")
        if self.gpu_mode not in ("shared", "dedicated"):
            raise ValueError("Invalid GPU mode")
        if not 128 <= self.context <= 16384 or not 1 <= self.output_tokens < self.context:
            raise ValueError("Invalid context/output budget")
        if min(self.deadline, self.cleanup_timeout, self.gpu_wait, self.idle, self.watchdog) <= 0:
            raise ValueError("Timeouts must be positive")

    @classmethod
    def from_env(cls):
        mapping = {
            "key": ("PTS_LLM_KEY", str), "model": ("PTS_LLM_MODEL", str),
            "ollama_url": ("OLLAMA_HOST", str), "gpu_mode": ("PTS_GPU_MODE", str),
            "gpu_directory": ("PTS_GPU_STATE_DIR", str), "gpu_id": ("PTS_GPU_ID", str),
            "context": ("PTS_LLM_CONTEXT", int), "output_tokens": ("PTS_LLM_OUTPUT_TOKENS", int),
            "deadline": ("PTS_LLM_TIMEOUT_SECONDS", float),
            "cleanup_timeout": ("PTS_LLM_CLEANUP_SECONDS", float),
            "gpu_wait": ("PTS_GPU_WAIT_SECONDS", float), "idle": ("PTS_LLM_IDLE_SECONDS", float),
            "watchdog": ("PTS_LLM_WATCHDOG_SECONDS", float), "prompt_path": ("PTS_LLM_PROMPT_FILE", str),
        }
        values = {field: convert(os.environ[name]) for field, (name, convert) in mapping.items() if name in os.environ}
        values.setdefault("key", "")
        return cls(**values)
