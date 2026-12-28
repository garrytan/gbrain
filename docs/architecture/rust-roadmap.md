# Rust Engine Roadmap

> **GBrain v1 (live today):** PGLite (local default) and PostgreSQL + `pgvector` remain GBrain's supported production engines with zero live behavior or default changes.
>
> **GBrain v2 (architectural north star):** **One native Rust engine everywhere** (`local`, `server`, and `hosted` — one local executable and owner-controlled directory for local users), retiring **both PostgreSQL and PGLite** once all independent evidence bars are satisfied. During transition, PostgreSQL and PGLite remain supported strictly for **comparison, migration, and rollback** with explicit exit conditions; permanent multi-engine parity is **not** the destination.

## What to install and use today

Do not switch a production brain to `rust-next/` yet: it is not active by default. Of GBrain v1's components, only the first Rust engine has been retired; **zero (`0`) PostgreSQL or PGLite components are authorized for deletion today**. Both v1 production engines remain fully supported:

- **Local single-user brain (default, zero keys):** Install GBrain with Bun or the signed release binary ([README quickstart](../../README.md#install), [docs/INSTALL.md](../INSTALL.md)) and run `gbrain setup claude-code` (or `gbrain setup codex` / `gbrain init --pglite --no-embedding`). This uses **PGLite** (embedded PostgreSQL via WebAssembly) with no database server and no API key required for local keyword and graph search.
- **Large, shared, or hosted brain (10K+ pages, >200K chunks, concurrent agents, or team permissions):** Use **PostgreSQL + `pgvector`** (`gbrain init --prefer-postgres`; see [PostgresEngine setup](../ENGINES.md#postgresengine) and [move from PGLite to Postgres](../guides/move-to-postgres.md)).

## GBrain v2 architectural north star

GBrain v2 converges on a single storage architecture across every deployment mode rather than maintaining several permanent storage engines:

1. **One native Rust engine everywhere (`local`, `server`, and `hosted`):** Local users run one native executable over an owner-controlled directory with no database server or JavaScript runtime; server and hosted deployments run the same native engine once hosted replication and high availability are independently proven.
2. **Transitional SQL engines with explicit exit conditions:** Both PostgreSQL and PGLite stay supported during the transition strictly for **comparison, migration, and rollback only**. Permanent multi-engine parity is explicitly not the destination — both SQL engines are retired once their independent exit criteria are satisfied.
3. **Single transactional authority (no blind port of dual authority):** GBrain v2 replaces v1's dual-authority Markdown-versus-SQL reconciliation loops with one transactional authority:
   - **Stable entity IDs** preserved across merges and renames.
   - **Preserved explicit deletion and withdrawal intent** that cannot be silently undone by stale imports or replays.
   - **Independently retryable facts applied exactly once** without duplicate-apply drift.
   - **Portable, editable Markdown and Git** via controlled imports and tested complete restore.
   - **Strictly disposable, rebuildable indexes** (keyword, vector, and graph indexes derived cleanly from the authoritative store).
4. **Mandatory complexity-deletion gate on every migration review:** Every migration review must explicitly answer: **"What existing complexity does this allow us to permanently delete?"** Complexity counts as removed **only when old operational burden is demonstrably eliminated without being recreated elsewhere**. Replacing PostgreSQL transfers core database responsibilities — WAL/crash recovery, transactional locking and concurrency, backup/restore `fsync` hygiene, and hosted replication/HA — into Rust, earning **`0` deletion credit** for transferred burden. Hosted replication and high availability remain open prerequisites before retiring PostgreSQL.

## Three distinct Rust tracks

GBrain's history has one retired Rust engine, a concluded research decision about a PostgreSQL accelerator, and one active Rust workspace. They are not the same project:

| Track | Location | Status | Purpose |
|---|---|---|---|
| **First Rust engine (Node-API addon)** | Tag [`archive/legacy-rust-engine`](https://github.com/garrytan/gbrain/tree/archive/legacy-rust-engine/rust) | **Retired December 2026** | Experimental `napi-rs` addon loaded by Bun behind `engine: 'rust'` and shadow mode, off by default. v0.60.881.0 is the last release that carries it. [Export a brain made on it](../guides/recover-old-rust-brain.md). |
| **PostgreSQL Rust accelerator** | Shelved ([research note](../research/2026-12-15-agent-native-rust-design.md)) | **Permanently shelved** | Evaluated layering a rebuildable Rust search sidecar beside PostgreSQL. Shelved because native PostgreSQL 16 + `pgvector` and SQL lexical tuning beat a sidecar on operational complexity versus end-to-end benefit. |
| **Native Rust engine (v2 foundation)** | [`rust-next/`](../../rust-next/README.md) | **Active development** | Clean-room, pure-Rust foundation for GBrain v2's single native engine across `local`, `server`, and `hosted` — proving the embeddable library and single local executable (owner-controlled directory, no database server, JS runtime, or API key) first. |

### Why the PostgreSQL Rust accelerator was shelved

We evaluated adding a rebuildable Rust search accelerator alongside PostgreSQL (documented in the [2026-12-15 architecture note](../research/2026-12-15-agent-native-rust-design.md)). This was an engineering decision on operational complexity versus end-to-end benefit, rather than a head-to-head benchmark against a deployed sidecar: native PostgreSQL + `pgvector` SQL and planner improvements addressed our real production bottlenecks inside PostgreSQL itself without adding a second sync pipeline, sidecar daemon, or split failure domain:

- **Native PostgreSQL + `pgvector` (`halfvec`) and vector query-plan tuning:** In our November 2026 scaling benchmark on PostgreSQL 15–18 with `pgvector` (≥375,000 chunks / ~50,000 pages), disabling `enable_material` for date-filtered vector search achieved `0.742×` pooled warm latency across all 1,118 warm cells (`0.11×` median p50 on the 69 improving untrusted cells) while restoring 1%-date top-20 recall from 60%–72% to 100%, with trusted queries neutral at `1.00×` and the rule kept off on 75,000-chunk brains where 20%–50% filters slow up to `2.3×` ([full benchmark scope and caveats](../proof.md#9-date-filtered-vector-search-at-scale-375000-chunks--50000-pages)). Separate December 2026 streaming vector search work ([#12049](https://github.com/garrytan/gbrain/pull/12049)) stops broad visibility-filtered queries from materializing wide candidate chunks before filtering, eliminating two-second speculative statement timeouts.
- **Zero-Rust SQL lexical tuning:** Adding a PostgreSQL-only skinny keyword projection table (`chunk_fts`) with a single composite partial GIN index (`idx_chunk_fts_l8b`) and lock-free online backfill ([#12055](https://github.com/garrytan/gbrain/pull/12055)) keeps keyword search from pulling multi-kilobyte `content_chunks` TOAST rows off disk, with a configuration toggle (`search.use_chunk_fts`) for immediate rollback. (Production latency numbers for `halfvec` and `chunk_fts` are workload-dependent and have not yet been published as a standalone comparative benchmark.)
- **Eliminate complexity rather than layering a sidecar:** A PostgreSQL-attached Rust search sidecar would add a second sync pipeline and failure domain without letting GBrain retire PostgreSQL. Under the GBrain v2 direction, `rust-next/` starts by solving the local embedded gap cleanly (removing WASM PGLite and JavaScript runtime overhead) and builds toward replacing both PGLite and PostgreSQL once independent evidence bars are met.

### What the `rust-next/` effort is building

[`rust-next/`](../../rust-next/README.md) is an isolated Cargo workspace building the clean-room native Rust foundation for GBrain v2:

1. **Embeddable Rust library:** Applications can open a brain in-process with single transactional authority, fail-closed access control, and disposable rebuildable indexes without starting a database server or bundling a JavaScript runtime.
2. **Single native executable:** A self-contained CLI and local stdio MCP server operating over an owner-controlled directory, with zero Bun, Node.js, database server, or API key dependencies — expanding to `server` and `hosted` topologies only after concurrency, backup/restore, and replication/HA prerequisites are independently proven.

Keeping `rust-next/` isolated from `src/` ensures that current v1 PostgreSQL, PGLite, and CLI users are completely unaffected while the v2 engine is built and verified.

### Search features that stay out of the rewrite

These 17 opt-in features are off by default. A review in December 2026 found that each caused harm in tests, showed no clear benefit, or was never properly measured ([review and trial rule](../research/2026-12-23-opt-in-feature-review-and-trial-rule.md)). **Don't port them to `rust-next/`, and don't add them to new work in `rust/`,** under these names or as an unnamed step that does the same. An answer that differs from TypeScript only because one of them is missing isn't a bug.

| Setting | What it does |
|---|---|
| `search.query_budget_unit` (`auto`) | Fills a token budget with packed passages instead of whole pages |
| `search.entity_anchoring` | Puts the page of a named person or company, and the newest pages about it, first when a question asks about now |
| `search.evidence_tail_trim` | Leaves out lower-ranked conversation excerpts that share few words with the question |
| `search.evidence_titles` | Puts the page title in front of each packed excerpt |
| `search.temporal_fact_reserve` | Reserves part of the budget for dated facts when a question asks about time |
| `search.fact_source_pages` | Adds the page a matching fact came from |
| `search.supersession_promote` | Moves the note that replaced an older one up |
| `search.alias_token_hop` | Puts a page first when one word of a longer question is its alias |
| `search.keyword_phrase` | Doubles the keyword score of text that has the whole question as a phrase |
| `search.qualified_aliases` | Puts a page first when part of a longer question is its alias |
| `search.title_qualified` | Raises a person or company whose title is part of a longer question |
| `recall.confidence_weighting` | Orders recalled facts by how certain they are |
| `recall.group_by_entity` | Groups recalled facts by person or company |
| `skills.resolver.enabled` (`--skill-loading`) | Picks the skills to load for a prompt |
| `context.proactive_brief` | Adds a short brief before the agent asks |
| `serve.vector_prewarm` | Loads the vector indexes into PostgreSQL's memory when `gbrain serve` starts |
| `put_page.similar_pages` | Tells the agent after a save which similar pages exist |

These basics are still wanted: finding a page when its alias or its exact title is the whole question, using aliases to tell who a question about links means, and storing how certain a fact is.

A feature leaves this list only with new evidence and Garry's yes.

`search.alias_token_hop`, `search.keyword_phrase` and `search.title_qualified` had one fair test in December 2026 and failed it. They will be removed from TypeScript too, on or after 19 January 2027 ([deprecations.d](../../deprecations.d/README.md)).

The same test covers `search.entity_anchoring`, `search.supersession_promote` and `search.qualified_aliases`. Until one passes and Garry agrees, it stays on the list.

### Spending caps stay out of the rewrite

GBrain will no longer manage spending caps. **Don't port them, and don't extend what `rust/crates/gbrain-store` already has of them:**

- **Counting and reserving money:** `budget-tracker.ts` and `daily-ledger.ts` in `src/core/budget/`; `src/core/cycle/budget-meter.ts`; `budget-meter.ts`, `spend-authorization.ts` and `delegated-spend.ts` in `src/core/minions/`; `src/core/page-spend.ts`; and the dollar part of `src/core/page-embedding-budget.ts`.
- **What only those use:** the tables `budget_ledger`, `budget_reservations`, `mcp_spend_reservations` and `page_derivation_spend`, and the spend columns on jobs, and `PageDerivationSpend` in `rust-next/stage1-integrated/crates/gbrain-contract/src/lib.rs`.
- **What people see of them:** `--max-usd`, the `*.budget_usd` settings, refusals because a model has no price, and doctor checks about caps.

**The Rust engine gets two things instead,** once their design is approved: each paid feature's on/off switch, and a call before and after every model call, where a hook can answer "stop".

- **The two calls:** TypeScript is to get `askSpendHook()` before a model call and the function it returns after. A model call from Rust needs both.
- **Clients without paid calls:** an owner is to be able to list clients in `mcp.paid_calls_off`. Pages they save are then held in `page_embedding_budget` with the reason `paid_calls_off`. Before the Rust engine makes embeddings, it has to leave those pages out, like pages marked `embed_skip`.

**These aren't spending caps and are still wanted:** limits on tokens, time, pages and counts; usage records (`chat_usage_log`); price tables for estimates; steps that ask first; and pages held until a person approves them. Those pages share the table `page_embedding_budget` with the holds because of money (rows with `held`).

## Milestone status (verified 2026-12-17)

| Milestone | Pull request | Live status | What it delivers |
|---|---|---|---|
| **Foundation** | [garrytan/gbrain#11988](https://github.com/garrytan/gbrain/pull/11988) | **Merged** | Isolated `rust-next/` workspace, zero-IO domain types (`gbrain-next-domain`), fail-closed access control, linear-time secret redaction, canonical error mapping, and initial standalone CLI/MCP harness (`gbrain-next-standalone`). |
| **Persistent storage + crash simulator** | [garrytan/gbrain#12040](https://github.com/garrytan/gbrain/pull/12040) | **Merged** | Pure-Rust ACID embedded store on `redb 5.0.1` (`gbrain-next-storage`) with split metadata and LZ4-compressed section bodies, exclusive locking, Unix `0700`/`0600` hygiene, durability probes, and reopen checks, plus a deterministic seeded crash simulator (`gbrain-next-sim`). |
| **Streaming keyword index + ingestion** | [garrytan/gbrain#12070](https://github.com/garrytan/gbrain/pull/12070) | **Merged** | Pure-Rust Block-Max WAND BM25 lexical index (`gbrain-next-index`) with immutable CRC32C-verified segments, bounded-memory external-sort merging, multilingual Unicode/CJK tokenization, fail-closed ACL filtering, and deterministic Markdown/code directory ingestion. |
| **Embeddable facade, standalone CLI/MCP, PGLite migration & 5-axis ledger/scorecard** | [garrytan/gbrain#12087](https://github.com/garrytan/gbrain/pull/12087) | **Merged** | Public `gbrain-next` Rust library facade, expanded standalone CLI and keyless stdio MCP server with single-owner Unix socket forwarding, read-only PGLite migration (`migrate --from-pglite`) with SHA-256 source-tree verification and side-by-side `~/.gbrain-next` coexistence, and an offline 5-axis verification scorecard/ledger. |

### What remains before switching and retirement

**No cutover or retirement date is promised for PostgreSQL or PGLite, and `0` of their components are authorized for deletion today.** PostgreSQL and PGLite remain GBrain v1's supported production engines for live use and, during transition, for comparison, migration, and rollback until the native Rust engine satisfies **all seven independent evidence bars**:

1. **Fault injection:** Deterministic crash simulation, dropped/torn writes, page-cache `EIO`, and `SIGKILL` recovery across write and compaction boundaries.
2. **Concurrent and crash recovery:** Sustained multi-agent concurrency, reader/writer fairness, bounded compaction stalls under load, and clean post-crash reopen without lost acknowledgments.
3. **Backup and restore:** Encrypted clean-host disaster recovery, tested complete restore, controlled Markdown/Git import/export round-trips, and verified `fsync`/`F_FULLFSYNC` durability across Linux and macOS.
4. **Privacy and isolation:** Fail-closed ACL enforcement, multi-tenant/source scope isolation, withdrawal persistence on old snapshots, and ACL demotion invariance.
5. **Write-preserving rollback:** Verified rollback back to v1 engines that preserves writes made after migration.
6. **Replication and high availability (open prerequisite for PostgreSQL retirement):** Server and hosted replication and HA are not yet designed or proven and remain an explicit blocking prerequisite before retiring PostgreSQL on `server` and `hosted` deployments.
7. **Real-task evaluations and cross-platform delivery:** Integrated merged-tree CLI/MCP verification, end-to-end agent accuracy/recall/latency evaluations, and signed Linux/macOS release binaries with upgrade safety.

## Reconciled transitional retirement inventory

Every migration review must answer **"What existing complexity does this allow us to permanently delete?"** and credit only operational burden demonstrably eliminated without being recreated elsewhere. **Zero (`0`) components below are authorized for deletion today**; all remain live in GBrain v1 until their exit conditions and the seven independent evidence bars above are satisfied (measured baseline inventory, December 2026):

| Transitional component | Measured baseline scope | Role during transition | Explicit exit condition |
|---|---|---|---|
| **Transitional local engine** | `src/core/pglite-engine.ts` (`3,552` lines) and WASM runtime/mount shims | Local default engine, comparison baseline, migration source, and rollback target | Independent local parity, fault/crash, encrypted backup/restore, controlled Markdown/Git import, privacy, write-preserving rollback, Linux/macOS CI, and real-task local evidence |
| **Transitional server/hosted engine** | `src/core/postgres-engine.ts` (`3,917` lines), `pgvector`/pooler wiring, and Postgres operational runbooks | Server/hosted production engine, comparison baseline, migration source, and rollback target | All seven independent evidence axes at scale and hosted topologies, including **hosted replication and HA** (currently an open prerequisite) and write-preserving rollback |
| **SQL migrations & schema chain** | `354` migration files (`14,803` lines) + `src/schema.sql` (`4,067` lines) + `7` migration-runner/registry modules (`4,536` lines) | Sequential SQL DDL migration pipeline and schema projection guards for v1 SQL engines | Both PGLite and PostgreSQL retired, plus independent verification of strictly disposable, rebuildable Rust indexes |
| **Multi-engine dispatch glue** | `1,049` lines across `src/core/sql-engine-kind.ts`, `src/core/engine-factory.ts`, `src/core/engine-construct.ts`, and multi-engine branches in `src/core/engine-connect.ts` and `src/core/engine-open.ts` | Engine routing and dual-authority SQL reconciliation glue | Both SQL engines retired and active deployments past the verified rollback soak window |
| **Parity harness vs. retained behavioral oracle** | `test/engine-parity/` (`288` files, `36,690` lines) — **split on exit** (see below) | Cross-engine comparison during transition plus independent correctness regressions | **Retire ONLY** the comparison shims once permanent multi-engine parity exits; **permanently retain** the independent behavioral oracle and regression cases |

### Explicitly split: what retires vs. what stays in `test/engine-parity/`

Retiring permanent multi-engine parity **never** deletes behavioral correctness coverage:

- **Retirable on exit:** Multi-engine comparison runner shims and adapter glue that only exist to diff engines side-by-side.
- **Permanently retained against the sole native Rust engine:**
  - The **independent behavioral oracle** (`test/engine-parity/page-history-model.ts`, `scripts/persistence/model.ts`, and `scripts/persistence/shrink.ts`, containing zero production engine logic).
  - **Regression cases** covering page history, corrections, explicit deletions, withdrawal enforcement on old snapshots, ACL/privacy boundaries (including direct ACL/policy demotion from public-world visibility across pre-checkpoint WAL-tail and post-checkpoint states), and crash-recovery regressions.

### Transferred responsibilities (`0` deletion credit)

Retiring PostgreSQL and PGLite does **not** eliminate core database engineering — it **transfers** the following responsibilities into Rust, which receive **`0` deletion credit**:

- **WAL and crash recovery** (atomic manifests, durable commit protocol, `SIGKILL` recovery)
- **Transactional locking and concurrency** (reader/writer fairness, snapshot isolation, paced background compaction)
- **Backup/restore and `fsync` hygiene** (clean-host encrypted disaster recovery, `F_FULLFSYNC`/`fdatasync` verification, controlled Markdown/Git restore)
- **Hosted replication and high availability** (open prerequisite — not yet designed or proven, blocking PostgreSQL retirement on `server` and `hosted` deployments)

## Safety and quality guarantees

The `rust-next/` workspace enforces strict compile-time and runtime checks across every crate:

- **Zero unsafe Rust:** Workspace-wide `unsafe_code = "forbid"` in [`rust-next/Cargo.toml`](../../rust-next/Cargo.toml) (enforced via `#![forbid(unsafe_code)]`), alongside `clippy::all` and `clippy::pedantic` with `-D warnings`.
- **Deterministic crash simulation:** `gbrain-next-sim` runs seeded fault-injection scenarios (dropped unsynced writes, torn writes, subset persistence, page-cache `EIO` failures, mandatory negative controls) plus Linux `SIGKILL` recovery tests across five write boundaries.
- **Fail-closed privacy and isolation:** Compile-time `compile_fail` doctests reject swapped IDs, forged access tokens, or mixing local and remote scopes, and panics are isolated via `catch_unwind` with handle poisoning rather than aborting host processes.

## Reproducible benchmarks vs. production caveats

Local crate benchmarks and synthetic harnesses measure bounded scenarios; they are **not** production parity guarantees. Real-world latency, memory usage, and binary size depend on hardware, operating system, corpus size, concurrency, and query shape.

- **Reproduce `rust-next/` build, lints, tests, and simulator locally** (requires Rust `1.99+`; see [`rust-next/README.md`](../../rust-next/README.md) for current standalone commands):
  ```bash
  cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
  cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
  cargo test --manifest-path rust-next/Cargo.toml --workspace --locked
  cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked
  ```
- **Reproduce PostgreSQL 16 synthetic search-outcome baselines:** Run the isolated Docker PostgreSQL 16 harness in [`scripts/bench/search-outcome-baseline.ts`](../../scripts/bench/search-outcome-baseline.ts) (added in [#12012](https://github.com/garrytan/gbrain/pull/12012)) with `bun scripts/bench/search-outcome-baseline.ts --manage-docker` (requires Docker; see script header for corpus-size and output flags).
- **Inspect published retrieval and scaling benchmarks:** Full tables, build pins, confidence intervals, cost caveats, and where simpler setups still beat GBrain live in [docs/proof.md](../proof.md) and [garrytan/gbrain-evals](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks).

## How to contribute

Storage engines and privacy boundaries are core, security-sensitive areas. Before starting a large change or performance proposal:

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md), especially [Issue first: core and security-sensitive areas](../../CONTRIBUTING.md#issue-first-core-and-security-sensitive-areas) and [How an outside pull request is handled](../../CONTRIBUTING.md#how-an-outside-pull-request-is-handled).
2. Open a GitHub issue on [garrytan/gbrain/issues](https://github.com/garrytan/gbrain/issues) with a minimal reproduction, failing test case, or reproducible benchmark (or browse [`community-open` issues](https://github.com/garrytan/gbrain/issues?q=is%3Aissue%20is%3Aopen%20label%3Acommunity-open) and [open pull requests](https://github.com/garrytan/gbrain/pulls)).

## Related documents

- [README.md](../../README.md) — overview, quickstart, and supported engines
- [rust-next/README.md](../../rust-next/README.md) — GBrain v2 native Rust workspace architecture and local quickstart
- [docs/guides/recover-old-rust-brain.md](../guides/recover-old-rust-brain.md) — export a brain made on the retired first Rust engine
- [docs/ENGINES.md](../ENGINES.md) — current v1 PGLite and PostgreSQL + `pgvector` configuration, migration, and transitional status
- [docs/architecture/system-of-record.md](./system-of-record.md) — current v1 Markdown/DB contract and GBrain v2 single transactional authority target
- [docs/architecture/topologies.md](./topologies.md) — deployment shapes (`local`, `server`, `hosted`) across v1 and v2
- [docs/research/2026-12-18-single-host-rust-memory.md](../research/2026-12-18-single-host-rust-memory.md) — single-host Rust scaling hypothesis and open hosted replication/HA prerequisite
- [docs/research/2026-12-15-agent-native-rust-design.md](../research/2026-12-15-agent-native-rust-design.md) — historical two-direction research note (superseded 2026-12-17; updated for GBrain v2 on 2026-12-19)
- [CONTRIBUTING.md](../../CONTRIBUTING.md) — contribution workflow and issue-first guidelines
