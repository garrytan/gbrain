"""Auto-Ontology's chat-history memory as two harness providers: ao-graph and ao-vector.

The ontology-sql preregistration (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md, BEAM lane) runs
Auto-Ontology's conversation memory as ordinary cells of this harness, beside gbrain, with the same reader
prompt, judge and gates:

  ao-graph   Auto-Ontology's conversation graph: populate_conversation_graph builds nodes, knowledge and semantic
             edges and node and path vectors from each conversation (its reasoning model, claude-opus-5-5 here,
             does the extraction), and search_semantic retrieves through node search, path search and turn search,
             with Auto-Ontology's prose note rendered in front of the turns.
  ao-vector  Auto-Ontology's plain turn-vector search (search_turns) over the same turn rows: the graph's own
             ablation. Its ingest embeds turns and builds no graph.

Both run Auto-Ontology's own code at the commit in auto-ontology.lock.json, in its own venv, through
mpw/ao_worker.py (see there for the protocol and the embedded Postgres). Nothing is vendored. When the install is
missing the provider refuses with AO_NOT_INSTALLED and the command that installs it.

Delivered context. Auto-Ontology's own BEAM reader takes top_k 5 turns and a 29,000-character cap. The harness
compares memory systems at one delivered-context target instead (CONTRACTS.md, the delivered_context gate: mean
and p95 within 10% of target_tokens), so these providers ask Auto-Ontology for more candidates than they can
deliver and fill to token_budget exactly, counting the context the way the harness counts it (render_rag_context,
cl100k_base). The order of filling follows Auto-Ontology's own design: for ao-graph the note first, then the turns
the matched nodes cite (breadth-first across nodes, nearest node first, as its _node_spans does), then turn-search
hits by distance; for ao-vector, turn-search hits by distance. A turn that does not fit the room left is skipped,
never cut. What is delivered is shown in transcript order, each turn in Auto-Ontology's own turn block.

Model endpoints. Auto-Ontology reads <ROLE>_ENDPOINT, <ROLE>_API_KEY and <ROLE>_MODEL from its environment and,
when one is unset, falls back to NVIDIA's hosted endpoints. So the worker's environment is built from scratch out
of MPW_CHILD_ENV_AO (the metering proxy's AO route profile for this child, as JSON) and nothing else, after
ao_child_env checks that the roles the conversation path calls (REASONING, EMBED) are all set, point at the proxy
named by MPW_PROXY_URL (same loopback origin) and carry proxy tokens, not keys. Roles it never calls
(NON_REASONING, RERANK) are checked the same way when present and otherwise pointed at a dead loopback port, so no
built-in default can apply. Any failure raises AoProviderError before a process starts.

Config (constructor dict, else MPW_PROVIDER_CONFIG JSON):
  token_budget      delivered cl100k tokens to fill to (default 8000)
  builder_model     Auto-Ontology's REASONING model, checked against the proxy's (ao-graph; default claude-opus-5-5)
  embed_model       Auto-Ontology's EMBED model, checked against the proxy's (default voyage-4-large)
  vector_top_k      turn-search candidates per question (default 100)
  widen             turns either side of each hit, Auto-Ontology's widen (default 0, its default)
  node_k, path_k    node and path search depth (ao-graph; default 8 and 10, Auto-Ontology's defaults)
  node_turns        cap on turns from the node route (ao-graph; default 60, the budget does the real cut)
  ontology_block    "note" (Auto-Ontology's prose note, default) or "graph" (its path rendering)
  note_share        largest share of token_budget the ontology block may take (default 0.5); a longer note falls
                    back to the graph rendering, and a longer graph is left out and recorded
  window_chars, relate, verify, subject_agent   populate_conversation_graph options (ao-graph; its defaults when
                    unset, except relate, which defaults to true as there)
  data_dir          Auto-Ontology's data and Postgres (default <store_dir>/auto-ontology)
  startup_timeout_s worker and Postgres start deadline (default 600)
"""
from __future__ import annotations

import atexit
import hashlib
import html
import json
import os
import queue
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

from memory_bench.memory.base import MemoryProvider
from memory_bench.models import Document

from .context import count_tokens, render_rag_context

