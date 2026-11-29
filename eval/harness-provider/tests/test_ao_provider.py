"""Auto-Ontology's ao-graph and ao-vector providers (mpw/ao_provider.py), keyless.

The unit tests need nothing beyond the harness venv: the endpoint checks that keep Auto-Ontology off every
provider except the metering proxy, the install check, BEAM transcript parsing and the delivered-context fill.

The integration test runs Auto-Ontology's own code at its pin (the install from auto-ontology.lock.json, its
embedded Postgres) against a loopback fake of its chat and embeddings endpoints (ao_fake_upstream.py), standing
in for the metering proxy: no network and no key. It is skipped when Auto-Ontology is not installed, unless
MPW_REQUIRE_HARNESS=1 (as CI sets), in which case it installs it first with bun run harness:ao install.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from mpw import ao_provider
from mpw.ao_provider import (AoGraphMemoryProvider, AoProviderError, AoVectorMemoryProvider, ao_child_env, ao_install, fill,
                             messages_of, node_route_order)
from mpw.context import count_tokens, gate, render_rag_context
from memory_bench.models import Document

from ao_fake_upstream import FakeUpstream

REPO = Path(__file__).resolve().parents[3]
PROXY = "http://127.0.0.1:47011"
MODELS = {"builder_model": "claude-opus-5-5", "embed_model": "voyage-4-large"}


def proxy_env(base: str = PROXY, **overrides) -> dict:
    env = {"REASONING_ENDPOINT": f"{base}/ao/v1", "REASONING_API_KEY": "mpwp-ao-abc", "REASONING_MODEL": "azure/anthropic/claude-opus-5-5",
           "EMBED_ENDPOINT": f"{base}/ao/v1", "EMBED_API_KEY": "mpwp-ao-abc", "EMBED_MODEL": "voyage-4-large"}
    env.update(overrides)
    return {k: v for k, v in env.items() if v is not None}


def refusal(fn) -> AoProviderError:
    with pytest.raises(AoProviderError) as err:
        fn()
    assert "Fix:" in str(err.value) and err.value.fix
    return err.value


def test_model_constants_match_models_ts():
    text = (REPO / "eval/runner/ontology-sql/models.ts").read_text()
    assert re.search(r"ONTOLOGY_BUILDER_MODEL = '([^']+)'", text).group(1) == ao_provider.DEFAULT_BUILDER_MODEL
    assert re.search(r"AO_EMBED_MODEL = '([^']+)'", text).group(1) == ao_provider.DEFAULT_EMBED_MODEL


def test_child_env_passes_only_role_variables_and_points_unused_roles_at_a_dead_port():
    env = ao_child_env({**proxy_env(), "OPENAI_API_KEY": "mpwp-x", "DEFAULT_MODELS_ENDPOINT": "https://example.com"}, PROXY, **MODELS)
    assert set(env) == {f"{r}_{f}" for r in (*ao_provider.AO_ROLES, "DEFAULT_MODELS") for f in ao_provider.FIELDS}
    assert env["DEFAULT_MODELS_ENDPOINT"] == ao_provider.DEAD_ENDPOINT
    assert env["REASONING_ENDPOINT"] == f"{PROXY}/ao/v1"
    for role in ("NON_REASONING", "RERANK"):
        assert env[f"{role}_ENDPOINT"] == ao_provider.DEAD_ENDPOINT
        assert env[f"{role}_API_KEY"].startswith("mpwp-")


def test_child_env_refuses_without_the_proxy_url():
    assert refusal(lambda: ao_child_env(proxy_env(), None, **MODELS)).code == "AO_PROXY_UNSET"
    assert refusal(lambda: ao_child_env(proxy_env(), "https://api.openai.com", **MODELS)).code == "AO_PROXY_NOT_LOOPBACK"


@pytest.mark.parametrize("missing", ["REASONING_ENDPOINT", "REASONING_API_KEY", "REASONING_MODEL", "EMBED_ENDPOINT", "EMBED_API_KEY", "EMBED_MODEL"])
def test_child_env_refuses_an_unset_role_variable(missing):
    assert refusal(lambda: ao_child_env(proxy_env(**{missing: None}), PROXY, **MODELS)).code == "AO_ENDPOINT_UNSET"
    assert refusal(lambda: ao_child_env(proxy_env(**{missing: ""}), PROXY, **MODELS)).code == "AO_ENDPOINT_UNSET"


@pytest.mark.parametrize("endpoint", ["https://inference-api.nvidia.com/v1", "https://api.voyageai.com/v1", "http://127.0.0.1:47012/ao/v1",
                                      "http://10.0.0.5:47011/ao/v1", "https://127.0.0.1:47011/ao/v1"])
def test_child_env_refuses_an_endpoint_that_is_not_the_proxy(endpoint):
    assert refusal(lambda: ao_child_env(proxy_env(EMBED_ENDPOINT=endpoint), PROXY, **MODELS)).code == "AO_ENDPOINT_NOT_PROXY"


def test_child_env_checks_an_unused_role_that_is_set():
    env = proxy_env(RERANK_ENDPOINT="https://api.voyageai.com/v1/rerank", RERANK_API_KEY="mpwp-ao-abc", RERANK_MODEL="rerank-2.5")
    assert refusal(lambda: ao_child_env(env, PROXY, **MODELS)).code == "AO_ENDPOINT_NOT_PROXY"
    partial = proxy_env(RERANK_ENDPOINT=f"{PROXY}/ao/v1/rerank")
    assert refusal(lambda: ao_child_env(partial, PROXY, **MODELS)).code == "AO_ENDPOINT_UNSET"


def test_child_env_refuses_a_key_that_is_not_a_proxy_token():
    assert refusal(lambda: ao_child_env(proxy_env(REASONING_API_KEY="sk-ant-not-a-real-key"), PROXY, **MODELS)).code == "AO_KEY_NOT_PROXY_TOKEN"


def test_child_env_refuses_other_models():
    assert refusal(lambda: ao_child_env(proxy_env(REASONING_MODEL="azure/anthropic/claude-sonnet-5-5"), PROXY, **MODELS)).code == "AO_MODEL_MISMATCH"
    assert refusal(lambda: ao_child_env(proxy_env(EMBED_MODEL="voyage-4"), PROXY, **MODELS)).code == "AO_MODEL_MISMATCH"
    assert ao_child_env(proxy_env(REASONING_MODEL="x"), PROXY, builder_model=None, embed_model="voyage-4-large")


@pytest.mark.parametrize("cls", [AoGraphMemoryProvider, AoVectorMemoryProvider])
def test_prepare_refuses_before_starting_anything(cls, monkeypatch, tmp_path):
    def no_process(*_a, **_k):
        raise AssertionError("a process was started")

    monkeypatch.setattr(subprocess, "Popen", no_process)
    monkeypatch.setenv("MPW_PROXY_URL", PROXY)
    monkeypatch.delenv("MPW_CHILD_ENV_AO", raising=False)
    assert refusal(lambda: cls({}).prepare(tmp_path)).code == "AO_ENDPOINT_UNSET"
    monkeypatch.setenv("MPW_CHILD_ENV_AO", json.dumps(proxy_env(REASONING_ENDPOINT="https://inference-api.nvidia.com/v1")))
    assert refusal(lambda: cls({}).prepare(tmp_path)).code == "AO_ENDPOINT_NOT_PROXY"
    assert not (tmp_path / "auto-ontology").exists()


def test_install_check_refuses_a_missing_install(tmp_path):
    err = refusal(lambda: ao_install(tmp_path))
    assert err.code == "AO_NOT_INSTALLED" and "harness:ao install" in err.fix


def test_beam_transcript_parsing():
    content = ("[March-15-2024 | Turn 0] User: I'm building a tracker.\n\nIt uses Redis.\n\n"
               "[Turn 1] Assistant: Redis is fine.\n\n[March-16-2024 | Turn 2] User: Cap is 4800.\n\n[Turn 3] Assistant: Noted.")
    msgs = messages_of(Document(id="d-1", content=content, timestamp="2024-03-15T00:00:00Z"))
    assert [m["role"] for m in msgs] == ["user", "assistant", "user", "assistant"]
    assert msgs[0] == {"role": "user", "content": "I'm building a tracker.\n\nIt uses Redis.", "time_anchor": "March-15-2024"}
    assert "time_anchor" not in msgs[1] and msgs[2]["time_anchor"] == "March-16-2024"
    bare = messages_of(Document(id="d-2", content="[Turn 0] User: hi\n\n[Turn 1] Assistant: hello", timestamp="2024-05-01T10:00:00Z"))
    assert bare[0]["time_anchor"] == "2024-05-01"


def test_fill_stays_under_budget_and_returns_transcript_order():
    turns = [{"turn_index": i, "session_index": 0, "time_anchor": None, "question": f"question {i} " * 40,
              "answer": f"answer {i} " * 60, "distance": 0.1 * i} for i in range(30)]
    ranked = list(reversed(turns))
    chosen, used = fill("<conversation_note>\nnote\n</conversation_note>", ranked, 2000)
    assert used <= 2000 and used > 1700
    assert [t["turn_index"] for t in chosen] == sorted(t["turn_index"] for t in chosen)
    assert chosen[-1]["turn_index"] == 29


def test_node_route_is_breadth_first():
    nodes = [{"turn_indexes": [5, 9, 12]}, {"turn_indexes": [2, 5]}, {"turn_indexes": [7]}]
    assert node_route_order(nodes, 10) == [5, 2, 7, 9, 12]
    assert node_route_order(nodes, 2) == [5, 2]


# ─── integration: Auto-Ontology at its pin, keyless ───────────────────────────────────────────────────────

def _installed() -> bool:
    try:
        ao_install(REPO)
        return True
    except AoProviderError:
        return False


@pytest.fixture(scope="module")
def ao_ready():
    if not _installed():
        if os.environ.get("MPW_REQUIRE_HARNESS") != "1":
            pytest.skip("Auto-Ontology is not installed (bun run harness:ao install); set MPW_REQUIRE_HARNESS=1 to install and run it")
        subprocess.run(["bun", str(REPO / "eval/runner/harness-ao.ts"), "install"], cwd=REPO, check=True, timeout=1500)
    return ao_install(REPO)


@pytest.fixture
def fake(monkeypatch):
    up = FakeUpstream().start()
    monkeypatch.setenv("MPW_PROXY_URL", up.url)
    monkeypatch.setenv("MPW_CHILD_ENV_AO", json.dumps(proxy_env(up.url)))
    monkeypatch.setenv("MPW_REPO_ROOT", str(REPO))
    yield up
    up.close()


TWO_TURNS = Document(id="d-small", user_id="u-small", timestamp="2024-03-15T00:00:00Z", content=(
    "[March-15-2024 | Turn 0] User: I'm building the Falcon parcel tracker with Redis as the cache.\n\n"
    "[Turn 1] Assistant: Great, Redis suits a parcel tracker.\n\n"
    "[Turn 2] User: The daily label cap is 4800 parcels.\n\n"
    "[Turn 3] Assistant: Noted: the daily label cap is 4800 parcels."))

WORDS = ("route depot courier label scanner pallet manifest invoice carrier warehouse dispatch freight customs "
         "barcode sorter conveyor ledger audit forecast quota shift roster vendor contract").split()


def long_conversation() -> list[Document]:
    docs = []
    for s in range(4):
        lines = []
        for t in range(15):
            n = s * 15 + t
            q = " ".join(WORDS[(n * 7 + i) % len(WORDS)] for i in range(90))
            a = " ".join(WORDS[(n * 11 + i) % len(WORDS)] for i in range(150))
            lines.append(f"[Turn {2 * n}] User: Session {s} question {n}: {q}")
            lines.append(f"[Turn {2 * n + 1}] Assistant: {a}")
        docs.append(Document(id=f"d-big-{s}", user_id="u-big", timestamp=f"2024-04-0{s + 1}T00:00:00Z", content="\n\n".join(lines)))
    return docs


QUERIES = [f"what did I say about the {w} and the {WORDS[(i * 5) % len(WORDS)]}?" for i, w in enumerate(WORDS[:12])]


@pytest.mark.parametrize("cls", [AoVectorMemoryProvider, AoGraphMemoryProvider])
def test_provider_ingests_retrieves_and_meets_the_delivered_context_target(cls, ao_ready, fake, tmp_path):
    prov = cls({"token_budget": 8000})
    prov.prepare(tmp_path, unit_ids={"u-small", "u-big"}, reset=True)
    try:
        prov.ingest([TWO_TURNS])
        receipt = prov.last_ingest_receipt("u-small")
        assert receipt["worker"]["turns"] == 2 and receipt["worker"]["turn_vectors"] == 2

        docs, raw, meta = prov.retrieve_with_meta("Which cache does the tracker use?", 10, "u-small")
        assert raw is None
        turns = [d for d in docs if "<turn " in d.content]
        assert len(turns) == 2 and "Redis as the cache" in turns[0].content and "4800 parcels" in turns[1].content
        assert turns[0].source_ids == ["d-small"]
        assert meta["delivered_tokens_cl100k"] == count_tokens(render_rag_context(docs))

        if cls is AoGraphMemoryProvider:
            graph = receipt["worker"]["graph"]
            assert graph["nodes"] == 3 and graph["knowledge_edges"] == 1 and graph["paths"] == 1
            assert meta["nodes_retrieved"] >= 1 and meta["edges_retrieved"] >= 1 and meta["ontology_block"] == "note"
            assert docs[0].content.startswith("<conversation_note>") and "built_with" in docs[0].content
            assert any(r.get("tool") == "GraphExtractionResult" for r in fake.requests)
        else:
            assert receipt["worker"]["graph"] is None
            assert not any(r.get("tool") for r in fake.requests)

        prov.ingest(long_conversation())
        delivered = []
        for q in QUERIES:
            docs, _raw, meta = prov.retrieve_with_meta(q, 10, "u-big")
            delivered.append(count_tokens(render_rag_context(docs)))
            assert meta["delivered_tokens_cl100k"] == delivered[-1]
        result = gate(8000, delivered)
        assert result.ok, result.as_dict()
    finally:
        prov.cleanup()
    assert fake.requests and all(r["auth"] and r["path"].startswith("/ao/v1/") for r in fake.requests)
    assert {r["model"] for r in fake.requests if r["path"].endswith("/embeddings")} == {"voyage-4-large"}


LAUNCHER_ENV = r"""
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from './eval/runner/budget-ledger.ts';
import { AO_PROVIDERS, aoCellEnv } from './eval/runner/harness-cell.ts';
import { startMeteringProxy } from './eval/runner/harness-metering-proxy.ts';
import { startStubUpstream } from './eval/runner/stub-upstream.ts';
const dir = mkdtempSync(join(tmpdir(), 'ao-launcher-env-'));
const ledgerPath = join(dir, 'ledger.sqlite');
initLedger({ ledgerPath, programCapUsd: 1, reason: 'keyless AO launcher env test' });
const run = BudgetRun.open({ runner: 'ao-launcher-env-test', budgetUsd: 1, ledgerPath });
const stub = await startStubUpstream();
const proxy = await startMeteringProxy({ run, cellId: 'ao-launcher-env', requestLogPath: join(dir, 'requests.jsonl'), bodiesDir: join(dir, 'bodies'),
  labels: ['harness', 'ao'], realKeys: {}, upstreams: stub.upstreams, aoProfile: {} });
