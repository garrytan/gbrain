"""Auto-Ontology's chat-history memory as a child process, run inside Auto-Ontology's own venv.

The harness venv and Auto-Ontology's venv cannot be one environment: Auto-Ontology pins its own
dependency tree (its uv.lock at the commit in auto-ontology.lock.json) and the harness pins another. So
mpw/ao_provider.py, in the harness venv, starts this file with Auto-Ontology's interpreter and talks to it
over JSON lines on stdin and stdout. This file imports only the standard library and Auto-Ontology, never
mpw, and vendors nothing: every memory operation is a call into Auto-Ontology's own code at its pin.

  ingest          run_conversation_ingest (turn rows and one vector per turn), then, for the graph arm,
                  populate_conversation_graph (nodes, knowledge and semantic edges, node and path vectors)
  search_turns    search_turns: Auto-Ontology's plain turn-vector search (the graph's own ablation)
  search_semantic search_semantic: node and path search unioned with turn search, plus the prose note
  reset           delete_all_data for one memory scope
  shutdown        stop the embedded Postgres and exit

Storage is an embedded PostgreSQL with pgvector (the pg0-embedded wheel the lock adds), started here under the
isolated HOME the provider gives this process, listening on loopback only, and migrated with Auto-Ontology's own
Alembic scripts from its pinned checkout.

The model endpoints come only from this process's environment, which the provider builds from the metering
proxy's AO route profile after checking that every role points at the proxy (ao_provider.ao_child_env). This
file adds nothing to that environment beyond the POSTGRES_* variables.

Protocol: one JSON object per line. A request is {"op": ..., ...}; a reply is {"ok": true, "result": ...} or
{"ok": false, "error": "<type>: <message>", "trace": "..."}. The first reply, before any request, says whether
Postgres came up and migrated. Auto-Ontology's own prints and logs go to stderr, so stdout carries only protocol
lines.
"""
from __future__ import annotations

import dataclasses
import json
import logging
import os
import subprocess
import sys
import time
import traceback

PG_INSTANCE = "mpw-ao"
PG_USER = "ao"
PG_PASSWORD = "mpw-ao-local"
PG_DATABASE = "auto_ontology"


def _start_postgres() -> dict:
    import pg0

    pg = pg0.Pg0(name=PG_INSTANCE, username=PG_USER, password=PG_PASSWORD, database=PG_DATABASE,
                 config={"listen_addresses": "127.0.0.1"})
    try:
        info = pg.start()
    except pg0.Pg0AlreadyRunningError:
        info = pg.info()
    os.environ.update({
        "POSTGRES_HOST": "127.0.0.1", "POSTGRES_PORT": str(info.port), "POSTGRES_USER": PG_USER,
        "POSTGRES_PASSWORD": PG_PASSWORD, "POSTGRES_DATABASE": PG_DATABASE,
    })
    return {"port": info.port, "version": info.version}


def _stop_postgres() -> None:
    import pg0

    pg0.Pg0(name=PG_INSTANCE).stop()


def _migrate(src: str) -> None:
    proc = subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=src, env=dict(os.environ),
                          stdout=sys.stderr, stderr=sys.stderr, timeout=600)
    if proc.returncode != 0:
        raise RuntimeError(f"Auto-Ontology's migrations failed (alembic exit {proc.returncode}); see the worker's stderr")


def _jsonable(value):
    if dataclasses.is_dataclass(value):
        return {k: _jsonable(v) for k, v in dataclasses.asdict(value).items()}
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_jsonable(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _turn(hit) -> dict:
    return {"turn_index": hit.turn_index, "session_index": hit.session_index, "time_anchor": hit.time_anchor,
            "question": hit.question, "answer": hit.answer, "distance": hit.distance}


def ingest(req: dict) -> dict:
    from auto_ontology.conversations import Conversation, run_conversation_ingest, turns_from_sessions

    turns = turns_from_sessions(req["sessions"])
    conversation = Conversation(conversation_id=req["conversation_id"], turns=tuple(turns))
    t0 = time.monotonic()
    vectors = run_conversation_ingest(conversation, database_name=req["database"])
    if vectors != len(turns):
        raise RuntimeError(f"Auto-Ontology embedded {vectors} of {len(turns)} turns; a partial memory is not scored")
    out = {"turns": len(turns), "turn_vectors": vectors, "turn_sessions": [t.session_index for t in turns],
           "ingest_s": round(time.monotonic() - t0, 2), "graph": None}
    if req.get("graph"):
        from auto_ontology.conversations.semantic import populate_conversation_graph

        t1 = time.monotonic()
        result = populate_conversation_graph(database_name=req["database"], conversation_id=req["conversation_id"],
                                             **(req.get("graph_options") or {}))
        out["graph"] = {**_jsonable(result), "graph_s": round(time.monotonic() - t1, 2)}
    return out


def search_turns(req: dict) -> dict:
    from auto_ontology.retrieval.conversation import search_turns as ao_search_turns

    hits = ao_search_turns(req["query"], database_name=req["database"], top_k=int(req["top_k"]),
                           widen=int(req.get("widen", 0)))
    return {"turns": [_turn(h) for h in hits]}


def search_semantic(req: dict) -> dict:
    from auto_ontology.retrieval.conversation import search_semantic as ao_search_semantic

    hits = ao_search_semantic(req["query"], database_name=req["database"], top_k=int(req["top_k"]),
                              widen=int(req.get("widen", 0)), node_k=int(req["node_k"]), path_k=int(req["path_k"]),
                              node_turns=int(req["node_turns"]), hybrid=True)
    nodes = [{"id": str(n.get("id")), "name": n.get("name"), "type": n.get("type"), "kinds": _jsonable(n.get("kinds")),
              "turn_indexes": sorted(int(i) for i in (n.get("turn_indexes") or []))} for n in hits.nodes]
    edges = [{"source_id": str(e.get("source_id")), "target_id": str(e.get("target_id")), "layer": e.get("type"),
              "role": e.get("role"), "derived": e.get("derived")} for e in hits.edges]
    return {"turns": [_turn(h) for h in hits.turns], "note": hits.note, "graph": hits.graph, "nodes": nodes,
            "edges": edges, "via_paths": list(hits.via_paths)}


def reset(req: dict) -> dict:
    from auto_ontology.dal.reset import delete_all_data

    return {"reset": _jsonable(delete_all_data(req["database"]))}


OPS = {"ingest": ingest, "search_turns": search_turns, "search_semantic": search_semantic, "reset": reset}


def main() -> int:
    proto = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    logging.basicConfig(level=os.environ.get("MPW_AO_LOG_LEVEL", "INFO"), stream=sys.stderr)

    def reply(obj: dict) -> None:
        proto.write(json.dumps(obj, default=str) + "\n")
        proto.flush()

    try:
        ready = _start_postgres()
        _migrate(os.environ["MPW_AO_SRC"])
    except Exception as e:  # noqa: BLE001 - reported to the provider, which raises a typed error
        reply({"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-4000:]})
        return 1
    reply({"ok": True, "result": {"ready": ready}})
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            req = json.loads(line)
            if req.get("op") == "shutdown":
                reply({"ok": True, "result": {"shutdown": True}})
                break
            fn = OPS.get(req.get("op"))
            if fn is None:
                reply({"ok": False, "error": f"ValueError: unknown op {req.get('op')!r}"})
                continue
            try:
                reply({"ok": True, "result": fn(req)})
            except Exception as e:  # noqa: BLE001
                reply({"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-4000:]})
    finally:
        _stop_postgres()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