# Bump when anything that changes what ingest writes changes (turn parsing, graph options, worker ops).
INGEST_REVISION = "ao-ingest-1"
INGEST_KEYS = ("builder_model", "embed_model", "window_chars", "relate", "verify", "subject_agent")

PROVIDER_DIR = Path(__file__).resolve().parents[1]
LOCK_PATH = PROVIDER_DIR / "auto-ontology.lock.json"
WORKER = Path(__file__).resolve().parent / "ao_worker.py"

# eval/runner/ontology-sql/models.ts: ONTOLOGY_BUILDER_MODEL and AO_EMBED_MODEL (tests check they agree).
DEFAULT_BUILDER_MODEL = "claude-opus-5-5"
DEFAULT_EMBED_MODEL = "voyage-4-large"

AO_ROLES = ("REASONING", "NON_REASONING", "EMBED", "RERANK")
USED_ROLES = ("REASONING", "EMBED")
FIELDS = ("ENDPOINT", "API_KEY", "MODEL")
DEAD_ENDPOINT = "http://127.0.0.1:9/unused/v1"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
PROXY_TOKEN_PREFIX = "mpwp-"
INSTALL_FIX = "bun run harness:ao install"


class AoProviderError(RuntimeError):
    """A refusal before Auto-Ontology starts. code names the check, fix the next step; nothing was started."""

    def __init__(self, code: str, message: str, fix: str):
        self.code, self.fix = code, fix
        super().__init__(f"{code}: {message} Fix: {fix}")


class AoWorkerError(RuntimeError):
    """Auto-Ontology's worker failed a request or died."""


def _origin(url: str) -> tuple[str, str, int | None]:
    u = urlparse(url)
    return u.scheme, (u.hostname or ""), u.port


def ao_child_env(child_env: dict | None, proxy_url: str | None, *, builder_model: str | None, embed_model: str) -> dict:
    """The AO role variables for the worker, or AoProviderError. Only <ROLE>_<FIELD> keys are returned, plus
    DEFAULT_MODELS_<FIELD> on the dead port, so a field Auto-Ontology resolves through its fallback fails on loopback
    instead of reaching NVIDIA's hosted endpoint."""
    if not proxy_url:
        raise AoProviderError("AO_PROXY_UNSET", "MPW_PROXY_URL is not set, so no endpoint can be checked against the metering proxy.",
                              "run AO cells through bun run harness:cell, which starts the proxy and sets it")
    proxy = _origin(proxy_url)
    if proxy[0] != "http" or proxy[1] not in LOOPBACK:
        raise AoProviderError("AO_PROXY_NOT_LOOPBACK", f"MPW_PROXY_URL {proxy_url!r} is not an http loopback URL.",
                              "point MPW_PROXY_URL at the launcher's metering proxy")
    child_env = dict(child_env or {})
    out: dict[str, str] = {}
    for role in AO_ROLES:
        names = [f"{role}_{f}" for f in FIELDS]
        present = [n for n in names if child_env.get(n)]
        if role not in USED_ROLES and not present:
            out.update({f"{role}_ENDPOINT": DEAD_ENDPOINT, f"{role}_API_KEY": f"{PROXY_TOKEN_PREFIX}unused", f"{role}_MODEL": "unused"})
            continue
        missing = [n for n in names if not child_env.get(n)]
        if missing:
            raise AoProviderError("AO_ENDPOINT_UNSET", f"{', '.join(missing)} not set in MPW_CHILD_ENV_AO; Auto-Ontology would fall back to NVIDIA's hosted endpoint.",
                                  "start the cell through bun run harness:cell with the metering proxy's AO route profile")
        endpoint = child_env[f"{role}_ENDPOINT"]
        if _origin(endpoint) != proxy:
            raise AoProviderError("AO_ENDPOINT_NOT_PROXY", f"{role}_ENDPOINT {endpoint!r} is not on the metering proxy {proxy_url!r}.",
                                  "route every Auto-Ontology role through the proxy's AO route profile")
        if not child_env[f"{role}_API_KEY"].startswith(PROXY_TOKEN_PREFIX):
            raise AoProviderError("AO_KEY_NOT_PROXY_TOKEN", f"{role}_API_KEY is not a metering-proxy token; a provider key never reaches the worker.",
                                  "pass the proxy's per-child token for label ao")
        out.update({n: child_env[n] for n in names})
    for role, want in (("REASONING", builder_model), ("EMBED", embed_model)):
        if want is None:
            continue
        got = out[f"{role}_MODEL"].rsplit("/", 1)[-1]
        if got != want:
            raise AoProviderError("AO_MODEL_MISMATCH", f"{role}_MODEL resolves to {got!r}; the cell says {want!r}.",
                                  "make the cell's provider_config and the proxy's AO route profile name the same model")
    out.update({"DEFAULT_MODELS_ENDPOINT": DEAD_ENDPOINT, "DEFAULT_MODELS_API_KEY": f"{PROXY_TOKEN_PREFIX}unused", "DEFAULT_MODELS_MODEL": "unused"})
    return out


