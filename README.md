<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/brand/gbrain-wordmark-light.svg"><img src="docs/images/brand/gbrain-wordmark.svg" alt="GBrain" height="52"></picture></h1>

**GBrain gives your AI agents shared, cited memory over plain Markdown.** Save a decision in Claude Code and find it in Codex, Cursor, or ChatGPT: GBrain indexes Markdown into local PGLite or Postgres with keyword + vector search and a typed knowledge graph—returning cited answers that flag gaps instead of isolated search chunks, over MCP and a CLI.

MIT-licensed and free to self-host (starts keyless with local keyword + graph search; add an embedding key for vectors), or managed at [gbrain.io](https://gbrain.io).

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

GBrain follows links across Alice, Acme, and past meetings—and flags where the record stops:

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
| **Best for** | Local-first ownership, offline keyword + graph search, or your own Postgres + pgvector | Always-on memory across Claude, ChatGPT, Codex, and Cursor with nothing to host |
| **Storage & keys** | Local PGLite (zero API keys; add an embedding key for vector search) or Postgres + pgvector | Managed Postgres + pgvector (hybrid search included; paid plans) |
| **Access** | Local stdio MCP, or remote HTTPS via [Tailscale](docs/guides/remote-mcp.md) | Native HTTPS OAuth (notes hosted on gbrain.io) |

*Prefer your coding agent to handle setup? Point it at [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md).*

<a id="install"></a>

### Self-hosted

**Prerequisites:** macOS or Linux with Bun 1.4.4+.

> [!WARNING]
> **Not on npm.** Install only from GitHub or the release binary below—the npm package named `gbrain` is unrelated. Installed it by mistake? Remove it first (`npm uninstall -g gbrain` or `bun remove -g gbrain`), then install below (`gbrain doctor` flags any leftover copy). If `bun install -g` aborts or `gbrain doctor` reports `schema_version: 0`, run `gbrain apply-migrations --yes --no-autopilot-install` (still behind or `wedged`: `gbrain doctor --json` and [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md#step-1-install-gbrain)).

**1. Install and connect your agent** (swap `claude-code` for `codex`; for Hermes, install the release binary below and follow [docs/mcp/HERMES.md](docs/mcp/HERMES.md)):

```bash
bun install -g github:garrytan/gbrain#stable
gbrain --version
gbrain setup claude-code   # initializes ~/.gbrain (PGLite), wires MCP, and adds agent hooks/instructions (--dry-run to preview, --remove to undo)
```

<details>
<summary>No Bun? Use the release-binary installer (macOS Apple Silicon / Linux x86-64 glibc)</summary>

Needs no Bun, git, or `gh` CLI; verifies the release binary's SHA-256 against GitHub's build-provenance API before installing ([scripts/install.sh](scripts/install.sh); swap `claude-code` for `codex`, or omit `--setup claude-code` for binary + keyless brain only):

```bash
( f="$(mktemp)"; trap 'rm -f "$f"' EXIT; curl -fsSL https://raw.githubusercontent.com/garrytan/gbrain/stable/scripts/install.sh -o "$f" && bash "$f" --setup claude-code )
```

</details>

<details>
<summary>Cursor, Claude Desktop, or other stdio MCP clients</summary>

Install the compiled release binary above (so GUI apps like Claude Desktop do not fail on missing `bun` in macOS `PATH`, and untrusted repos cannot load `bunfig.toml` per [SECURITY.md](SECURITY.md)), initialize a keyless local brain, and register the binary path (for Bun-installed Claude Desktop `env.PATH`, see [Claude Desktop guide](docs/mcp/CLAUDE_DESKTOP.md); for [OpenClaw](docs/mcp/OPENCLAW.md) or clients that do not reload `tools/list`, use `--surface full`; [all client guides](docs/mcp/README.md)):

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

</details>

**2. Try the offline sample brain, then index your own Markdown notes:**

```bash
# Isolated offline sample brain: 15 company pages, prints cited answers, touches no personal files
gbrain sources demo company-brain

# Index a Markdown folder keyless (--no-embed skips vector embeddings) and search it
gbrain import <path-to-markdown-folder> --no-embed
gbrain search "pricing"
```

Optional—set `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`) without saving it in shell history for standalone CLI synthesis (over MCP, your connected agent uses its own model):

```bash
read -rsp "ANTHROPIC_API_KEY: " ANTHROPIC_API_KEY && echo && export ANTHROPIC_API_KEY
gbrain think "what did we decide about pricing?"
```

For vector embeddings, ongoing Git sync, or moving to Postgres + pgvector, see [docs/INSTALL.md](docs/INSTALL.md) and [move to Postgres](docs/guides/move-to-postgres.md).

### Hosted (gbrain.io)

1. Create a workspace at [gbrain.io](https://gbrain.io).
2. Connect your client over HTTPS MCP (without overwriting an existing `gbrain` entry) and approve the browser OAuth prompt ([one-click Claude/Cursor links](docs/mcp/README.md#one-click-client-links); [ChatGPT](docs/mcp/CHATGPT.md), [OpenClaw](docs/mcp/OPENCLAW.md#remote-brain-openclaws-mcp-client-over-https), [Hermes](docs/mcp/HERMES.md), and [all client guides](docs/mcp/README.md)):

```bash
# Claude Code
claude mcp get gbrain >/dev/null 2>&1 || claude mcp add --transport http --scope user gbrain https://gbrain.io/mcp

# Codex
codex mcp get gbrain >/dev/null 2>&1 || codex mcp add gbrain --url https://gbrain.io/mcp
```

Cursor (`~/.cursor/mcp.json`) and other HTTP MCP clients:

```json
{
  "mcpServers": {
    "gbrain": {
      "url": "https://gbrain.io/mcp"
    }
  }
}
```

Optional: install the CLI (`bun install -g github:garrytan/gbrain#stable`) and run `gbrain setup claude-code --instructions-only` (or `gbrain setup codex --instructions-only`) so your agent checks GBrain automatically each turn without changing your MCP entry.

**Verify in a live agent session (both paths):** If you already had a `gbrain` MCP entry, confirm it points to your intended brain before writing. Open your connected agent and say *"Remember that the Q3 launch moved to October 12."* Open a **new** session and ask *"When is the Q3 launch?"*—it should return the saved fact with its source (on hosted, confirm the note appears in your gbrain.io workspace).

## How it compares

| Approach | Strengths | What GBrain adds |
|---|---|---|
| **Raw Markdown + grep** | Zero setup; strong on single-user exact text lookups | Hybrid keyword + vector ranking, typed entity graph, and server-enforced team permissions |
| **Plain RAG** | Simple chunk-embed-retrieve pipeline | Graph traversal across linked pages, gap-aware synthesis, and source trust labels (separating your notes from untrusted email/web text) |
| **Standalone vector DB** | Fast semantic similarity search | Plain Markdown files stay on disk, Git-diffable and rebuildable alongside full-text search and typed links |

### Measured benchmarks

Six comparisons from [gbrain-evals](https://github.com/garrytan/gbrain-evals) (commit `898e0ebf`; paired deltas from unrounded scores; intervals and caveats in [docs/proof.md](docs/proof.md)):

| Benchmark | Baseline | With GBrain | Delta |
|---|---|---|---|
| **Personal-notes Q&A** (98 tasks) | 13.3% (no retrieval) | **86.7%** | +73.5 pts (paired) |
| **LongMemEval** (500 questions, dev set) | 89.0% plain Postgres hybrid; 94.2% full paste | **93.6%** | +4.6 pts vs hybrid; tied with paste (−0.6 pts, p = 0.72) at ~1/7 per-question answer-reader cost ($0.023 vs $0.172) |
| **Role-scoped permissions** (100 runs) | Plain Postgres: 97/100 to context (4 to answers); grep: 100/100 to context (0 to answers) | **0/100** to context or answers | 0 restricted-doc leaks |
| **Planted false claims** (100 scenarios, 600 sessions) | 10.2% adopted (plain Postgres) | **2.8% adopted** | −7.3 pts (paired) with trust labels |
| **Very long chat logs — BEAM-10M** (199 questions) | **67.4%** (agent with grep) | 55.2% | **GBrain behind by 12.2 pts** |
| **Window-sized chats — LoCoMo** (200 questions) | **84.2%** (whole conversation pasted) | 80.0% | **GBrain behind by 4.2 pts** |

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

- **Markdown on disk, index in Postgres/PGLite:** Plain Markdown files rebuild the index and Git-backed writes commit back to disk; database-only pages require a DB backup ([memory boundaries](docs/guides/memory-boundaries.md)). Local PGLite is single-writer—use Postgres or one shared `gbrain serve --http` for concurrent local clients.
- **Permissions and data flow:** HTTP MCP enforces per-member permissions ([sharing boundaries](docs/architecture/brains-and-sources.md#what-confines-remote-callers-and-what-does-not)). Keyless retrieval makes zero model calls; personal brains archive redacted daily session transcripts locally by default (`gbrain transcripts archive off` disables it), adding an embedding or chat key sends page text to your configured provider, and telemetry is off by default ([telemetry](docs/guides/telemetry.md)).

## Docs

- **Install & operations:** [Install & upgrades](docs/INSTALL.md) · [Engines & Postgres migration](docs/ENGINES.md) · [Release stability](docs/STABILITY.md) · [Authorization upgrade](docs/guides/authorization-upgrade.md) · [Troubleshooting](docs/guides/troubleshooting.md)
- **Clients, data & teams:** [MCP client guides](docs/mcp/README.md) · [Remote MCP over Tailscale](docs/guides/remote-mcp.md) · [OAuth & admin](docs/mcp/ADMIN.md) · [Data ingestion](docs/guides/data-ingestion.md) · [Company brain tutorial](docs/tutorials/company-brain.md)
- **Search & architecture:** [Brains & sources](docs/architecture/brains-and-sources.md) · [Schemas](docs/architecture/schema-packs.md) · [Retrieval & benchmarks](docs/architecture/RETRIEVAL.md) · [Capabilities & search modes](docs/guides/capabilities.md) · [Topologies](docs/architecture/topologies.md) · [Agent install](INSTALL_FOR_AGENTS.md) · [LLM index](llms.txt)

---

MIT License · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Origin story](docs/ethos/ORIGIN.md)
