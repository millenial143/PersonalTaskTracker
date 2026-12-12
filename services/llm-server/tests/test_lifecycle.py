import asyncio
import sys
from pathlib import Path
from uuid import uuid4
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from contracts import GenerateInput, RecoveryInput, ServiceError, GenerateOutput
from lifecycle import Lifecycle
from settings import Settings
from gpu_state import GpuState, initialize


class Runner:
    def __init__(self):
        self.events = []
        self.delay = 0
        self.models = []
        self.fail_unload = False
    async def preflight(self, text): pass
    async def generate(self, text):
        self.events.append("generate")
        try:
            await asyncio.sleep(self.delay)
            return GenerateOutput(request_id=text.request_id, content="generic result", model="phi4", done_reason="stop")
        finally:
            self.events.append("request_closed")
    async def unload_all(self):
        self.events.append("unload")
        if self.fail_unload:
            raise RuntimeError("network")
        self.models = []
    async def running(self):
        self.events.append("ps")
        return self.models
    async def close(self): pass


def request():
    return GenerateInput(messages=[{"role":"user","content":"input"}], request_id=str(uuid4()))


def test_timeout_closes_before_unload_and_free(tmp_path):
    async def run():
        initialize(tmp_path)
        runner = Runner()
        runner.delay = 10
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), deadline=.03), runner)
        await state.start()
        with pytest.raises(ServiceError) as error:
            await state.process(request())
        assert error.value.code == "MODEL_TIMEOUT"
        assert runner.events[:4] == ["generate", "request_closed", "unload", "ps"]
        assert state.snapshot()["owner"] == "free"
        await state.close()
    asyncio.run(run())


def test_failed_cleanup_and_manual_recovery(tmp_path):
    async def run():
        initialize(tmp_path)
        runner = Runner()
        runner.delay, runner.fail_unload = 10, True
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), deadline=.01), runner)
        await state.start()
        with pytest.raises(ServiceError): await state.process(request())
        snapshot = state.snapshot()
        assert snapshot["phase"] == "recovery"
        with pytest.raises(ServiceError): await state.process(request())
        with pytest.raises(ServiceError):
            await state.recover(RecoveryInput(request_id=str(uuid4()), expected_generation=snapshot["generation"]+1, confirm_ollama_restarted=True))
        await state.recover(RecoveryInput(request_id=str(uuid4()), expected_generation=snapshot["generation"], confirm_ollama_restarted=True))
        assert state.snapshot()["owner"] == "free"
        await state.close()
    asyncio.run(run())


def test_restart_loading_not_freed_by_empty_ps(tmp_path):
    async def run():
        initialize(tmp_path)
        old = GpuState(tmp_path, "llm").open()
        old.try_acquire()
        old.close()
        runner = Runner()
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), watchdog=.01), runner)
        await state.start()
        await asyncio.sleep(.035)
        assert state.recovery and state.snapshot()["owner"] == "llm"
        assert "ps" not in runner.events
        await state.close()
    asyncio.run(run())


def test_idle_new_request_delays_unload(tmp_path):
    async def run():
        initialize(tmp_path)
        runner = Runner()
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), idle=.04), runner)
        await state.start()
        await state.process(request())
        await asyncio.sleep(.02)
        await state.process(request())
        await asyncio.sleep(.025)
        assert state.snapshot()["owner"] == "llm"
        await asyncio.sleep(.03)
        assert state.snapshot()["owner"] == "free"
        assert runner.events.count("unload") == 1
        await state.close()
    asyncio.run(run())


def test_watchdog_cannot_free_loading_and_busy_is_not_queued(tmp_path):
    async def run():
        initialize(tmp_path)
        runner = Runner()
        runner.delay = .06
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), watchdog=.01), runner)
        await state.start()
        first = asyncio.create_task(state.process(request()))
        await asyncio.sleep(.02)
        assert state.snapshot()["owner"] == "llm"
        assert "ps" not in runner.events
        with pytest.raises(ServiceError) as error:
            await state.process(request())
        assert error.value.code == "SERVICE_BUSY"
        await first
        await state.close()
    asyncio.run(run())


def test_admission_does_not_cancel_unload_already_in_progress(tmp_path):
    async def run():
        initialize(tmp_path)
        started = asyncio.Event()
        finish = asyncio.Event()
        class SlowRunner(Runner):
            async def unload_all(self):
                started.set()
                await finish.wait()
                await super().unload_all()
        runner = SlowRunner()
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), idle=.01), runner)
        await state.start()
        await state.process(request())
        await started.wait()
        second = asyncio.create_task(state.process(request()))
        await asyncio.sleep(.01)
        assert not second.done()
        finish.set()
        await second
        assert runner.events.count("generate") == 2
        assert state.snapshot()["owner"] == "llm"
        await state.close()
    asyncio.run(run())


def test_admission_rechecks_recovery_after_failed_idle_cleanup(tmp_path):
    async def run():
        initialize(tmp_path)
        started, finish = asyncio.Event(), asyncio.Event()
        class FailingUnload(Runner):
            async def unload_all(self):
                started.set()
                await finish.wait()
                raise RuntimeError("unconfirmed")
        runner = FailingUnload()
        state = Lifecycle(Settings(key="k", gpu_directory=str(tmp_path), idle=.01), runner)
        await state.start()
        await state.process(request())
        await started.wait()
        second = asyncio.create_task(state.process(request()))
        await asyncio.sleep(.01)
        finish.set()
        with pytest.raises(ServiceError) as error:
            await second
        assert error.value.code == "GPU_BUSY"
        assert runner.events.count("generate") == 1
        assert state.snapshot()["phase"] == "recovery"
        await state.close()
    asyncio.run(run())
