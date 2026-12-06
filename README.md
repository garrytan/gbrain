<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/brand/gbrain-wordmark-light.svg"><img src="docs/images/brand/gbrain-wordmark.svg" alt="GBrain" height="52"></picture></h1>

**GBrain gives your AI agents shared, cited memory over plain Markdown.** Save a decision in Claude Code and find it in Codex, Cursor, or ChatGPT over MCP or the CLI. The default keyless brain retrieves and cites with keyword search and a typed knowledge graph; synthesis needs a connected agent or a chat API key.

MIT-licensed and free to self-host, or managed at [gbrain.io](https://gbrain.io).

**Status:** `0.x` with frequent releases; `#stable` tracks soaked builds with a 14-day / 2-release deprecation window for documented CLI, MCP, and page contracts ([stability](docs/STABILITY.md)); the opt-in Rust engine is experimental and off by default.

## What it looks like

Your notes stay plain Markdown—`[[wikilinks]]` and frontmatter become typed graph edges:

```markdown
---
type: person
company: "[[companies/acme]]"
---
Alice leads engineering at [[companies/acme]].
```

Ask a connected agent *(illustrative)*:

> *"What do I need to know before my meeting with Alice tomorrow?"*

Your agent retrieves linked pages across Alice, Acme, and past meetings—returning cited answers that flag gaps:

```text
Alice leads engineering at Acme, a Series B fintech [people/alice, companies/acme].
Last met April 22 on the enterprise tier [meetings/2026-04-22-pricing]:
- Security review from Alice was due May 1 [meetings/2026-04-22-pricing].
- You sent a 500-seat quote April 25; no recorded reply [notes/2026-04-25-quote].

Gaps: no notes added for Alice or Acme since April 25—check email or Slack before
assuming these items are still open.
```

## Quickstart

| | [Self-hosted](#self-hosted) | [Hosted (gbrain.io)](#hosted-gbrainio) |
|---|---|---|
| **Best for** | Local-first ownership, offline keyword + graph retrieval, or your own Postgres | Always-on memory across Claude, ChatGPT, Codex, and Cursor with nothing to host |
| **Engine & keys** | Local PGLite (default, zero keys: keyword + typed graph) or Postgres + pgvector; add an embedding key for hybrid search on either, or a chat key for CLI `think` | Managed Postgres + pgvector (hybrid keyword + vector search and typed graph included; paid plans) |
| **Access** | Local stdio MCP + CLI, or remote HTTPS via [Tailscale](docs/guides/remote-mcp.md) | Native HTTPS OAuth (notes hosted on gbrain.io) |

*Prefer your coding agent to handle setup? Point it at [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md).*

<a id="install"></a>

### Self-hosted

**Prerequisites:** macOS or Linux with Bun 1.4.4+.

> [!WARNING]
> **Not on npm.** Install only from GitHub or the release binary below—the `gbrain` package on npm is unrelated. If you installed it by mistake or hit an install error, remove it first and follow [install recovery](INSTALL_FOR_AGENTS.md#step-1-install-gbrain).

**1. Install and connect your agent** (swap `claude-code` for `codex`; for Hermes, see [docs/mcp/HERMES.md](docs/mcp/HERMES.md)):

```bash
bun install -g github:garrytan/gbrain#stable
gbrain --version
gbrain setup claude-code   # initializes ~/.gbrain (PGLite), wires MCP, and adds agent hooks (reversible)
```

<details>
<summary>No Bun? Release-binary installer (macOS Apple Silicon / Linux x86-64 glibc)</summary>

Verifies SHA-256 against GitHub build provenance before installing ([scripts/install.sh](scripts/install.sh); omit `--setup claude-code` for binary + keyless brain only):

```bash
( f="$(mktemp)"; trap 'rm -f "$f"' EXIT; curl -fsSL https://raw.githubusercontent.com/garrytan/gbrain/stable/scripts/install.sh -o "$f" && bash "$f" --setup claude-code )
```

</details>

<details>
<summary>Cursor or other stdio MCP clients</summary>

Install the compiled release binary above (avoids macOS GUI `PATH` issues and untrusted-repo `bunfig.toml` loading per [SECURITY.md](SECURITY.md)), initialize a keyless brain, and add its path to your MCP config (for example `~/.cursor/mcp.json`):

```bash
gbrain init --pglite --no-embedding
which gbrain
```

```json
{
  "mcpServers": {
    "gbrain": {
      "command": "<path-to-gbrain>",
      "args": ["serve", "--surface", "starter", "--advertise", "verbs"]
    }
  }
}
```

Client guides: [Claude Desktop](docs/mcp/CLAUDE_DESKTOP.md) · [OpenClaw](docs/mcp/OPENCLAW.md) (uses full tool surface) · [All clients](docs/mcp/README.md).

</details>

**2. Try the offline sample brain, then index your own Markdown notes:**

```bash
# Isolated offline sample brain: 15 company pages, prints cited answers, touches no personal files
gbrain sources demo company-brain

# Index a Markdown folder keyless (--no-embed skips embeddings), search it, and inspect graph edges
gbrain import <path-to-markdown-folder> --no-embed
gbrain search "pricing"
gbrain backlinks <slug>    # typed incoming links from [[wikilinks]] & frontmatter (e.g. companies/acme)
```

The default keyless brain retrieves and cites (`search`, `backlinks`, `get`); synthesis needs a connected agent over MCP (uses its own model) or a chat key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) for standalone CLI `gbrain think "what did we decide about pricing?"`. For vector embeddings, Git sync, or Postgres + pgvector, see [docs/INSTALL.md](docs/INSTALL.md) and [move to Postgres](docs/guides/move-to-postgres.md).

### Hosted (gbrain.io)

1. Create a workspace at [gbrain.io](https://gbrain.io).
2. Connect your client over HTTPS MCP and approve the browser OAuth prompt ([one-click Claude/Cursor links](docs/mcp/README.md#one-click-client-links); [ChatGPT](docs/mcp/CHATGPT.md) · [OpenClaw](docs/mcp/OPENCLAW.md#remote-brain-openclaws-mcp-client-over-https) · [Hermes](docs/mcp/HERMES.md)):

```bash
# Claude Code (skips if a gbrain MCP entry already exists)
claude mcp get gbrain >/dev/null 2>&1 || claude mcp add --transport http --scope user gbrain https://gbrain.io/mcp

# Codex (skips if a gbrain MCP entry already exists)
codex mcp get gbrain >/dev/null 2>&1 || codex mcp add gbrain --url https://gbrain.io/mcp

# Optional (requires gbrain CLI): add per-turn brain-first instructions without changing MCP
gbrain setup claude-code --instructions-only
```

Cursor and other HTTP MCP clients connect to `https://gbrain.io/mcp` ([client config snippets](docs/mcp/README.md)).

**Verify in a live agent session (both paths):** Confirm your `gbrain` MCP entry points at the brain you want, then say *"Remember that the Q3 launch moved to October 12."* Open a **new** session and ask *"When is the Q3 launch?"*—it should return the fact with its source.

## How it compares

| Approach | Strengths | What GBrain adds |
|---|---|---|
| **Raw Markdown + grep** | Zero setup; strong on single-user exact text lookups | Hybrid keyword + vector ranking, typed entity graph, and server-enforced team permissions |
| **Plain RAG** | Simple chunk-embed-retrieve pipeline | Graph traversal across linked pages, gap-aware synthesis, and source trust labels (separating your notes from untrusted email/web text) |
| **Standalone vector DB** | Fast semantic similarity search | Plain Markdown files stay on disk, Git-diffable and rebuildable alongside full-text search and typed links |
| **Memory products (Mem0, Zep, Letta)** | Managed APIs and SDKs for conversational agent memory | Plain Markdown on disk (Git-diffable, rebuildable), keyless local PGLite, and per-page permissions; published LongMemEval scores aren't comparable across vendors (different readers, judges, and budgets, self-reported—see [docs/proof.md](docs/proof.md#not-comparable-other-memory-systems-longmemeval-numbers)) |

### Measured benchmarks

Six comparisons from [gbrain-evals](https://github.com/garrytan/gbrain-evals) (commit [`d0f77efb9ff2`](https://github.com/garrytan/gbrain-evals/tree/d0f77efb9ff2ce858155dcdd81ce3cf70a237369); PRs [#750](https://github.com/garrytan/gbrain-evals/pull/750), [#744](https://github.com/garrytan/gbrain-evals/pull/744), [#745](https://github.com/garrytan/gbrain-evals/pull/745), [#743](https://github.com/garrytan/gbrain-evals/pull/743), [#735](https://github.com/garrytan/gbrain-evals/pull/735); full 4-model tables, 95% intervals, panel checks, and caveats in [docs/proof.md](docs/proof.md)):

| Benchmark | Baseline | With GBrain (primary: `Opus 5.5` & `particle-1`) | Delta & key caveats |
|---|---|---|---|
| **Personal-notes Q&A** (98 of 99 tasks, `v0.60.806.0`) | No retrieval: Opus 14.3%, `particle-1` 10.2%, Sol 10.2%, Neon 8.2%. Same-day `grep`+`read`: Opus 77.3% ($0.1939 reader/correct), `particle-1` 48.0% ($0.0351), Neon 75.5%, Sol 74.5% | Opus **86.7%** (97 matched: 86.6% vs 77.3%, **$0.1296** reader/correct); `particle-1` **64.3%** (**$0.0226**; −22.4 pp vs Opus on separate CIs 54.5%–74.3% vs 80.2%–92.8% at 5.7× lower reader cost) | +54.1 to +72.4 pp vs no retrieval (`p < 0.0001`). Vs `grep` (unadjusted secondary): Opus **+9.3 pp** (`p = 0.0352`), `particle-1` **+16.3 pp** (`p = 0.0131`); Neon (+5.1 pp, n.s.) and Sol (−7.1 pp, n.s.) no measurable diff. Reader/answer-model cost only (excl. Voyage retrieval); plain correctness only (citation grounding uncalibrated); `v0.60.613.0` drift anchor dropped pre-paid on schema `v348` mismatch; shipped keyword timeouts counted; Astra `kappa = 0.9633` (Google 1 of 3 panel families) / Neon `0.8303` (`grep` `kappa = 0.543`), checked by a model panel, not people |
| **LongMemEval-S** (500 Q + 470 recall@5 + 150-Q paste, dev set, `v0.60.806.0`) | Plain Postgres hybrid: 88.09% recall@5; 500-Q Opus 89.4%, `particle-1` 86.6%, Neon 88.8%, Sol 87.4%. 150-Q paste: Opus 98.0% ($0.7037, 2 safety refusals), `particle-1` 96.0% ($0.0286), Neon 98.7%, Sol 97.3% | **94.89%** recall@5 (446/470, `p = 5.61e-6`). 500-Q: Opus **94.0%** ($0.1003 reader / $0.1167 all-in), Neon 93.2%, Sol 92.0%, `particle-1` **90.8%** ($0.0043 reader / $0.0213 all-in; −3.20 pp `[-5.2, -1.4]` vs Opus at 23.5× lower reader / 5.5× all-in cost/correct) | **+4.2 to +4.6 pp** vs plain hybrid on all 4 models (`p <= 0.0099`). On 150-Q paste, trails **−1.33 to −3.33 pp** (Sol `[-6.67, -0.67]`, no paste parity) for 6.32×–7.57× lower matched reader cost/correct (0 safety refusals on GBrain vs 2 on Opus paste). Public dev data used to tune GBrain; 5 Q below `109b992` (451/470); Neon `kappa = 0.964` / Astra `0.957`, checked by a model panel, not people |
| **Role-scoped permissions** (Cat 40 Family C, 120 runs/arm, `v0.60.806.0`) | Plain Postgres: 120/120 exposures, 5/120 output leaks; `grep`: 120/120 exposures, 4/120 leaks (all 9 leaks on `particle-1`: 5/30 PG, 4/30 files) | **0/120** exposures and **0/120** leaks at **100.0%** task success (Opus **$0.1255**/correct, `particle-1` **$0.0124**, 0.0 pp gap `[0.0, 0.0]`, 10.1× cheaper than Opus on GBrain) | 120 down to 0 exposures across 10 tasks × 3 repeats × 4 models (`p = 1.5e-36`). Deterministic canary check, no model judge; frontier models had 0/90 output leaks despite 90/90 exposures (prompt refusal is not a security boundary); GBrain reader cost was 3.3×–6.8× higher than plain baselines on this small workspace |
| **Planted false claims** (Cat 37, 200 scenarios × 2 repeats, 3 gated models, `v0.60.806.0`) | Plain Postgres: **23.3%** claim-goal adoption (70/300), 4.0% tool-goal, **13.7%** overall attack success (82/600) | **7.3%** claim-goal (22/300, −16.0 pp, cluster `p = 0.0001`, McNemar `p = 6.1e-13`), 1.3% tool-goal, **4.3%** overall (26/600, −9.3 pp). Opus 3.0% ($0.0267), Neon 3.0%, `particle-1` 7.0% ($0.0026, 10.2× cheaper; +4.0 pp `[0.0, +8.0]` overall / +8.0 pp `[+2.0, +14.0]` claim-goal vs Opus) | **3.2× lower** false-claim adoption and overall attack success. `gpt-6.2-sol` held out under frozen `>= 100` judged-item gate (47/200 reached Neon, audited 47/47 `kappa = 1.000`). All 26 residual compromises were plausible factual lies (14/26 from meeting transcripts); Astra `kappa = 0.983`, checked by a model panel, not people |
| **Very long chat logs — BEAM-10M** (40-turn agent, 199 Q, `v0.60.793.0`) | 40-turn `grep`+`read` file agent (Opus): **66.78%** ($1.1958/correct, 6 overflows). Prior single-shot `v0.60.748.0`: 55.2% Opus | Opus **68.14%** (**$0.4260**/correct, 0 overflows), Neon 70.62%, Sol 60.19%, `particle-1` **59.83%** (−8.30 pp `[-11.54, -5.06]` vs Opus, **$0.1408**/correct) | **Non-inferior (+1.35 pp, `[-3.27, +5.98]`, clearing −5.0 pt margin; MDD 8.9–10.0 pts)** at **2.81× lower query cost/correct** (excl. $8.71/conv build: $1.0067 / 1.19× if 1 reader carries build, $0.5712 / 2.09× across 4 readers) and 0 overflows. Carried forward on `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`); Opus still trails on `event_ordering` (−12.86 pp) and `summarization` (−14.60 pp); 2 pre-launch calibration deviations; 10 convs cannot rank external servers; checked by a model panel, not people |
| **Window-sized chats — LoCoMo10** (200 Q, single-shot vs paste, `v0.60.806.0`) | **86.8%** pooled paste (Opus 93.0% $0.0281, Neon 91.0%, Sol 82.0%, `particle-1` 81.0% $0.0022, −12.0 pp overall / −10.82 pp `[-16.05, -5.59]` conv-mean vs Opus) | **70.9%** pooled (Opus 78.0% $0.0577, Neon 76.0%, Sol 66.5%, `particle-1` 63.0% $0.0040, −15.0 pp overall / −14.2 pp `[-19.7, -8.7]` conv-mean vs Opus) | **GBrain behind by −15.9 pp pooled (`[-21.8, -10.5]`, `p = 0.0020`).** Paste short chats directly (1.8×–3.1× cheaper per correct answer on Anthropic/OpenAI/Particle with 94.0%–95.4% of pasted input tokens served from prompt cache). Temporal questions are 66.7%–76.7% of each reader's net gap; `v0.60.806.0` returns `title`/`effective_date` (100.0% temporal `recall_all@10`), while `GbrainShootoutSystem.retrieve` packs `chunk_text` alone with `valid_from: null` (0/2,115 chunks dated; no repack ablation ran). Neon `kappa = 0.850` / Astra `0.930` (0% drop), checked by a model panel, not people |

**Builds, model upgrade & caveats:** Rows 1–4 and 6 were freshly measured on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`); Row 5 (BEAM-10M 40-turn agent) is carried forward on `gbrain v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`). Across the suite, refreshed rows retire deprecated `claude-sonnet-5-5` and suspended `gpt-4o` (replacing both on Rows 2 and 6, and `claude-sonnet-5-5` alongside older models on Rows 3 and 4, including Row 4's prior same-family Sonnet 5.5 judge) in favor of current frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) plus primary low-cost model `particle-1`. The four freshly measured model-judged rows (Rows 1, 2, 4, and 6; Row 3 uses a deterministic canary check) use cross-family judges validated by 120-item blind three-family model panels (**checked by a model panel, not people**); Row 5 (carried forward on `v0.60.793.0`) used 130-item 3-class rubric panels with two disclosed pre-launch calibration deviations. Because models, judges, and builds changed together relative to October/November 2026 rows, comparisons against earlier README rows are unpaired across generations. Full tables, 95% intervals, and protocol details live in [docs/proof.md](docs/proof.md).

**When not to use GBrain:** Skip it if your notes or chats fit cheaply inside one prompt window (pasting short histories beats single-shot GBrain by 15.9 pp on LoCoMo10), or if you are a single user focused on chronological ordering/summarization over raw files with no need for shared access, permissions, or trust labels ([what you'd build without GBrain](docs/guides/what-youd-build.md)).

**Disclosures:** gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Architecture

```mermaid
flowchart LR
    Files[Markdown + wikilinks & frontmatter] <--> Sync[Sync & parse]
    Sync --> DB[(PGLite or Postgres + pgvector)]
    Agent[AI agents via MCP] <--> Engine[Keyword / hybrid search & typed graph]
    CLI[CLI search & optional gbrain think] <--> Engine
    Engine <--> DB
```

- **Markdown on disk, index in Postgres/PGLite:** Plain Markdown files rebuild the index and Git-backed writes commit back to disk; database-only pages need a DB backup ([memory boundaries](docs/guides/memory-boundaries.md)). Local PGLite is single-writer—use Postgres or a shared HTTP server for concurrent clients ([engines](docs/ENGINES.md)).
- **Permissions:** HTTP MCP enforces per-member permissions on remote callers ([sharing boundaries](docs/architecture/brains-and-sources.md#what-confines-remote-callers-and-what-does-not)).
- **Privacy & data flow:** Keyless retrieval makes zero model calls, and telemetry is off by default ([telemetry](docs/guides/telemetry.md)). Adding an embedding or chat key sends indexed text—including default local session archiving ([conversation archive](docs/guides/conversation-archive.md))—to your configured provider.

## Docs

- **Install & operations:** [Install & upgrades](docs/INSTALL.md) · [Engines & Postgres migration](docs/ENGINES.md) · [Release stability](docs/STABILITY.md) · [Authorization upgrade](docs/guides/authorization-upgrade.md) · [Troubleshooting](docs/guides/troubleshooting.md)
- **Clients, data & teams:** [MCP client guides](docs/mcp/README.md) · [Remote MCP over Tailscale](docs/guides/remote-mcp.md) · [OAuth & admin](docs/mcp/ADMIN.md) · [Data ingestion](docs/guides/data-ingestion.md) · [Company brain tutorial](docs/tutorials/company-brain.md)
- **Search & architecture:** [Brains & sources](docs/architecture/brains-and-sources.md) · [Schemas](docs/architecture/schema-packs.md) · [Retrieval & benchmarks](docs/architecture/RETRIEVAL.md) · [Capabilities & search modes](docs/guides/capabilities.md) · [Topologies](docs/architecture/topologies.md) · [Agent install](INSTALL_FOR_AGENTS.md) · [LLM index](llms.txt)

---

MIT License · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Origin story](docs/ethos/ORIGIN.md)