const cellsDir = 'eval/harness-provider/cells/ontology-sql';
const cells = {};
for (const f of readdirSync(cellsDir).filter(f => f.endsWith('.json'))) {
  const spec = JSON.parse(readFileSync(join(cellsDir, f), 'utf8'));
  if (AO_PROVIDERS.includes(spec.provider)) cells[f] = { config: spec.provider_config, env: aoCellEnv(spec, proxy) };
}
const out = { url: proxy.url, cells, upstream_requests: stub.hits.total };
await proxy.close(); stub.close(); run.close(); closeLedgers(); rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify(out));
"""


def test_the_launchers_ao_env_passes_the_provider_checks():
    """harness-cell.ts aoCellEnv on a keyless proxy with the AO route profile (it asserts ao-env.ts aoPreflight
    itself) gives every AO cell an environment ao_child_env accepts, and nothing reaches an upstream."""
    bun = os.environ.get("MPW_BUN") or shutil.which("bun")
    assert bun, "bun is needed to run the launcher half of this test"
    keyless = {k: v for k, v in os.environ.items() if not k.endswith("_API_KEY")}
    done = subprocess.run([bun, "-e", LAUNCHER_ENV], cwd=REPO, env=keyless, capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stderr[-2000:]
    out = json.loads(done.stdout.strip().splitlines()[-1])
    assert out["upstream_requests"] == 0
    assert len(out["cells"]) == 6
    for name, cell in out["cells"].items():
        cfg = cell["config"]
        env = ao_child_env(cell["env"], out["url"], builder_model=cfg.get("builder_model"), embed_model=cfg["embed_model"])
        for role in ao_provider.AO_ROLES:
            assert env[f"{role}_ENDPOINT"].startswith(out["url"] + "/ao/v1"), (name, role)
        assert env["DEFAULT_MODELS_ENDPOINT"] == ao_provider.DEAD_ENDPOINT


def test_a_timed_out_worker_is_stopped_so_a_late_reply_cannot_answer_the_next_request(tmp_path):
    import queue
    import threading
    worker = ao_provider._Worker.__new__(ao_provider._Worker)
    worker.lock, worker.broken, worker.lines = threading.Lock(), False, queue.Queue()
    worker.proc = subprocess.Popen(["sleep", "30"], stdin=subprocess.PIPE, text=True)
    worker.log = open(tmp_path / "worker.log", "a")
    try:
        with pytest.raises(ao_provider.AoWorkerError, match="was stopped"):
            worker.call("search_turns", timeout=0.05, question="first")
        worker.lines.put(json.dumps({"ok": True, "result": {"late": "first"}}) + "\n")
        with pytest.raises(ao_provider.AoWorkerError, match="stopped after a timeout"):
            worker.call("search_turns", timeout=1, question="second")
        assert worker.proc.wait(timeout=5) is not None
    finally:
        worker.log.close()
