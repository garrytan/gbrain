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

Six comparisons from [gbrain-evals](https://github.com/garrytan/gbrain-evals) (commit `898e0ebf`; methodology, intervals, and caveats in [docs/proof.md](docs/proof.md)):

| Benchmark | Baseline | With GBrain | Delta |
|---|---|---|---|
| **Personal-notes Q&A** (98 tasks) | 13.3% (no retrieval) | **86.7%** | +73.5 pts (paired) |
| **LongMemEval** (500 questions, dev set) | 89.0% plain Postgres hybrid; 94.2% full paste | **93.6%** | +4.6 pts vs hybrid; tied with paste (−0.6 pts, p = 0.72) at ~1/7 answer-reader cost ($0.023 vs $0.172) |
| **Role-scoped permissions** (100 runs) | Plain Postgres: 97/100 to context (4 to answers); grep: 100/100 to context (0 to answers) | **0/100** to context or answers | 0 restricted-doc leaks |
| **Planted false claims** (100 scenarios, 600 sessions) | 10.2% adopted (plain Postgres) | **2.8% adopted** | −7.3 pts (paired) with trust labels |
| **Very long chat logs — BEAM-10M** (199 questions) | **67.4%** (agent with grep) | 55.2% | **GBrain behind by 12.2 pts** |
| **Window-sized chats — LoCoMo** (200 questions) | **84.2%** (whole conversation pasted) | 80.0% | **GBrain behind by 4.2 pts** |

**Builds & caveats:** Measured across separate builds—row 1 on `v0.60.613.0` (one person's private brain), row 2 on `v0.60.95.0` (LongMemEval-S was a development set, not held-out), row 3 on `51f865d78`, row 4 on `v0.60.110.0`, row 5 on `v0.60.748.0`, and row 6 on `v0.60.138.0` (LoCoMo also informed tuning). Full dates, judges, and 95% intervals live in [docs/proof.md](docs/proof.md).

**When not to use GBrain:** Skip it if your notes fit inside one prompt window, or if you are a single user grepping huge chat logs with no need for shared access or permissions ([what you'd build without GBrain](docs/guides/what-youd-build.md)).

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