def ao_install(repo_root: Path | None = None) -> dict:
    """The installed Auto-Ontology venv for the pinned commit (python, src), or AoProviderError AO_NOT_INSTALLED."""
    root = Path(repo_root or os.environ.get("MPW_REPO_ROOT") or PROVIDER_DIR.parents[1])
    lock_bytes = (PROVIDER_DIR / LOCK_PATH.name).read_bytes()
    lock = json.loads(lock_bytes)
    home = root / ".harness" / "auto-ontology" / lock["commit"]
    ready = home / "ready.json"
    if not ready.exists():
        raise AoProviderError("AO_NOT_INSTALLED", f"Auto-Ontology {lock['commit'][:12]} is not installed under {home}.", INSTALL_FIX)
    info = json.loads(ready.read_text())
    if info.get("lock_sha256") != hashlib.sha256(lock_bytes).hexdigest() or not Path(info.get("python", "")).exists():
        raise AoProviderError("AO_NOT_INSTALLED", f"the install under {home} does not match auto-ontology.lock.json.", INSTALL_FIX)
    return {"python": info["python"], "src": info["src"], "commit": lock["commit"]}


_TURN_LINE = re.compile(r"^(?:\[(?P<prefix>[^\]\n]*)\] )?(?P<role>User|Assistant|System): ", re.M)


def messages_of(doc: Document) -> list[dict]:
    """A document's chat messages for Auto-Ontology's turns_from_messages, with each turn's date as time_anchor.

    Structured messages are used as they are. BEAM documents carry their session as text, one
    "[<date> | Turn <n>] <Role>: <content>" line per message, which is parsed back here; the date in the
    prefix becomes the message's time_anchor, and the document's own timestamp anchors the first message
    when no line states one.
    """
    if doc.messages:
        msgs = [{"role": m.get("role") or "", "content": m.get("content") or "", **({"time_anchor": m["time_anchor"]} if m.get("time_anchor") else {})}
                for m in doc.messages]
    else:
        text = doc.content or ""
        marks = list(_TURN_LINE.finditer(text))
        msgs = []
        for i, m in enumerate(marks):
            body = text[m.end(): marks[i + 1].start() if i + 1 < len(marks) else len(text)].strip()
            prefix = (m.group("prefix") or "").split("|")[0].strip()
            msg = {"role": m.group("role").lower(), "content": body}
            if prefix and not prefix.lower().startswith("turn"):
                msg["time_anchor"] = prefix
            msgs.append(msg)
        if not msgs and text.strip():
            msgs = [{"role": "user", "content": text.strip()}]
    if msgs and doc.timestamp and not any(m.get("time_anchor") for m in msgs):
        msgs[0]["time_anchor"] = doc.timestamp[:10]
    return msgs


def turn_block(turn: dict) -> str:
    """One turn as Auto-Ontology's conversation tool shows it (retrieval/text_to_sql/react/conversation.py), unclipped."""
    attrs = f' n="{turn["turn_index"]}"'
    if turn.get("session_index") is not None:
        attrs += f' session="{turn["session_index"]}"'
    if turn.get("time_anchor"):
        attrs += f' said_on="{html.escape(str(turn["time_anchor"]), quote=True)}"'
    body = f'ASKED: {turn.get("question") or ""}\nANSWERED: {turn.get("answer") or ""}'.replace("</turn", "<\\/turn")
    return f"<turn{attrs}>\n{body}\n</turn>"


