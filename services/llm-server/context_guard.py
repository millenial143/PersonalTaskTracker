"""Fail-closed phi4 context adapter; byte-BPE upper bound, never chars / 4."""
import hashlib
import json
from contracts import ServiceError

# Filled from the official Ollama registry manifest, not an arbitrary HF tokenizer.
PHI4_MANIFEST = "ac896e5b8b34a1f4efa7b14d7520725140d5512484457fab45d2a4ea14c69dba"
PHI4_TEMPLATE_SHA256 = "32695b892af87ef8fca6e13a1a31c67c1441d7398be037e366e2fc763857c06a"


def check_context(payload, options, tag, shown):
    info = shown.get("model_info", {})
    template = shown.get("template", "")
    if (tag.get("digest", "").removeprefix("sha256:") != PHI4_MANIFEST or
            hashlib.sha256(template.encode()).hexdigest() != PHI4_TEMPLATE_SHA256 or
            info.get("tokenizer.ggml.model") != "gpt2" or
            info.get("tokenizer.ggml.pre") != "dbrx" or
            info.get("phi3.context_length") != 16384 or shown.get("system", "") or
            options["num_ctx"] > 16384):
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
