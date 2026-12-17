# Rust Engine Roadmap

> GBrain runs on PostgreSQL or PGLite today. Both remain supported. We’re building a standalone Rust engine so you can embed memory in an app or run it as one executable. The goal is local keyword search without a database server, JavaScript runtime or API key.

## What to install and use today

Do not switch a production brain to either Rust directory yet. Both production engines remain fully supported:

- **Local single-user brain (default, zero keys):** Install GBrain with Bun or the signed release binary ([README quickstart](../../README.md#install), [docs/INSTALL.md](../INSTALL.md)) and run `gbrain setup claude-code` (or `gbrain setup codex` / `gbrain init --pglite --no-embedding`). This uses **PGLite** (embedded PostgreSQL via WebAssembly) with no database server and no API key required for local keyword and graph search.
- **Large or shared brain (10K+ pages, >200K chunks, concurrent agents, or team permissions):** Use **PostgreSQL + `pgvector`** (`gbrain init --prefer-postgres`; see [PostgresEngine setup](../ENGINES.md#postgresengine) and [move from PGLite to Postgres](../guides/move-to-postgres.md)).

## Three distinct Rust tracks

GBrain's repository contains two separate Rust workspaces and a concluded research decision about a PostgreSQL accelerator. They are not the same project:

| Track | Location | Status | Purpose |
|---|---|---|---|
| **Legacy Node-API addon** | [`rust/`](../../rust/README.md) | Experimental, off by default | Earlier `napi-rs` addon loaded by Bun behind `engine: 'rust'` and shadow mode. Requires the Bun runtime and refuses unimplemented `BrainEngine` methods with `engine_capability_missing`. |
| **PostgreSQL Rust accelerator** | Shelved ([research note](../research/2026-12-15-agent-native-rust-design.md)) | **Permanently shelved** | Evaluated layering a rebuildable Rust search sidecar beside PostgreSQL. Shelved because native PostgreSQL 16 + `pgvector` and SQL lexical tuning beat a sidecar on operational complexity versus end-to-end benefit. |
| **Standalone Rust engine** | [`rust-next/`](../../rust-next/README.md) | **Active development** | Clean-room, pure-Rust embedded library and single native executable for local keyword search with no database server, JavaScript runtime, or API key. |

### Why the PostgreSQL Rust accelerator was shelved

We evaluated adding a rebuildable Rust search accelerator alongside PostgreSQL (documented in the [2026-12-15 architecture note](../research/2026-12-15-agent-native-rust-design.md)). This was an engineering decision on operational complexity versus end-to-end benefit, rather than a head-to-head benchmark against a deployed sidecar: native PostgreSQL + `pgvector` SQL and planner improvements addressed our real production bottlenecks inside PostgreSQL itself without adding a second sync pipeline, sidecar daemon, or split failure domain:

- **Native PostgreSQL + `pgvector` (`halfvec`) and vector query-plan tuning:** In our November 2026 scaling benchmark on PostgreSQL 15–18 with `pgvector` (≥375,000 chunks / ~50,000 pages), disabling `enable_material` for date-filtered vector search achieved `0.742×` pooled warm latency across all 1,118 warm cells (`0.11×` median p50 on the 69 improving untrusted cells) while restoring 1%-date top-20 recall from 60%–72% to 100%, with trusted queries neutral at `1.00×` and the rule kept off on 75,000-chunk brains where 20%–50% filters slow up to `2.3×` ([full benchmark scope and caveats](../proof.md#9-date-filtered-vector-search-at-scale-375000-chunks--50000-pages)). Separate December 2026 streaming vector search work ([#12049](https://github.com/garrytan/gbrain/pull/12049)) stops broad visibility-filtered queries from materializing wide candidate chunks before filtering, eliminating two-second speculative statement timeouts.
- **Zero-Rust SQL lexical tuning:** Adding a PostgreSQL-only skinny keyword projection table (`chunk_fts`) with a single composite partial GIN index (`idx_chunk_fts_l8b`) and lock-free online backfill ([#12055](https://github.com/garrytan/gbrain/pull/12055)) keeps keyword search from pulling multi-kilobyte `content_chunks` TOAST rows off disk, with a configuration toggle (`search.use_chunk_fts`) for immediate rollback. (Production latency numbers for `halfvec` and `chunk_fts` are workload-dependent and have not yet been published as a standalone comparative benchmark.)
- **Focus Rust where it removes real runtime overhead:** For local single-user setups, embedded WASM PGLite plus a JavaScript runtime carries startup, packaging, and single-writer overhead that SQL tuning on a remote PostgreSQL server does not solve. Building a standalone pure-Rust engine targets that local embedded gap directly instead of duplicating PostgreSQL's server-side search stack.

### What the standalone `rust-next/` effort is building

[`rust-next/`](../../rust-next/README.md) is an isolated Cargo workspace building a pure-Rust memory engine that works in two ways:

1. **Embeddable Rust library:** Applications can open a local brain in-process without starting a database server or bundling a JavaScript runtime.
2. **Single native executable:** A self-contained CLI and local stdio MCP server for keyless local keyword search and Markdown/code indexing, with zero Bun, Node.js, database server, or API key dependencies.

Keeping `rust-next/` isolated from `src/` and legacy `rust/` ensures that current PostgreSQL, PGLite, and CLI users are completely unaffected while the standalone engine is built and verified.

## Milestone status (verified 2026-12-17)

| Milestone | Pull request | Live status | What it delivers |
|---|---|---|---|
| **Foundation** | [garrytan/gbrain#11988](https://github.com/garrytan/gbrain/pull/11988) | **Merged** | Isolated `rust-next/` workspace, zero-IO domain types (`gbrain-next-domain`), fail-closed access control, linear-time secret redaction, canonical error mapping, and initial standalone CLI/MCP harness (`gbrain-next-standalone`). |
| **Persistent storage + crash simulator** | [garrytan/gbrain#12040](https://github.com/garrytan/gbrain/pull/12040) | **Merged** | Pure-Rust ACID embedded store on `redb 5.0.1` (`gbrain-next-storage`) with split metadata and LZ4-compressed section bodies, exclusive locking, Unix `0700`/`0600` hygiene, durability probes, and reopen checks, plus a deterministic seeded crash simulator (`gbrain-next-sim`). |
| **Streaming keyword index + ingestion** | [garrytan/gbrain#12070](https://github.com/garrytan/gbrain/pull/12070) | **Merged** | Pure-Rust Block-Max WAND BM25 lexical index (`gbrain-next-index`) with immutable CRC32C-verified segments, bounded-memory external-sort merging, multilingual Unicode/CJK tokenization, fail-closed ACL filtering, and deterministic Markdown/code directory ingestion. |
| **Embeddable facade, standalone CLI/MCP, PGLite migration & 5-axis ledger/scorecard** | [garrytan/gbrain#12087](https://github.com/garrytan/gbrain/pull/12087) | **Open (in review)** | Public `gbrain-next` Rust library facade, expanded standalone CLI and keyless stdio MCP server with single-owner Unix socket forwarding, read-only PGLite migration (`migrate --from-pglite`) with SHA-256 source-tree verification and side-by-side `~/.gbrain-next` coexistence, and an offline 5-axis verification scorecard/ledger. |

### What remains before switching

**No cutover date is promised.** PostgreSQL and PGLite remain the supported default engines until the standalone Rust engine proves itself end to end. Remaining work before recommending a switch includes:

1. **Landing the facade, standalone CLI/MCP, and read-only PGLite migration** currently in review in [garrytan/gbrain#12087](https://github.com/garrytan/gbrain/pull/12087).
2. **Integrated merged-tree parity verification** comparing the standalone binary and library directly against released PGLite and PostgreSQL behavior across real CLI/MCP surfaces, access-control boundaries, and long-document section delivery — not just isolated crate unit tests.
3. **Cross-platform CI, packaging, and signed release binaries** (Linux and macOS release workflows, upgrade safety, and real-corpus soak testing).
4. **Clear boundaries for out-of-scope workloads:** Even after local keyless keyword search matures in `rust-next/`, PostgreSQL + `pgvector` remains the recommended engine for multi-user teams, row-level security, and large vector/hybrid deployments.

## Safety and quality guarantees

The `rust-next/` workspace enforces strict compile-time and runtime checks across every crate:

- **Zero unsafe Rust:** Workspace-wide `unsafe_code = "forbid"` in [`rust-next/Cargo.toml`](../../rust-next/Cargo.toml) (enforced via `#![forbid(unsafe_code)]`), alongside `clippy::all` and `clippy::pedantic` with `-D warnings`.
- **Deterministic crash simulation:** `gbrain-next-sim` runs seeded fault-injection scenarios (dropped unsynced writes, torn writes, subset persistence, page-cache `EIO` failures, mandatory negative controls) plus Linux `SIGKILL` recovery tests across five write boundaries.
- **Fail-closed privacy and isolation:** Compile-time `compile_fail` doctests reject swapped IDs, forged access tokens, or mixing local and remote scopes; panics are isolated via `catch_unwind` with handle poisoning rather than aborting host processes; and secret redaction runs in guaranteed linear time.

## Reproducible benchmarks vs. production caveats

Local crate benchmarks and synthetic harnesses measure bounded scenarios; they are **not** production parity guarantees. Real-world latency, memory usage, and binary size depend on hardware, operating system, corpus size, concurrency, and query shape.

- **Reproduce `rust-next/` build, lints, tests, and simulator locally** (requires Rust `1.99+`; see [`rust-next/README.md`](../../rust-next/README.md) for current foundation commands):
  ```bash
  cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
  cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
  cargo test --manifest-path rust-next/Cargo.toml --workspace --locked
  cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked
  ```
- **Reproduce PostgreSQL 16 synthetic search-outcome baselines:** Run the isolated Docker PostgreSQL 16 harness in [`scripts/bench/search-outcome-baseline.ts`](../../scripts/bench/search-outcome-baseline.ts) (added in [#12012](https://github.com/garrytan/gbrain/pull/12012)) with `bun scripts/bench/search-outcome-baseline.ts --manage-docker` (requires Docker; see script header for corpus-size and output flags).
- **Inspect published retrieval and scaling benchmarks:** Full tables, build pins, confidence intervals, cost caveats, and where simpler setups still beat GBrain live in [docs/proof.md](../proof.md) and [garrytan/gbrain-evals](https://github.com/garrytan/gbrain-evals/tree/main/docs/benchmarks).
- **Reproduce legacy `rust/` addon smoke and simulation checks:** See [`rust/README.md`](../../rust/README.md) (`bun run rust:build`, `bun rust/smoke/run.ts`, and `cargo test -p gbrain-store --test sim`).

## How to contribute

Storage engines and privacy boundaries are core, security-sensitive areas. Before starting a large change or performance proposal:

1. Read [CONTRIBUTING.md](../../CONTRIBUTING.md), especially [Issue first: core and security-sensitive areas](../../CONTRIBUTING.md#issue-first-core-and-security-sensitive-areas) and [How an outside pull request is handled](../../CONTRIBUTING.md#how-an-outside-pull-request-is-handled).
2. Open a GitHub issue on [garrytan/gbrain/issues](https://github.com/garrytan/gbrain/issues) with a minimal reproduction, failing test case, or reproducible benchmark (or browse [`community-open` issues](https://github.com/garrytan/gbrain/issues?q=is%3Aissue%20is%3Aopen%20label%3Acommunity-open) and [open pull requests](https://github.com/garrytan/gbrain/pulls)).

## Related documents

- [README.md](../../README.md) — overview, quickstart, and supported engines
- [rust-next/README.md](../../rust-next/README.md) — standalone pure-Rust workspace architecture and local quickstart
- [rust/README.md](../../rust/README.md) — legacy experimental Node-API addon (off by default)
- [docs/ENGINES.md](../ENGINES.md) — PGLite and PostgreSQL + `pgvector` configuration and migration
- [docs/research/2026-12-15-agent-native-rust-design.md](../research/2026-12-15-agent-native-rust-design.md) — historical two-direction research note (superseded 2026-12-17)
- [CONTRIBUTING.md](../../CONTRIBUTING.md) — contribution workflow and issue-first guidelines
