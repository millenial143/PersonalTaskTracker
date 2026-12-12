"""Fail-closed phi4 context adapter; byte-BPE upper bound, never chars / 4."""
import hashlib
import json
from contracts import ServiceError
from lifecycle import log

# Fixture provenance only; compatible installed manifests may have other digests.
PHI4_MANIFEST = "ac896e5b8b34a1f4efa7b14d7520725140d5512484457fab45d2a4ea14c69dba"
PHI4_TEMPLATE_SHA256 = "32695b892af87ef8fca6e13a1a31c67c1441d7398be037e366e2fc763857c06a"


def check_context(payload, options, tag, shown):
    reasons = []
    if not isinstance(shown, dict):
        reasons.append("invalid_model_metadata")
        shown = {}
    info = shown.get("model_info")
    if not isinstance(info, dict):
        reasons.append("invalid_model_info")
        info = {}
    template = shown.get("template")
    if not isinstance(template, str):
        reasons.append("invalid_template")
    else:
        try:
            template_hash = hashlib.sha256(template.encode()).hexdigest()
        except UnicodeError:
            template_hash = None
        if template_hash != PHI4_TEMPLATE_SHA256:
            reasons.append("unsupported_template")
    if info.get("tokenizer.ggml.model") != "gpt2":
        reasons.append("unsupported_tokenizer_model")
    if info.get("tokenizer.ggml.pre") != "dbrx":
        reasons.append("unsupported_tokenizer_pre")
    context = info.get("phi3.context_length")
    if type(context) is not int or context != 16384:
        reasons.append("unsupported_model_context")
    if shown.get("system", "") != "":
        reasons.append("unsupported_system_prompt")
    if options["num_ctx"] > 16384:
        reasons.append("requested_context_exceeds_model")
    if reasons:
        # Only fixed reason codes; never log metadata, prompts or credentials.
        log("context_check_failed", error_code="CONTEXT_CHECK_UNAVAILABLE", reasons=reasons)
        raise ServiceError("CONTEXT_CHECK_UNAVAILABLE")
    # Pinned template for arbitrary supported roles. Over-count an end delimiter
    # and assistant prefix even when the last message is already assistant.
    rendered = "".join(f"<|im_start|>{m.role}<|im_sep|>\n{m.content}<|im_end|>\n" for m in payload.messages)
    rendered += "<|im_start|>assistant<|im_sep|>\n"
    # gpt2/dbrx is byte-level BPE. Merges only reduce the byte-unit count.
    # Literal special-token spelling is over-counted; +2 covers BOS/EOS insertion.
    # Schema is a decoding grammar in pinned Ollama, nevertheless budget it too.
    schema = json.dumps(payload.response_format, ensure_ascii=False) if payload.response_format is not None else ""
    upper_bound = len(rendered.encode()) + len(schema.encode()) + 2
    if upper_bound + options["num_predict"] > options["num_ctx"]:
        raise ServiceError("CONTEXT_LIMIT", 413, False)
    return upper_bound
