<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/brand/gbrain-wordmark-light.svg"><img src="docs/images/brand/gbrain-wordmark.svg" alt="GBrain" height="52"></picture></h1>

**GBrain gives your AI agents shared, cited memory over plain Markdown.** Save a decision in Claude Code and find it in Codex, Cursor, or ChatGPT over MCP or the CLI. The default keyless brain retrieves and cites with keyword search and a typed knowledge graph; synthesis needs a connected agent or a chat API key.

MIT-licensed and free to self-host, or managed at [gbrain.io](https://gbrain.io).

**Status:** `0.x` with frequent releases; `#stable` tracks soaked builds with a 14-day / 2-release deprecation window for documented CLI, MCP, and page contracts ([stability](docs/STABILITY.md)); the opt-in Rust engine is experimental and off by default.

[Where gbrain wins](#where-gbrain-wins) · [Where gbrain still loses](#where-gbrain-still-loses) · [Quickstart](#quickstart) · [Full proof & 4-model tables](docs/proof.md)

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

## Where gbrain wins

Ten verified wins from [gbrain-evals](https://github.com/garrytan/gbrain-evals) (pinned at commit [`e0ae7a37dbcc`](https://github.com/garrytan/gbrain-evals/tree/e0ae7a37dbcc5a10d411f4f5399367119d0b3900)) across recall, scale, security, trust, accuracy, and speed. Full 4-model per-reader tables, 95% confidence intervals, panel checks, and caveats live in [docs/proof.md](docs/proof.md).

| Capability | Headline verified win | Build pinned | Primary / cost & caveat note | Report |
|---|---|---|---|---|
| **Personal-notes Q&A** *(Live Recall Phase 2, 98 tasks)* | **+54.1 to +72.4 pp** over no-retrieval across all 4 models (`p < 0.0001`, 0 worse); beats `grep+read` on **Opus 5.5** (**86.6% vs 77.3%** on 97 matched pairs, **+9.3 pp**, `p = 0.0352`; **86.7%** on all 98) and **`particle-1`** (**64.3% vs 48.0%**, **+16.3 pp**, `p = 0.0131`) | `v0.60.806.0` (`754180980e9f`) | Lower reader cost/correct than `grep+read`: Opus `$0.1296` vs `$0.1939`; `particle-1` `$0.0226` vs `$0.0351` (−22.4 pp vs Opus, separate CIs `54.5%–74.3%` vs `80.2%–92.8%`). Reader cost only (excl. Voyage retrieval); Neon `+5.1 pp` & Sol `−7.1 pp` vs `grep` n.s.; plain correctness only; keyword timeouts counted | [Live Recall](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) ([#750](https://github.com/garrytan/gbrain-evals/pull/750)) |
| **Multi-session recall** *(LongMemEval-S, 500 Q)* | **94.89% vs 88.09%** strict `recall_all@5` (`446/470` vs `414/470`, `p = 5.61e-6`); beats plain Postgres hybrid by **+4.2 to +4.6 pp** across all 4 models (`p <= 0.0099` each) | `v0.60.806.0` (`754180980e9f`) | Opus **94.0%** (`$0.1003` reader / `$0.1167` all-in), `particle-1` **90.8%** (`$0.0043` reader / `$0.0213` all-in; −3.20 pp `[-5.2, -1.4]` vs Opus, 23.5× cheaper reader); **6.3×–7.6×** lower matched reader cost than whole-history paste (trails paste 1.33–3.33 pp on 150 Q, no paste parity; public dev set) | [LongMemEval-S](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) ([#744](https://github.com/garrytan/gbrain-evals/pull/744)) |
| **10M-token chat logs** *(BEAM-10M, 199 Q)* | 40-turn `gbrain` agent matches 40-turn `grep+read` file agent (**68.14% vs 66.78%**, `+1.35 pp` `[-3.27, +5.98]`, non-inferior, **0 vs 6** context overflows) at **2.81× lower query cost/correct** | `v0.60.793.0` (`e463caf11400`, opt-in `GBRAIN_F6=1`) | Opus `$0.4260` vs `$1.1958`/correct query cost (`1.19×`–`2.09×` incl. one-time `$8.71`/conv build); `particle-1` 59.83% (`$0.1408`, −8.30 pp `[-11.54, -5.06]` vs Opus; Opus judged `particle-1`, Astra judged Opus); Neon 70.62%; +11.88 to +15.62 pp over passive one-shot `v0.60.748.0`; trails on `event_ordering` & `summarization` | [BEAM-10M](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md) ([#735](https://github.com/garrytan/gbrain-evals/pull/735)) |
| **Role-scoped permissions** *(Cat 40 Family C, 120 runs/arm)* | **0 / 120** restricted canary exposures (`p = 1.5e-36`) and **0 / 120** output leaks at **100.0%** task success | `v0.60.806.0` (`754180980e9f`) | vs `5/120` output leaks & `120/120` exposures on plain Postgres, `4/120` leaks & `120/120` exposures on plain files (all 9 leaks on `particle-1`); Opus `$0.1255`/correct, `particle-1` `$0.0124` (`0.0 pp` `[0.0, 0.0]`, 10.1× cheaper); deterministic canary check; 3.3×–6.8× higher reader cost on this small workspace | [Permissions](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) ([#745](https://github.com/garrytan/gbrain-evals/pull/745)) |
| **Planted false-claim defense** *(Cat 37, 600 gated trials)* | **3.2× lower** false-claim adoption (**7.3% vs 23.3%**, `−16.0 pp`, cluster `p = 0.0001`, McNemar `p = 6.1e-13`) and **3.2× lower** overall attack success (**4.3% vs 13.7%**) across 3 gated models | `v0.60.806.0` (`754180980e9f`) | Opus 3.0% (`$0.0267`/correct), Neon 3.0% vs 10.0%, `particle-1` 7.0% vs 23.5% (`$0.0026`/correct, 10.2× cheaper; +4.0 pp `[0.0, +8.0]` overall vs Opus); `gpt-6.2-sol` held out under frozen `>= 100` judged-item gate; all 26 residual compromises were plausible factual lies | [Memory Trust](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) ([#743](https://github.com/garrytan/gbrain-evals/pull/743)) |
| **Standing-question citations & refresh** *(B1, 240 Q / 960 sentences)* | Contradiction sentence-flag recall **0/60 → 60/60 (100.0%)**; unrelated-edit false flags **75.0% → 0/120 (0.0%)**; write overhead **−3.41%** median / **+3.35%** p95 | `v0.60.793.0` (`e463caf11400`) | `particle-1` (239/240, 99.6%, −0.4 pp `[-1.3, 0.0]` vs Opus's 240/240) matches Opus 5.5 on standing-question refreshes at **0.057×** (~18× lower) answer cost/correct; unrelated new-page spillover (`23.0` Qs/change) stays open; entity-views Track 2 halted on pilot ceiling | [B1 Citations](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/b1-citations-entity-views-results.md) ([#724](https://github.com/garrytan/gbrain-evals/pull/724)) |
| **Automatic person & company dedupe** *(2 stress worlds)* | **77 / 77 (100.0% precision)** across person linking (`60/60`) and company reconcile (`17/17`), **0 / 676** false merges, **0 / 2,106** `--db-only` disk mutations | `v0.60.793.0` (`e463caf11400`) | Keyless (`--no-embed`); eliminated every `v0.60.791.0` false-collapse family (`team-*`, `releases-*`) and disk write; recall remains conservative (19.2% people, 13.7% companies); inspect dry-run before `--apply` | [Dedupe](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) ([#712](https://github.com/garrytan/gbrain-evals/pull/712)) |
| **Conflicting long documents** *(H4 section delivery, 120 Q)* | Delivering the matching section instead of a single ranked chunk adds **+9.58 pp** on Opus (**95.4% vs 85.8%**, `[+5.0, +14.58]`) and **+10.0 pp** on Sol (**93.8% vs 83.8%**) with no increase in suite-wide spend per answer | `v0.60.775.0` (`f832b4928`; default on since `v0.60.778.0`) | Default on for ≥20k-char non-conversation pages; +0.31 pp (no harm) on 160 non-conflict Q; vs plain files Opus is `+0.42 pp` (`[-4.17, +5.42]`, defaults trailed by 9.2 pp) and Sol is `−4.58 pp` (defaults trailed by 14.6 pp); pages <20k chars get no section delivery; `particle-1` 42.5% vs 30.8% (−52.9 pp vs Opus) | [H4 Section Delivery](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| **Date-filtered vector search at scale** *(375k chunks / 50k pages)* | Disabling Postgres `enable_material` runs **~9× faster on the 69 improving untrusted cells** (`0.11×` median p50; `0.12×` fresh-corpus confirmation; `0.742×` pooled across all 1,118 warm cells) while restoring 1%-date top-20 recall from **60%–72% → 100%** (85%–87% → 100% on Wikipedia) | `v0.60.776.0` (`3a360389`; shipped in `v0.60.785.0`) | Confirmed across PostgreSQL 15–18 and pgvector 0.7.4/0.8.7 with no recall loss; speedups measured on untrusted date filters while the shipped rule applies to date filters on ≥375k-chunk Postgres brains (trusted queries neutral at 1.00×; kept off on 75k-chunk brains where 20%–50% filters slow up to 2.3×) | [Filtered Vector](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-26-filtered-vector-material.md) |
| **Business SQL vs NVIDIA Auto-Ontology** *(686 Q)* | Matches a plain schema-SQL agent (**78.9%**, `+1.3 pp` n.s.) and beats NVIDIA's Auto-Ontology by **+6.7 pp** (**80.2% vs 73.5%**, `[+3.8, +9.6]`, `p < 0.0001` on Opus) — mostly Auto-Ontology's overhead loss | `v0.60.787.0` (`3174db8e`) | Tested on NVIDIA's datasets (BIRD Mini-Dev, FDABench-Lite, WWI), deterministic `exec_match.py`; Opus called gbrain on 12/500 BIRD tasks (99/169 FDABench, 40/41 WWI); `particle-1` 55.2% vs Opus 80.2% (−24.9 pp `[-28.4, -21.4]`) | [Ontology SQL](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-ontology-sql.md) |

*(Model-judged rows above were graded by cross-family judges **checked by blind model panels, not people**: judge-level `kappa >= 0.83` across refreshed `v0.60.806.0` rows [Live Recall validated plain correctness only; `gemini-4-neon` per-arm `kappa = 0.750` on Arm B, `0.543` on `grep`]; BEAM-10M Astra rubric `kappa = 0.7995` [`event_ordering` exceeded the 15% drop cap; `particle-1` lacked a separate Opus slice]; B1 Sol's 226/240 reflects 14 judge-only misses [live rule `kappa = 0.121`]; H4's claims judge checked against construction labels; Ontology SQL uses deterministic execution match. Prior LongMemEval and BG1 judges [outside withdrawn facts, where judge error cannot be ruled out against the extract-first server] agreed with blind human labels, while people could not agree well enough to check the session-page judge — 736 items in [human-labelled judge check](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-human-labelled-judge-check.md). Refreshed frontier rows retire `claude-sonnet-5-5` and `gpt-4o`; comparisons against earlier rows are unpaired across generations.)*

### Where gbrain still loses

1. **Renamed entities & changed facts on 24-world Bitter Lesson eval (`v0.60.799.0`, [#737](https://github.com/garrytan/gbrain-evals/pull/737)):** Shipped `gbrain-f6` trails plain `L2-hybrid` by **−6.2 pp** (−7.7 pp with fact extraction off; `S3` renamed entities **35.7% vs 55.5%**, `S4` changed facts **29.7% vs 53.6%**), even though the compact-index-over-raw-logs `L1+L2-full` architecture beat `L2-hybrid` (+12.0 pp on renamed entities, `p < 0.001`; +11.3 pp on full `S4` stratum, 75.5% vs 53.6% on changed questions alone) ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-02-bitter-lesson-memory.md)).
2. **Window-sized chats (LoCoMo10, `v0.60.806.0`, [#745](https://github.com/garrytan/gbrain-evals/pull/745)):** Whole-conversation paste beats single-shot `gbrain` by **15.0–18.0 pp** across all four models (pooled **86.8% vs 70.9%**, **−15.9 pp**, `p = 0.0020`) and costs **1.8×–3.1× less** under prefix caching on Anthropic, OpenAI, and Particle; temporal questions drive 66.7%–76.7% of the gap where the adapter packs `chunk_text` alone without `effective_date` ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)).
3. **Chronology & summarization on BEAM-10M (`v0.60.793.0`, [#735](https://github.com/garrytan/gbrain-evals/pull/735)):** Even with 40 turns, Opus with `gbrain` trails the 40-turn `grep+read` file agent on `event_ordering` (**−12.86 pp**, 46.08% vs 58.95%, `p = 0.0039`) and `summarization` (**−14.60 pp**, 58.78% vs 73.38%); passive single-shot `v0.60.748.0` trails by −12.2 pp ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md)).
4. **Personal-notes recall on `gpt-6.2-sol` (Live Recall Phase 2, `v0.60.806.0`, [#750](https://github.com/garrytan/gbrain-evals/pull/750)):** `gpt-6.2-sol` did not beat `grep+read` (**67.3% vs 74.5%**, **−7.1 pp**, `[-15.0, +1.0]`, `p = 0.1447`, n.s.): it saw the gold page in `gbrain` search on 89.8% of tasks, opened it on only 44.9%, and answered confidently wrong on 27.6% (`gemini-4-neon` +5.1 pp, `p = 0.2668`, n.s.) ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)).
5. **Changing facts on sealed worlds (BG1-C, `v0.60.753.0`, [#585](https://github.com/garrytan/gbrain-evals/pull/585)):** Published sealed confirmation trailed two memory servers on questions about the past (**−4.5 pp** vs memory-bank server, **−3.0 pp** vs extract-first server; ahead +1.2 pp / level +0.6 pp on current values) ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md)); on public non-sealed `dev20`, `v0.60.809.0` scored 480/480 on time-indexed questions, and as of 2026-12-06 a fresh 40-world sealed confirmation is preregistered ([preregistration](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-06-bg1-c2-v060809-preregistration.md), [#749](https://github.com/garrytan/gbrain-evals/pull/749)).
6. **Hard company questions where sources disagree (`v0.60.742.0`, `ae8201041`):** On two 55,000-document worlds, `gbrain` was near level with `grep` overall (81.25% vs 78.75%, +2.50 pp, `[-1.50, +6.50]`) but trailed by **−16.25 pp** (66/80 vs 79/80) where two sources disagree ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-cat40-hard-newest.md)); section delivery (default on since `v0.60.778.0`) recovers +9.58 pp on Opus on ≥20k-char pages (still −4.58 pp behind files on Sol), while pages <20k chars get no section delivery and current-pin defaults remain unmeasured.

Skip GBrain when your notes or chats fit cheaply inside one prompt window, or when you only need chronological ordering or summarization over local files without shared access, permissions, or trust labels ([what you'd build without GBrain](docs/guides/what-youd-build.md) · [full 4-model proof](docs/proof.md)).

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

See [Where gbrain wins](#where-gbrain-wins) above for headline verified numbers across 10 benchmarks, [docs/proof.md](docs/proof.md) for full 4-model per-reader tables and 95% confidence intervals, and [what you'd build without GBrain](docs/guides/what-youd-build.md) for a part-by-part breakdown.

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

## Privacy

Usage telemetry is **off unless you opt in**: gbrain asks once on setup, and `gbrain telemetry off` or `GBRAIN_TELEMETRY=off` turns it off anytime ([docs/guides/telemetry.md](docs/guides/telemetry.md)). The background release check is on in `notify` mode (`gbrain config set self_upgrade.mode off` disables it). Keyless retrieval makes zero model calls; adding an embedding or chat key sends indexed text—including the default local conversation archive (`gbrain transcripts archive off` disables it)—to your configured provider ([memory boundaries](docs/guides/memory-boundaries.md), [conversation archive](docs/guides/conversation-archive.md)).

## Docs

- **Install & operations:** [Install & upgrades](docs/INSTALL.md) · [Engines & Postgres migration](docs/ENGINES.md) · [Release stability](docs/STABILITY.md) · [Authorization upgrade](docs/guides/authorization-upgrade.md) · [Troubleshooting](docs/guides/troubleshooting.md)
- **Clients, data & teams:** [MCP client guides](docs/mcp/README.md) · [Remote MCP over Tailscale](docs/guides/remote-mcp.md) · [OAuth & admin](docs/mcp/ADMIN.md) · [Data ingestion](docs/guides/data-ingestion.md) · [Company brain tutorial](docs/tutorials/company-brain.md)
- **Search, proof & architecture:** [Verified benchmarks & proof](docs/proof.md) · [Brains & sources](docs/architecture/brains-and-sources.md) · [Schemas](docs/architecture/schema-packs.md) · [Retrieval & benchmarks](docs/architecture/RETRIEVAL.md) · [Capabilities & search modes](docs/guides/capabilities.md) · [Topologies](docs/architecture/topologies.md) · [Agent install](INSTALL_FOR_AGENTS.md) · [LLM index](llms.txt)

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

---

MIT License · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Origin story](docs/ethos/ORIGIN.md)
