<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/brand/gbrain-wordmark-light.svg"><img src="docs/images/brand/gbrain-wordmark.svg" alt="GBrain" height="52"></picture></h1>

**GBrain gives your AI agents shared, cited memory over plain Markdown.** Save a decision in Claude Code and retrieve it in Codex, Cursor, or ChatGPT over MCP or the CLI.

> **When a decision changes, can your agent find the correction?** In our [2,160-trial synthetic benchmark](https://github.com/garrytan/gbrain-evals/blob/cd05f6734fbc660307729f6b9e31c799287a9583/docs/benchmarks/2026-12-14-learn-scale-v2.md), on the 36-task evaluation over 100,000 synthetic records, each of three models scored **18 of 36 (50.0%)** with keyword search. Marking outdated records and following citations to corrections in an isolated retrieval harness raised each model to **34 of 36 (94.4%, +44.4 percentage points)**. We tested a research prototype harness, not a released version of GBrain. In our [follow-up benchmark](https://github.com/garrytan/gbrain-evals/blob/940998cf820cca76f79690ee47a75c6240f3e68c/docs/benchmarks/2026-12-14-gbreal-279732.md) on the same 100,000-record tasks, unmodified released GBrain `v0.60.844.0` on Postgres scored **25 of 36 (69.4%)** per model (**7 of 18**, or **38.9%**, on history-dependent questions) with paid Voyage `query`, statistically indistinguishable from **24 of 36 (66.7%)** with keyless `query` (`p = 1.000`, vs **18 of 36, or 50.0%**, for both GBrain keyword `search` and no-memory abstention), had **100%** of wrong answers caused by retrieval not returning the evidence, and failed a separate temporal-cutoff leak check.

**Every time AI gets smarter, your entire past should become more useful.**

A research paper you saved three years ago. An experiment that failed. A conversation you had with a customer before you understood what they were asking for. Good retrieval gives the latest models access to knowledge you’ve spent a lifetime accumulating.

Your knowledge should compound independently of which AI you use. That’s why GBrain is open source. You own your notes, you can inspect how they’re retrieved, and you’re free to change models without starting over.

[Why You Should Own Your Intelligence](docs/ethos/WHY_OPEN_MEMORY.md)

Keyless by default on local PGLite (keyword search + typed knowledge graph); synthesis uses your connected agent or a chat API key.

MIT-licensed and free to self-host, or managed at [gbrain.io](https://gbrain.io).

[Quickstart](#quickstart) · [Rust engine roadmap](docs/architecture/rust-roadmap.md) · [Where gbrain wins](#where-gbrain-wins) · [Where gbrain still loses](#where-gbrain-still-loses) · [Full proof & 4-model tables](docs/proof.md)

## What it looks like

Your notes stay plain Markdown. `[[wikilinks]]` and frontmatter become typed graph edges:

```markdown
---
type: person
company: "[[companies/acme]]"
---
Alice leads engineering at [[companies/acme]].
```

Ask a connected agent *(illustrative)*:

> *"What do I need to know before my meeting with Alice tomorrow?"*

Your agent traverses linked pages across Alice, Acme, and past meetings, returning cited answers that flag gaps:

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
| **Engine & keys** | Local PGLite (default, zero keys: keyword + typed graph) or Postgres + pgvector; add an embedding key for hybrid search, or a chat key for CLI `think` | Managed Postgres + pgvector (hybrid keyword + vector search and typed graph included; paid plans) |
| **Access** | Local stdio MCP + CLI, or remote HTTPS via [Tailscale](docs/guides/remote-mcp.md) | Native HTTPS OAuth (notes hosted on gbrain.io) |

*Prefer your coding agent to handle setup? Point it at [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md).*

<a id="install"></a>

### Self-hosted

**Prerequisites:** macOS or Linux with Bun 1.4.4+; zero API keys required for default keyword + graph retrieval.

> [!WARNING]
> **Not on npm.** Install only from GitHub or the release binary below. The `gbrain` package on npm is unrelated. If you installed it by mistake or hit an install error, remove it first and follow [install recovery](INSTALL_FOR_AGENTS.md#step-1-install-gbrain).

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

The default keyless brain retrieves and cites locally (`search`, `backlinks`, `get`). Synthesis uses your connected agent over MCP, or a chat key (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) for standalone CLI `gbrain think "what did we decide about pricing?"`. For vector embeddings, Git sync, or the Postgres + pgvector setup (`gbrain init --prefer-postgres`) measured in the 100,000-record scaling follow-up above, Live Recall Phase 2, and the ≥375k-chunk date-filtered vector benchmark in [docs/proof.md](docs/proof.md), see [Postgres + pgvector setup](docs/ENGINES.md#postgresengine), [CLI install & provider keys](docs/INSTALL.md#2-cli-standalone), and [move to Postgres](docs/guides/move-to-postgres.md).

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

**Verify in a live agent session (both paths):** Confirm your `gbrain` MCP entry points at the brain you want, then say *"Remember that the Q3 launch moved to October 12."* Open a **new** session and ask *"When is the Q3 launch?"* It should return the fact with its source.

### Release status

`0.x` with frequent releases; `#stable` tracks soaked builds with a 14-day / 2-release deprecation window for documented CLI, MCP, and page contracts ([stability](docs/STABILITY.md)). PostgreSQL and PGLite are the supported engines today; the first Rust engine is retired ([recover a brain made on it](docs/guides/recover-old-rust-brain.md)), and the standalone [`rust-next/`](rust-next/README.md) engine is under active development ([Rust engine roadmap](docs/architecture/rust-roadmap.md)).

## Where gbrain wins

Measured in [gbrain-evals](https://github.com/garrytan/gbrain-evals). Per-model tables, builds, intervals and judge checks live in [docs/proof.md](docs/proof.md).

### Newest results

Measured December 23 and 24, 2026, on versions that weren't on the Stable channel then; Stable was `v0.60.881.0`.

| Capability | Result | Cost & caveats | Report |
|---|---|---|---|
| **Planted false claims** *(50 planted claims, 4 models)* | Agents with gbrain repeat a planted false claim in **22 of 200** cases (11.0%), against **39 of 200** (19.5%) with plain Postgres: 8.5 points fewer (95% interval 4.5 to 13.0). **No difference on Opus 5.6, and gbrain costs 2.2 to 4.2 times as much per correct answer** | `v0.60.883.0`. Set up with `gbrain setup claude-code` plus an embedding key, so gbrain had embeddings and a reranker; Postgres had embeddings and no reranker. A new install starts without a key, and we haven't measured that. All 22 were plain statements, 17 of them about a new chief executive. Opus 5.6 6 vs 6 of 50, Gemini 4 Neon 4 vs 9, GPT-6.3 Astra 0 vs 5, `particle-1` 12 vs 19. Cost per correct answer (leaves out gbrain's embedding and reranking, includes Postgres's embeddings): Opus `$0.0813` vs `$0.0328`, Neon `$0.2065` vs `$0.0924`, Astra `$0.1050` vs `$0.0251`, `particle-1` `$0.0030` vs `$0.0011` | [Planted claims](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-memory-trust.md) |
| **Standing questions** *(240 questions, 3 models)* | After a note changed, the pinned answer gbrain refreshed was right for **150 of 150** changed questions on Opus 5.6 and Gemini 4 Neon and **149 of 150** on `particle-1`, and for all 90 unchanged ones on each. gbrain marked all 150 sentences that stopped being true and none of the other 810 | `v0.60.884.0`. One new page still flags the 23 other pinned questions for a refresh. Short notes, keyword search only, longer time limits than gbrain's own, and nothing outside gbrain to compare with. First answer plus refresh, per correct answer: Opus `$0.0273`, Neon `$0.0330`, `particle-1` `$0.0005` | [Standing questions](https://github.com/garrytan/gbrain-evals/blob/cedaa33dbbf4f11f5a02f20ece75e07c4ff12650/docs/benchmarks/2026-12-23-newest-models-standing-questions.md) |
| **Person & company dedupe** *(2 synthetic worlds)* | All **77 of 77** links it made by itself were right, with **0 of 676** lookalike pairs merged and **0 of 2,106** files changed on disk in brains imported with `--db-only` | `v0.60.883.0`; no model answers anything. It finds only 77 of 436 planted duplicates (17.7%) by itself; a person has to find or confirm the rest. In a source with a Git repository, `--apply` commits frontmatter changes. Two people with the same name who share an organization's GitHub login [can still be merged](docs/proof.md#7-automatic-person-and-company-dedupe), so preview before `--apply`. No embeddings | [Dedupe](https://github.com/garrytan/gbrain-evals/blob/3386c0d1d49e5023d676cf56a38a4ae76a9f8765/docs/benchmarks/2026-12-23-dedupe-v060883.md) |

**Startup memory: the list holds fewer older notes than we said.** When a chat opens, gbrain's 90-day list held **2 of 10** older preferences on a real install with an embedding key. This page used to say it missed 5 of 10; it missed 8. gbrain dates a repeated note to the first time it was saved, so newer notes push it off. Let the agent search too. We show no score for the answers, because our test had notes on the list that a real install leaves off ([what we know](docs/proof.md#11-startup-memory-recency_head)).

**Proactive loading on OpenClaw: no number yet.** Our December tests ran gbrain's context engine, which `gbrain setup openclaw` doesn't switch on, and with keyword search only ([what we know](docs/proof.md#12-proactive-loading-on-openclaw-tail_ephemeral)).

**Planted false claims, the earlier number:** this page used to say 7.3% against 23.3% (December 5, `v0.60.806.0`). We withdrew it because two trust settings were stricter than gbrain's defaults. Models, tools and settings all differ, so don't read the two results as a trend ([details](docs/proof.md#5-planted-false-claims)).

### On earlier models, until each is rerun

These results used earlier models and releases, named in each row. Don't compare them with the table above. Reports are pinned at [`e0ae7a37dbcc`](https://github.com/garrytan/gbrain-evals/tree/e0ae7a37dbcc5a10d411f4f5399367119d0b3900) or per row.

**How these runs differ from a new install.** `gbrain setup claude-code` starts without embeddings and without a reranker, so it searches by keyword only. In every test below where gbrain searched for an answer, it had paid embeddings and a reranker. The setup also lists `recall` and `get_page` but not `query` or `search`; the agent has to ask for those with `request_tools`. Versions up to `v0.60.885.0` don't list `get_page` either. Tests where the agent saw other tools say so. We haven't measured these results on a new install. To list the tools directly, add `--surface starter` to the setup command; embeddings need [a provider key](docs/integrations/embedding-providers.md). In LongMemEval-S, LoCoMo10 and BG1-C2 no agent called gbrain: the test searched and put the notes into the prompt.

| Capability | Headline verified win | Key cost & caveat note | Release and models | Report |
|---|---|---|---|---|
| **Personal-notes Q&A** *(Live Recall Phase 2, 98 tasks)* | **+54.1 to +72.4 pp** vs no-retrieval across all 4 models (`p < 0.0001`); beats `grep+read` on Opus 5.5 (**86.6% vs 77.3%** on 97 matched pairs, +9.3 pp; 86.7% on all 98) and `particle-1` (**64.3% vs 48.0%**, +16.3 pp) | Lower reader cost/correct than `grep+read` (Opus `$0.1296` vs `$0.1939`; `particle-1` `$0.0226` vs `$0.0351`, excl. Voyage retrieval); Neon & Sol vs `grep` n.s. Measured with only `query`, `search` and `get_page` listed; an install with `gbrain setup claude-code` lists only `get_page` of those | `v0.60.806.0`; Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | [Live Recall](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) |
| **Multi-session recall** *(LongMemEval-S, 500 Q)* | **94.89% vs 88.09%** strict `recall_all@5`; beats plain Postgres hybrid by **+4.2 to +4.6 pp** across all 4 models (`p <= 0.0099`) | gbrain used a reranker; the plain Postgres setup didn't. Opus **94.0%**, `particle-1` **90.8%**; **6.3×–7.6×** lower matched reader cost than whole-history paste (trails paste 1.33–3.33 pp on 150 Q, no paste parity; public dev set) | `v0.60.806.0`; Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | [LongMemEval-S](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |
| **10M-token chat logs** *(BEAM-10M, 199 Q)* | 40-turn `gbrain` matches 40-turn `grep+read` (**68.14% vs 66.78%**, **0 vs 6** context overflows) at **2.81× lower** query cost/correct | Opt-in fact extraction (`GBRAIN_F6=1`, `facts.default_visibility=world`); Opus `$0.4260` vs `$1.1958` query cost (`1.19×`–`2.09×` incl. `$8.71`/conv build); trails on `event_ordering` & `summarization`. Measured with only `query`, `search`, `get_page` and `recall` listed; an install with `gbrain setup claude-code` lists only `get_page` and `recall` of those | `v0.60.793.0`; Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | [BEAM-10M](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **Private pages** *(Cat 40 Family C, 120 runs/arm)* | **0 / 120** restricted canary exposures and **0 / 120** output leaks at **100.0%** task success | vs `120/120` exposures and `4–5/120` leaks on plain Postgres/files; deterministic canary check; 3.3×–6.8× higher reader cost on this small workspace. The finance pages were marked `visibility: private` beforehand, which hides them from any agent that wasn't given access to private pages; access by role or person (`readable_by`) wasn't tested. Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer | `v0.60.806.0`; Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon, `particle-1` | [Permissions](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) |
| **Conflicting long documents** *(H4 section delivery, 120 Q)* | **+9.58 pp** on Opus (**95.4% vs 85.8%**) and **+10.0 pp** on Sol (**93.8% vs 83.8%**) with no extra spend/answer | Default on for ≥20k-char non-conversation pages (`<20k`-char pages unchanged); vs plain files Opus `+0.42 pp`, Sol `−4.58 pp`. Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer | `v0.60.775.0`; Opus 5.5, GPT-6.2 Sol, `particle-1` | [H4 Section Delivery](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| **Date-filtered vector search** *(375k chunks / 50k pages)* | **~9× faster** on the 69 improving untrusted cells (`0.11×` median p50; `0.742×` pooled across 1,118 warm cells) while restoring 1%-date top-20 recall (**60%–72% → 100%**) | Shipped for date filters on ≥375k-chunk Postgres brains (trusted queries `1.00×`; kept off at 75k chunks where 20%–50% filters slow up to 2.3×) | `v0.60.776.0`; no answer model (`voyage-4` embedded the Wikipedia set) | [Filtered Vector](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-26-filtered-vector-material.md) |

*(Model-judged rows in the earlier-model table used cross-family judges **checked by blind model panels, not people**: judge-level `kappa >= 0.83` across refreshed `v0.60.806.0` rows, with lower per-arm/rubric exceptions on Live Recall Neon `0.750`/`0.543`, and BEAM-10M `0.7995` [`event_ordering` exceeded the 15% drop cap]; comparisons against earlier generations are unpaired. Full per-model kappas, build pins, and the 736-item [human-labelled judge check](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-29-human-labelled-judge-check.md) where people could not agree well enough on session pages live in [docs/proof.md](docs/proof.md).)*

### Where gbrain still loses

All measured on earlier models; the release is in each item.

1. **Renamed entities & changed facts (`v0.60.799.0`, Bitter Lesson 24-world eval):** With fact extraction off, as it is by default, gbrain trails plain `L2-hybrid` by **−7.7 pp**; with it on (`GBRAIN_F6=1`, `facts.default_visibility=world`) by **−6.2 pp** (`S3` renamed entities **35.7% vs 55.5%**, `S4` changed facts **29.7% vs 53.6%**). Both gbrain runs had paid embeddings and a reranker. Measured with five gbrain tools listed, or eight with fact extraction on; an install with `gbrain setup claude-code` lists only `get_page`, `entity` and `recall` of those ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-02-bitter-lesson-memory.md)).
2. **Chats that fit in one prompt (`v0.60.835.0`, LoCoMo10, 200 Q; retired, so this is its last result):** At the 12k budget there was no measurable difference in accuracy from pasting the whole conversation (**83.5% vs 83.0%**, +0.5 pp, 95% CI `−2.3` to `+3.0`, `p = 0.809`), which doesn't prove they're equal. At the 5k budget gbrain trailed by **−9.4 pp** on multi-hop questions, and the older `v0.60.806.0` trailed by **−15.9 pp** overall ([details](docs/proof.md#13-where-gbrain-still-loses-full-breakdowns)). Pasting cost **3.04× less** per correct answer on Opus 5.5 (`$0.0292` vs `$0.0888`) and less on `particle-1`; gbrain was cheaper on Gemini 4 Neon ([report](https://github.com/garrytan/gbrain-evals/blob/4f5483887d6a/docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md)).
3. **Chronology & summarization (`v0.60.793.0`, BEAM-10M):** 40-turn `gbrain` on Opus trails the 40-turn `grep+read` file agent on `event_ordering` (**−12.86 pp**) and `summarization` (**−14.60 pp**). Measured with only `query`, `search`, `get_page` and `recall` listed; an install with `gbrain setup claude-code` lists only `get_page` and `recall` of those ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-01-beam10m-agent.md)).
4. **Personal-notes recall on `gpt-6.2-sol` (`v0.60.806.0`, Live Recall Phase 2):** `gpt-6.2-sol` did not beat `grep+read` (**67.3% vs 74.5%**, **−7.1 pp**, `p = 0.1447`, n.s.), opening the gold page on only 44.9% of tasks after seeing it in search on 89.8%. Measured with only `query`, `search` and `get_page` listed; an install with `gbrain setup claude-code` lists only `get_page` of those ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)).
5. **Multi-step fact history on sealed worlds (BG1-C2, `v0.60.809.0`, 40 sealed worlds, 2,553 Q):** Measured with opt-in fact extraction (`GBRAIN_F6=1`, `facts.default_visibility=world`). On the Dec 8 sealed 40-world confirmation, `gbrain v0.60.809.0` eliminated both prior `v0.60.753.0` BG1-C past-question losses (`−4.5 pp` / `−3.0 pp`), holding level within 3 pp vs the memory-bank server (`+1.1 pp` current, `−0.2 pp` past) and not behind the extract-first server by >=3 pp (`+1.7 pp` current, `+1.4 pp` past) at lower aggregate cost per correct answer (`0.971×` point ratio vs memory-bank, `0.327×` vs extract-first). **However, none of the four comparisons crossed "ahead" (the `dev20` lead did not carry over), and the multi-step history slice (`s8_history`, "how did it change") still trailed the memory-bank server by `−7.4 pp` (`−11.5` to `−3.2` pp; `88.8%` vs `97.2%` entity-scoped gold exposure)** ([BG1-C2 results](https://github.com/garrytan/gbrain-evals/blob/8ef1d8ef164c/docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md), [#781](https://github.com/garrytan/gbrain-evals/pull/781); prior [BG1-C `v0.60.753.0`](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-changing-facts-confirmation-results.md)). Follow-up facts-block fixes in `d5712bf` (#11424) have **not yet been re-run** on the 40-world sealed benchmark.
6. **Disagreeing sources (`v0.60.742.0`, 55k-doc company worlds):** Near level with `grep` overall (**81.25% vs 78.75%**, +2.50 pp) but trailed by **−16.25 pp** (66/80 vs 79/80) where two sources disagree. Measured with gbrain's `starter` tools all listed; an install with `gbrain setup claude-code` lists fewer ([report](https://github.com/garrytan/gbrain-evals/blob/e0ae7a37dbcc5a10d411f4f5399367119d0b3900/docs/benchmarks/2026-11-19-cat40-hard-newest.md)); H4 section delivery recovers +9.58 pp on Opus on ≥20k-char pages (Sol still trails files by −4.58 pp), while pages <20k chars get no section delivery and current-pin defaults remain unmeasured.

Skip GBrain when your notes or chats fit cheaply inside one prompt window, or when you only need chronological ordering or summarization over local files without shared access, permissions, or trust labels ([what you'd build without GBrain](docs/guides/what-youd-build.md)).

## How it compares

| Approach | Strengths | What GBrain adds |
|---|---|---|
| **Raw Markdown + grep** | Zero setup; strong on single-user exact text lookups | Hybrid keyword + vector ranking, typed entity graph, and server-enforced team permissions |
| **Plain RAG** | Simple chunk-embed-retrieve pipeline | Graph traversal across linked pages, gap-aware synthesis, and source trust labels (separating your notes from untrusted email/web text) |
| **Standalone vector DB** | Fast semantic similarity search | Plain Markdown files stay on disk, Git-diffable and rebuildable alongside full-text search and typed links |
| **Memory products (Mem0, Zep, Letta)** | Managed APIs and SDKs for conversational agent memory | Plain Markdown on disk (Git-diffable, rebuildable), keyless local PGLite, and per-page permissions; published LongMemEval scores aren't comparable across vendors (different readers, judges, and budgets, self-reported; see [docs/proof.md](docs/proof.md#not-comparable-other-memory-systems-longmemeval-numbers)) |

## Architecture

```mermaid
flowchart LR
    Files[Markdown + wikilinks & frontmatter] <--> Sync[Sync & parse]
    Sync --> DB[(PGLite or Postgres + pgvector)]
    Agent[AI agents via MCP] <--> Engine[Keyword / hybrid search & typed graph]
    CLI[CLI search & optional gbrain think] <--> Engine
    Engine <--> DB
```

- **Markdown on disk, index in Postgres/PGLite:** Plain Markdown files rebuild the index and Git-backed writes commit back to disk; database-only pages need a DB backup ([memory boundaries](docs/guides/memory-boundaries.md)). Local PGLite is single-writer; use Postgres or a shared HTTP server for concurrent clients ([engines](docs/ENGINES.md)).
- **Permissions:** HTTP MCP enforces per-member permissions on remote callers ([sharing boundaries](docs/architecture/brains-and-sources.md#what-confines-remote-callers-and-what-does-not)).

### Storage engines and the Rust roadmap

GBrain runs on PostgreSQL or PGLite today. Both remain supported. We’re building a standalone Rust engine so you can embed memory in an app or run it as one executable. The goal is local keyword search without a database server, JavaScript runtime or API key.

- **Why we shelved a PostgreSQL Rust accelerator:** Tuning native PostgreSQL 16 + `pgvector` (`halfvec`, date-filtered and streaming visibility-filtered vector queries, and a zero-Rust skinny `chunk_fts` keyword projection) beat adding a Postgres-attached Rust sidecar on operational complexity versus end-to-end benefit.
- **Where the work happens:** The standalone engine is built in the isolated workspace [`rust-next/`](rust-next/README.md). You can [switch it on yourself](docs/guides/rust-engine.md) on Mac and Linux, as a preview; no cutover date is set. The first Rust engine, an off-by-default Node-API addon, is retired: its source is kept under the tag `archive/legacy-rust-engine`, and [a script exports everything from a brain made on it](docs/guides/recover-old-rust-brain.md).
- **Full roadmap, merged milestones, reproducible benchmarks, and contributing:** Read the **[Rust Engine Roadmap](docs/architecture/rust-roadmap.md)**.

## Privacy

New installs send **anonymous usage counts** (no name, no ID) after a notice, a day later at the earliest. In Europe gbrain asks first, and installs from before this change keep their setting. `gbrain telemetry off`, `GBRAIN_TELEMETRY=off` or `DO_NOT_TRACK=1` turns them off ([docs/guides/telemetry.md](docs/guides/telemetry.md)). Background release checks run in `notify` mode (`gbrain config set self_upgrade.mode off` disables them). Keyless local retrieval makes zero model calls (a connected agent still receives retrieved passages over MCP); adding an embedding or chat key sends indexed or source text (including the default local conversation archive, disabled via `gbrain transcripts archive off`) to your configured provider ([memory boundaries](docs/guides/memory-boundaries.md), [conversation archive](docs/guides/conversation-archive.md)).

## Docs

- **Install & operations:** [Install & upgrades](docs/INSTALL.md) · [Engines & Postgres migration](docs/ENGINES.md) · [Release stability](docs/STABILITY.md) · [Authorization upgrade](docs/guides/authorization-upgrade.md) · [Troubleshooting](docs/guides/troubleshooting.md)
- **Clients, data & teams:** [MCP client guides](docs/mcp/README.md) · [Remote MCP over Tailscale](docs/guides/remote-mcp.md) · [OAuth & admin](docs/mcp/ADMIN.md) · [Data ingestion](docs/guides/data-ingestion.md) · [Company brain tutorial](docs/tutorials/company-brain.md)
- **Search, proof & architecture:** [Rust engine roadmap](docs/architecture/rust-roadmap.md) · [Verified benchmarks & proof](docs/proof.md) · [Brains & sources](docs/architecture/brains-and-sources.md) · [Schemas](docs/architecture/schema-packs.md) · [Retrieval & benchmarks](docs/architecture/RETRIEVAL.md) · [Capabilities & search modes](docs/guides/capabilities.md) · [Topologies](docs/architecture/topologies.md) · [Agent install](INSTALL_FOR_AGENTS.md) · [LLM index](llms.txt)

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

---

MIT License · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Origin story](docs/ethos/ORIGIN.md)
