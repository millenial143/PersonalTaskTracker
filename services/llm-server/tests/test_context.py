import hashlib
import sys
from pathlib import Path
from uuid import uuid4
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import context_guard as guard
from contracts import GenerateInput, ServiceError


def payload(text="Не удалять 12 файлов.🙂", schema=None):
    return GenerateInput(request_id=str(uuid4()), messages=[{"role":"system","content":"Preserve meaning."},
                         {"role":"user","content":text}], response_format=schema)


def metadata():
    fixtures = Path(__file__).parent / "fixtures"
    manifest = (fixtures / "phi4-manifest.json").read_bytes()
    template = (fixtures / "phi4-template.gotmpl").read_text()
    assert hashlib.sha256(manifest).hexdigest() == guard.PHI4_MANIFEST
    assert hashlib.sha256(template.encode()).hexdigest() == guard.PHI4_TEMPLATE_SHA256
    return {"digest":guard.PHI4_MANIFEST}, {"template":template, "model_info":{
        "tokenizer.ggml.model":"gpt2", "tokenizer.ggml.pre":"dbrx", "phi3.context_length":16384}}


def test_context_boundary_multibyte_and_schema():
    tag, shown = metadata()
    request = payload(schema={"type":"object","properties":{"arbitrary":{"type":"string"}}})
    upper = guard.check_context(request, {"num_ctx":16384,"num_predict":1024}, tag, shown)
    exact = {"num_ctx":upper+1024,"num_predict":1024}
    assert guard.check_context(request, exact, tag, shown) == upper
    assert guard.check_context(payload(), {"num_ctx":16384,"num_predict":1024}, tag, shown) < upper
    with pytest.raises(ServiceError) as error:
        guard.check_context(payload("Не удалять 12 файлов.🙂я", request.response_format), exact, tag, shown)
    assert error.value.code == "CONTEXT_LIMIT"


def test_unknown_digest_template_system_fail_closed():
    tag, shown = metadata()
    for bad_tag, bad_shown in (({"digest":"different"}, shown), (tag,dict(shown,template="modified")), (tag,dict(shown,system="hidden"))):
        with pytest.raises(ServiceError) as error:
            guard.check_context(payload(), {"num_ctx":4096,"num_predict":1024}, bad_tag, bad_shown)
        assert error.value.code == "CONTEXT_CHECK_UNAVAILABLE"


def test_context_counts_all_roles_and_rejects_long_history():
    tag, shown = metadata()
    request = GenerateInput(request_id=str(uuid4()), messages=[{"role":"system","content":"s"},
        {"role":"user","content":"first"},{"role":"assistant","content":"prior reply"},{"role":"user","content":"я"*3000}])
    with pytest.raises(ServiceError) as error:
        guard.check_context(request, {"num_ctx":4096,"num_predict":1024}, tag, shown)
    assert error.value.code == "CONTEXT_LIMIT"