def note_block(text: str) -> str:
    return "<conversation_note>\n" + text.replace("</conversation_note", "<\\/conversation_note") + "\n</conversation_note>"


def node_route_order(nodes: list[dict], limit: int) -> list[int]:
    """Turn indexes the matched nodes cite, breadth-first across nodes in rank order (Auto-Ontology's _node_spans)."""
    queues = [list(n.get("turn_indexes") or []) for n in nodes]
    picked: list[int] = []
    for depth in range(max((len(q) for q in queues), default=0)):
        for q in queues:
            if depth < len(q) and q[depth] not in picked and len(picked) < limit:
                picked.append(q[depth])
    return picked


def fill(block: str | None, ranked: list[dict], budget: int) -> tuple[list[dict], int]:
    """The ranked turns that fit with the block under budget cl100k tokens, as the harness renders them; and the count."""
    chosen: list[dict] = []

    def render(turns: list[dict]) -> str:
        docs = ([Document(id="note", content=block)] if block else []) + [
            Document(id=str(t["turn_index"]), content=turn_block(t)) for t in sorted(turns, key=lambda t: t["turn_index"])]
        return render_rag_context(docs)

    used = count_tokens(render([])) if block else 0
    for turn in ranked:
        if budget - used < 32:
            break
        tokens = count_tokens(render(chosen + [turn]))
        if tokens <= budget:
            chosen.append(turn)
            used = tokens
    return sorted(chosen, key=lambda t: t["turn_index"]), used


