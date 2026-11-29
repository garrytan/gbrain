"""A loopback fake of the OpenAI-compatible chat and embeddings endpoints Auto-Ontology calls, for keyless tests.

Auto-Ontology's conversation graph asks its reasoning model for structured output through tool calls (it
forces function calling for Claude model ids) and embeds with an OpenAI-compatible /embeddings endpoint.
This server answers both from fixed rules, so the AO providers can ingest and retrieve with no network and
no key:

  POST .../embeddings         a deterministic unit vector per input (sha256-seeded), at the requested
                              dimensions or 2,048 (models.ts AO_EMBED_DIMENSIONS)
  POST .../chat/completions   one tool call to the first offered tool: for GraphExtractionResult, the
                              fixture graph below; for any other schema, the smallest object the schema
                              accepts (empty lists, first enum value, defaults)

Every request is recorded in .requests (path, model, tool name, Authorization header present) so a test can
check what reached the endpoint. Standard library only: it runs in the harness venv and in Auto-Ontology's.
"""
from __future__ import annotations

import hashlib
import json
import math
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIMENSIONS = 2048

FIXTURE_GRAPH = {
    "nodes": [
        {"name": "Falcon parcel tracker", "type": "Project", "kinds": ["object"],
         "description": "The parcel tracker the user is building.", "source_turns": [0],
         "evidence": "the Falcon parcel tracker"},
        {"name": "Redis", "type": "Technology", "kinds": ["object"], "description": "The cache the tracker uses.",
         "source_turns": [0], "evidence": "Redis as the cache"},
        {"name": "Daily label cap 4800 parcels", "type": "Metric", "kinds": ["fact"],
         "description": "The tracker's daily label cap is 4800 parcels.", "key": "daily_label_cap",
         "value": "4800 parcels", "source_turns": [1], "evidence": "daily label cap is 4800 parcels"},
    ],
    "edges": [
        {"source": "Falcon parcel tracker", "target": "Redis", "role": "built_with", "source_turns": [0],
         "evidence": "Redis as the cache"},
    ],
}


def vector(text: str, dims: int = DIMENSIONS) -> list[float]:
    raw = b""
    counter = 0
    while len(raw) < dims:
        raw += hashlib.sha256(f"{counter}:{text}".encode()).digest()
        counter += 1
    values = [(b - 127.5) / 127.5 for b in raw[:dims]]
    norm = math.sqrt(sum(v * v for v in values)) or 1.0
    return [v / norm for v in values]


def minimal(schema: dict, defs: dict) -> object:
    if "$ref" in schema:
        return minimal(defs[schema["$ref"].split("/")[-1]], defs)
    if "default" in schema:
        return schema["default"]
    if "enum" in schema:
        return schema["enum"][0]
    if "const" in schema:
        return schema["const"]
    for key in ("anyOf", "oneOf", "allOf"):
        if key in schema:
            options = [o for o in schema[key] if o.get("type") != "null"] or schema[key]
            return minimal(options[0], defs)
    kind = schema.get("type")
    if isinstance(kind, list):
        kind = next((k for k in kind if k != "null"), "null")
    if kind == "object" or "properties" in schema:
        props = schema.get("properties") or {}
        return {name: minimal(props[name], defs) for name in schema.get("required", [])}
    return {"array": [], "string": "", "integer": 0, "number": 0, "boolean": False, "null": None}.get(kind, None)


class FakeUpstream:
    def __init__(self):
        self.requests: list[dict] = []
        handler = self._handler()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def start(self) -> "FakeUpstream":
        self.thread.start()
        return self

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _handler(self):
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def _send(self, status: int, body: dict) -> None:
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                record = {"path": self.path, "model": body.get("model"), "auth": bool(self.headers.get("authorization"))}
                fake.requests.append(record)
                if self.path.endswith("/embeddings"):
                    inputs = body.get("input")
                    inputs = [inputs] if isinstance(inputs, str) else list(inputs or [])
                    dims = int(body.get("dimensions") or DIMENSIONS)
                    return self._send(200, {"object": "list", "model": body.get("model"),
                                            "data": [{"object": "embedding", "index": i, "embedding": vector(str(t), dims)}
                                                     for i, t in enumerate(inputs)],
                                            "usage": {"prompt_tokens": len(inputs), "total_tokens": len(inputs)}})
                if self.path.endswith("/chat/completions"):
                    tools = body.get("tools") or []
                    if not tools:
                        message = {"role": "assistant", "content": "ok"}
                    else:
                        fn = tools[0]["function"]
                        record["tool"] = fn["name"]
                        params = fn.get("parameters") or {}
                        args = FIXTURE_GRAPH if fn["name"] == "GraphExtractionResult" else minimal(params, params.get("$defs") or {})
                        message = {"role": "assistant", "content": None, "tool_calls": [{
                            "id": f"call_{len(fake.requests)}", "type": "function",
                            "function": {"name": fn["name"], "arguments": json.dumps(args)}}]}
                    return self._send(200, {"id": f"chatcmpl-{len(fake.requests)}", "object": "chat.completion",
                                            "model": body.get("model"), "choices": [{"index": 0, "message": message,
                                            "finish_reason": "tool_calls" if tools else "stop"}],
                                            "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}})
                return self._send(404, {"error": {"message": f"fake upstream does not serve {self.path}"}})

        return Handler
