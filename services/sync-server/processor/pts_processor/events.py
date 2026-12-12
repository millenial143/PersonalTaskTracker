from contextvars import ContextVar
from datetime import datetime, timezone
import json
import sys

context = ContextVar("processor_request", default={})


def log(event, **fields):
    print(json.dumps({"timestamp": datetime.now(timezone.utc).isoformat(), "event": event,
                      "service": "processor", **context.get(), **fields}), file=sys.stderr, flush=True)