class _Worker:
    """Auto-Ontology's worker process: one request at a time over JSON lines."""

    def __init__(self, install: dict, env: dict, home: Path, log_path: Path, startup_timeout_s: float):
        self.install, self.home = install, home
        self.lock = threading.Lock()
        self.broken = False
        self.lines: queue.Queue = queue.Queue()
        self.log = open(log_path, "a")
        self.proc = subprocess.Popen([install["python"], str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=self.log, env=env, text=True, cwd=str(home))
        threading.Thread(target=self._read, daemon=True).start()
        self.ready = self._reply(startup_timeout_s)

    def _read(self) -> None:
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def _reply(self, timeout: float | None) -> dict:
        try:
            line = self.lines.get(timeout=timeout)
        except queue.Empty:
            self.broken = True
            self.proc.kill()
            raise AoWorkerError(f"Auto-Ontology's worker sent nothing in {timeout:.0f}s and was stopped, so no late reply can answer a later request; its log is {self.log.name}") from None
        if line is None:
            raise AoWorkerError(f"Auto-Ontology's worker exited (code {self.proc.poll()}); its log is {self.log.name}")
        msg = json.loads(line)
        if not msg.get("ok"):
            raise AoWorkerError(f"Auto-Ontology: {msg.get('error')}")
        return msg["result"]

    def call(self, op: str, timeout: float | None = None, **req) -> dict:
        with self.lock:
            if self.broken:
                raise AoWorkerError(f"Auto-Ontology's worker was stopped after a timeout; its log is {self.log.name}")
            self.proc.stdin.write(json.dumps({"op": op, **req}) + "\n")
            self.proc.stdin.flush()
            return self._reply(timeout)

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                self.call("shutdown", timeout=60)
                self.proc.wait(timeout=60)
            except Exception:  # noqa: BLE001 - fall through to the hard stop
                self.proc.kill()
        # The embedded Postgres runs detached; stop it even when the worker died without its finally block.
        subprocess.run([self.install["python"], "-c", "import pg0; pg0.Pg0(name='mpw-ao').stop()"],
                       env={"HOME": str(self.home), "PATH": os.environ.get("PATH", "/usr/bin:/bin")},
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        self.log.close()


class _AoMemoryProvider(MemoryProvider):
    kind = "local"
    concurrency = 4
    graph = False

    def __init__(self, config: dict | None = None):
        if config is None:
            config = json.loads(os.environ.get("MPW_PROVIDER_CONFIG") or "{}")
        self.cfg = {"token_budget": 8000, "embed_model": DEFAULT_EMBED_MODEL, "vector_top_k": 100, "widen": 0,
                    "node_k": 8, "path_k": 10, "node_turns": 60, "ontology_block": "note", "note_share": 0.5,
                    "startup_timeout_s": 600, **({"builder_model": DEFAULT_BUILDER_MODEL, "relate": True} if self.graph else {}),
                    **(config or {})}
        if self.cfg["ontology_block"] not in ("note", "graph"):
            raise ValueError(f"ontology_block must be note or graph, not {self.cfg['ontology_block']!r}")
        self.worker: _Worker | None = None
        self.data_dir: Path | None = None
        self.receipts: dict[str, dict] = {}
        self.sources: dict[str, list[str]] = {}

    @staticmethod
    def _db(unit: str | None) -> str:
        return "mpw_" + re.sub(r"[^A-Za-z0-9_]", "_", unit or "all")

    def _state(self) -> Path:
        return self.data_dir / "units.json"

    def prepare(self, store_dir: Path, unit_ids: set[str] | None = None, reset: bool = True) -> None:
        env = ao_child_env(json.loads(os.environ.get("MPW_CHILD_ENV_AO") or "{}"), os.environ.get("MPW_PROXY_URL"),
                           builder_model=self.cfg.get("builder_model") if self.graph else None, embed_model=self.cfg["embed_model"])
        install = ao_install()
        self.data_dir = Path(self.cfg.get("data_dir") or Path(store_dir) / "auto-ontology")
        if reset and self.data_dir.exists():
            shutil.rmtree(self.data_dir)
        home = self.data_dir / "home"
        home.mkdir(parents=True, exist_ok=True)
        if self._state().exists():
            state = json.loads(self._state().read_text())
            self.receipts, self.sources = state.get("receipts", {}), state.get("sources", {})
        worker_env = {**env, "HOME": str(home), "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "MPW_AO_SRC": install["src"],
                      "PYTHONDONTWRITEBYTECODE": "1", "PYTHON_DOTENV_DISABLED": "1", "LANG": "C.UTF-8"}
        self.worker = _Worker(install, worker_env, home, self.data_dir / "worker.log", float(self.cfg["startup_timeout_s"]))
        atexit.register(self.cleanup)

    def cleanup(self) -> None:
        if self.worker is not None:
            worker, self.worker = self.worker, None
            worker.close()

    def reset_unit(self, unit: str | None) -> None:
        self.worker.call("reset", timeout=600, database=self._db(unit))
        self.receipts.pop(unit or "_all", None)
        self.sources.pop(unit or "_all", None)

    def ingest(self, documents: list[Document]) -> None:
        by_unit: dict[str, list[Document]] = {}
        for d in documents:
            by_unit.setdefault(d.user_id or "_all", []).append(d)
        for unit, docs in by_unit.items():
            sessions = [messages_of(d) for d in docs]
            opts = {k: self.cfg[k] for k in ("window_chars", "relate", "verify", "subject_agent") if self.cfg.get(k) is not None}
            res = self.worker.call("ingest", database=self._db(unit), conversation_id=unit, sessions=sessions,
                                   graph=self.graph, graph_options=opts)
            if self.graph and not (res.get("graph") or {}).get("nodes"):
                raise AoWorkerError(f"Auto-Ontology built no graph nodes for unit {unit}; the graph arm has nothing to search")
            self.sources[unit] = [docs[s].id if s is not None and s < len(docs) else docs[0].id for s in res.pop("turn_sessions")]
            self.receipts[unit] = {"documents": len(docs), "builder_model": self.cfg.get("builder_model"),
                                   "embed_model": self.cfg["embed_model"], "graph_options": opts, "worker": res}
            self._state().write_text(json.dumps({"receipts": self.receipts, "sources": self.sources}))

    def last_ingest_receipt(self, unit: str | None) -> dict:
        return self.receipts.get(unit or "_all", {})

    def _document(self, unit: str, turn: dict) -> Document:
        source = (self.sources.get(unit) or [None])[min(turn["turn_index"], len(self.sources.get(unit) or [None]) - 1)]
        return Document(id=f"{source}#t{turn['turn_index']}", content=turn_block(turn), user_id=unit,
                        source_ids=[source] if source else None)

    def _search(self, query: str, unit: str) -> tuple[str | None, list[dict], dict]:
        raise NotImplementedError

    def retrieve_with_meta(self, query: str, k: int = 10, user_id: str | None = None, query_timestamp: str | None = None):
        unit = user_id or "_all"
        if unit not in self.receipts:
            raise RuntimeError(f"{self.name}: unit {unit!r} was never ingested")
        t0 = time.perf_counter()
        block, ranked, meta = self._search(query, unit)
        budget = int(self.cfg["token_budget"])
        chosen, tokens = fill(block, ranked, budget)
        docs = ([Document(id=f"{unit}#note", content=block, user_id=unit)] if block else []) + [self._document(unit, t) for t in chosen]
        meta.update({"token_budget": budget, "delivered_tokens_cl100k": tokens, "turns_delivered": len(chosen),
                     "candidates": len(ranked), "budget_clamped": False,
                     "timing": {"service_ms": round((time.perf_counter() - t0) * 1000, 1)},
                     "knobs": {k: self.cfg[k] for k in ("vector_top_k", "widen", "node_k", "path_k", "node_turns",
                                                        "ontology_block", "note_share") if k in self.cfg}})
        if self.graph:
            node_route = set(meta.pop("_node_route"))
            meta["node_route_turns_delivered"] = sum(1 for t in chosen if t["turn_index"] in node_route)
            meta["vector_turns_delivered"] = sum(1 for t in chosen if t.get("distance") is not None)
        return docs, None, meta

    def retrieve(self, query: str, k: int = 10, user_id: str | None = None, query_timestamp: str | None = None):
        docs, raw, _meta = self.retrieve_with_meta(query, k, user_id, query_timestamp)
        return docs, raw


class AoVectorMemoryProvider(_AoMemoryProvider):
    name = "ao-vector"
    description = "Auto-Ontology's turn-vector search over each conversation's turns, filled to the delivered-context target."
    graph = False

    def _search(self, query: str, unit: str):
        res = self.worker.call("search_turns", timeout=600, database=self._db(unit), query=query,
                               top_k=int(self.cfg["vector_top_k"]), widen=int(self.cfg["widen"]))
        ranked = sorted(res["turns"], key=lambda t: (t["distance"] is None, t["distance"] or 0.0, t["turn_index"]))
        return None, ranked, {"route": "turn-vector"}


class AoGraphMemoryProvider(_AoMemoryProvider):
    name = "ao-graph"
    description = "Auto-Ontology's conversation graph: node, path and turn search with its prose note, filled to the delivered-context target."
    graph = True

    def _search(self, query: str, unit: str):
        res = self.worker.call("search_semantic", timeout=600, database=self._db(unit), query=query,
                               top_k=int(self.cfg["vector_top_k"]), widen=int(self.cfg["widen"]), node_k=int(self.cfg["node_k"]),
                               path_k=int(self.cfg["path_k"]), node_turns=int(self.cfg["node_turns"]))
        by_index = {t["turn_index"]: t for t in res["turns"]}
        node_route = [i for i in node_route_order(res["nodes"], int(self.cfg["node_turns"])) if i in by_index]
        vector = sorted((t for t in res["turns"] if t.get("distance") is not None), key=lambda t: (t["distance"], t["turn_index"]))
        ranked = [by_index[i] for i in node_route] + [t for t in vector if t["turn_index"] not in set(node_route)]
        room = int(int(self.cfg["token_budget"]) * float(self.cfg["note_share"]))
        texts = {"note": res.get("note") or "", "graph": res.get("graph") or ""} if res["nodes"] else {}
        order = ["note", "graph"] if self.cfg["ontology_block"] == "note" else ["graph"]
        block, kind = None, "none" if not texts else "dropped"
        for name in order:
            if texts.get(name) and count_tokens(render_rag_context([Document(id="n", content=note_block(texts[name]))])) <= room:
                block, kind = note_block(texts[name]), name
                break
        layers: dict[str, int] = {}
        for e in res["edges"]:
            layers[e.get("layer") or "?"] = layers.get(e.get("layer") or "?", 0) + 1
        return block, ranked, {"route": "graph+turn-vector", "ontology_block": kind,
                               "ontology_block_tokens": count_tokens(block) if block else 0,
                               "nodes_retrieved": len(res["nodes"]), "edges_retrieved": len(res["edges"]),
                               "edges_by_layer": layers, "nodes_via_paths": len(res.get("via_paths") or []),
                               "_node_route": node_route}
