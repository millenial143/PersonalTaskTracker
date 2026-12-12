import hashlib
import sys
from pathlib import Path
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import context_guard as guard
from contracts import ServiceError
from settings import Settings


def metadata(monkeypatch):
    template = "fixture rendered using pinned template layout"
    monkeypatch.setattr(guard, "PHI4_MANIFEST", "test-digest")
    monkeypatch.setattr(guard, "PHI4_TEMPLATE_SHA256", hashlib.sha256(template.encode()).hexdigest())
    return {"digest": "test-digest"}, {"template": template, "model_info": {
        "tokenizer.ggml.model": "gpt2", "tokenizer.ggml.pre": "dbrx", "phi3.context_length": 16384}}


def test_context_boundary_multibyte(monkeypatch):
    tag, shown = metadata(monkeypatch)
    generous = Settings(key="k", context=16384)
    upper = guard.check_context(generous, "system", "Не удалять 12 файлов.🙂", tag, shown)
    exact = Settings(key="k", context=upper+1024)
    assert guard.check_context(exact, "system", "Не удалять 12 файлов.🙂", tag, shown) == upper
    with pytest.raises(ServiceError) as error:
        guard.check_context(exact, "system", "Не удалять 12 файлов.🙂я", tag, shown)
    assert error.value.code == "CONTEXT_LIMIT"


def test_unknown_model_template_and_system_fail_closed(monkeypatch):
    tag, shown = metadata(monkeypatch)
    for bad_tag, bad_shown in (({"digest": "different"}, shown),
                              (tag, dict(shown, template="modified")),
                              (tag, dict(shown, system="hidden prompt"))):
        with pytest.raises(ServiceError) as error:
            guard.check_context(Settings(key="k"), "system", "text", bad_tag, bad_shown)
        assert error.value.code == "CONTEXT_CHECK_UNAVAILABLE"


def test_official_registry_fixture_and_russian_prompt():
    fixtures = Path(__file__).parent / "fixtures"
    manifest = (fixtures / "phi4-manifest.json").read_bytes()
    template = (fixtures / "phi4-template.gotmpl").read_text()
    assert hashlib.sha256(manifest).hexdigest() == guard.PHI4_MANIFEST
    assert hashlib.sha256(template.encode()).hexdigest() == guard.PHI4_TEMPLATE_SHA256
    prompt = (Path(__file__).resolve().parents[1] / "prompts/task.txt").read_text()
    shown = {"template":template, "model_info":{"tokenizer.ggml.model":"gpt2", "tokenizer.ggml.pre":"dbrx", "phi3.context_length":16384}}
    tag = {"digest":guard.PHI4_MANIFEST}
    for text in ("Не удалять 12 файлов. Добавить поиск.", "Отправить Ивану 2 отчёта, но не публиковать.", "Проверить UTF-8: ёж, 🙂, 日本語."):
        assert guard.check_context(Settings(key="k"), prompt, text, tag, shown) < 3072
    with pytest.raises(ServiceError) as error:
        guard.check_context(Settings(key="k"), prompt, "я"*3000, tag, shown)
    assert error.value.code == "CONTEXT_LIMIT"
