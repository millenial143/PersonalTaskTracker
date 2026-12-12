"""Durable, fail-closed single-GPU ownership. Standard library; Linux local FS only.

This file is intentionally identical in both standalone processing services.
Lock files are stable inodes: never remove or replace them while deployed.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import tempfile
import uuid


class GpuStateError(RuntimeError):
    pass


class GpuStateInvalid(GpuStateError):
    pass


class GpuInstanceBusy(GpuStateError):
    pass


def _lock_file(path, create=False):
    try:
        return os.open(path, (os.O_CREAT if create else 0) | os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW, 0o666)
    except OSError as error:
        raise GpuStateInvalid("GPU_STATE_INVALID: stable lock file missing or inaccessible") from error


@contextmanager
def _transition(directory, create=False):
    fd = _lock_file(directory / "transition.lock", create=create)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _read(directory, gpu_id):
    try:
        path = directory / "state.json"
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as stream:
            raw = stream.read(8193)
        state = json.loads(raw)
        valid = (len(raw) <= 8192 and isinstance(state, dict)
                 and type(state.get("schema_version")) is int and state["schema_version"] == 1
                 and state.get("gpu_id") == gpu_id
                 and state.get("owner") in ("free", "whisper", "llm")
                 and type(state.get("generation")) is int and state["generation"] >= 0
                 and state.get("phase") in ("loading", "active", "idle", "unloading", "recovery")
                 and isinstance(state.get("owner_instance_id"), str)
                 and isinstance(state.get("updated_at"), str))
        if not valid or datetime.fromisoformat(state["updated_at"]).tzinfo is None:
            raise ValueError("Invalid state fields")
        if state["owner"] == "free":
            if state["owner_instance_id"] != "" or state["phase"] != "idle":
                raise ValueError("Invalid free state")
        else:
            uuid.UUID(state["owner_instance_id"])
        return state
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        raise GpuStateInvalid("GPU_STATE_INVALID: missing, corrupt or incompatible state") from error


def _write(directory, state):
    state = dict(state, updated_at=datetime.now(timezone.utc).isoformat())
    fd, path = tempfile.mkstemp(prefix=".state-", dir=directory)
    try:
        # Shared services run as the same host UID/GID; never chmod user secrets.
        with os.fdopen(fd, "w") as stream:
            json.dump(state, stream, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(path, directory / "state.json")
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if os.path.exists(path):
            os.unlink(path)
    return state


def initialize(directory, gpu_id="0"):
    """Explicit offline setup only. Never repairs/overwrites existing state."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    protocol_files = ("transition.lock", "whisper.instance.lock", "llm.instance.lock", "whisper.worker.lock")
    if not os.path.lexists(directory / "state.json") and any(os.path.lexists(directory / name) for name in protocol_files):
        raise GpuStateInvalid("GPU_STATE_INVALID: existing GPU directory has lost its state; initialization is not recovery")
    if os.path.lexists(directory / "state.json") and not all(os.path.lexists(directory / name) for name in protocol_files):
        raise GpuStateInvalid("GPU_STATE_INVALID: existing GPU directory has lost stable lock files")
    locks = []
    try:
        for name in ("whisper.instance.lock", "llm.instance.lock", "whisper.worker.lock"):
            fd = _lock_file(directory / name, create=True)
            locks.append(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise GpuInstanceBusy("Stop processing services before initializing GPU state") from error
        with _transition(directory, create=True):
            if os.path.lexists(directory / "state.json"):
                return _read(directory, gpu_id)
            return _write(directory, {"schema_version": 1, "gpu_id": gpu_id,
                          "owner": "free", "owner_instance_id": "", "generation": 0,
                          "phase": "idle"})
    finally:
        for fd in locks:
            os.close(fd)


class GpuState:
    def __init__(self, directory, role, gpu_id="0", instance_id=None):
        if role not in ("whisper", "llm"):
            raise ValueError("Invalid GPU owner role")
        self.directory, self.role, self.gpu_id = Path(directory), role, str(gpu_id)
        self.instance_id = str(uuid.UUID(instance_id)) if instance_id else str(uuid.uuid4())
        self._fd = None

    def open(self):
        if self._fd is not None:
            return self
        fd = _lock_file(self.directory / (self.role + ".instance.lock"))
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.snapshot()
        except BlockingIOError as error:
            os.close(fd)
            raise GpuInstanceBusy("Another service instance owns this role") from error
        except BaseException:
            os.close(fd)
            raise
        self._fd = fd
        return self

    def close(self):
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    def snapshot(self):
        with _transition(self.directory):
            return _read(self.directory, self.gpu_id)

    def _require_open(self):
        if self._fd is None:
            raise GpuStateError("Lifetime role lock is not held")

    def try_acquire(self):
        self._require_open()
        with _transition(self.directory):
            state = _read(self.directory, self.gpu_id)
            if state["owner"] != "free":
                return None
            return _write(self.directory, dict(state, owner=self.role,
                          owner_instance_id=self.instance_id,
                          generation=state["generation"] + 1, phase="loading"))

    def _matches(self, state, lease):
        return (state["owner"] == self.role and state["owner_instance_id"] == self.instance_id
                and all(state[key] == lease.get(key) for key in ("owner", "owner_instance_id", "generation")))

    def set_phase(self, lease, phase):
        self._require_open()
        if phase not in ("loading", "active", "idle", "unloading", "recovery"):
            raise ValueError("Invalid phase")
        with _transition(self.directory):
            state = _read(self.directory, self.gpu_id)
            if not self._matches(state, lease):
                raise GpuStateError("GPU ownership changed")
            return _write(self.directory, dict(state, phase=phase))

    def release(self, lease):
        self._require_open()
        with _transition(self.directory):
            state = _read(self.directory, self.gpu_id)
            if not self._matches(state, lease):
                return False
            _write(self.directory, dict(state, owner="free", owner_instance_id="", phase="idle"))
            return True

    def adopt(self, expected_generation):
        """Own-role stale state only. Caller must recover runtime before release."""
        self._require_open()
        with _transition(self.directory):
            state = _read(self.directory, self.gpu_id)
            if state["owner"] != self.role or state["generation"] != expected_generation:
                raise GpuStateError("GPU recovery generation or owner changed")
            return _write(self.directory, dict(state, owner_instance_id=self.instance_id,
                          generation=state["generation"] + 1, phase="recovery"))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Explicit offline GPU state initialization (never reset)")
    parser.add_argument("directory", type=Path)
    parser.add_argument("--gpu-id", default="0")
    args = parser.parse_args()
    initialize(args.directory, args.gpu_id)
