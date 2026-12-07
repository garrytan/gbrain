# 01. Plan of record: the gbrain Rust engine

Part of the cross-model review packet. Companion file: `02-parts-and-crate-plan.md`.

## 0. How to read this file

- Every link is a permalink at a pinned SHA. Short names used below:

| Name | SHA | Commit date (UTC) |
|---|---|---|
| master | `f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088` | Mon Dec 7, 2026 00:22 |
| rust-engine/main ("main") | `c75cce9076c3f7904c038c7b87e30f9d8023a921` | Sun Dec 6, 2026 13:43 |
| rust-engine/parts-manifest | `ef590240a55d8abcdb16f7232a79f8d053306472` | Mon Dec 7, 2026 00:41 |

- Master is the plan of record. Where main differs, I say so and link main. Main is a large integration branch: it has 6,602 commits that master lacks, and master has 14 that main lacks. The merge-base is `af096d47f4` (Dec 6, 09:16 UTC).
- "As I read it" marks my inference. Everything else is quoted or counted from the file.
- Line numbers are for the file at the SHA named in the link. Today is Dec 6, 2026 (PST); the master tip is dated Dec 7 UTC.
- "The owner" is the repository owner. "alice-example" stands for any other contributor. Ember is the bot that works on the Rust engine. GBrain Minder is the landing bot.

## 1. Where the plan lives (path move)

PR #11000 (Dec 3, 2026, commit `7a0556e7eb`, "Move internal working artifacts out of docs/...") moved the plan from `docs/designs/` to `internal/docs/designs/`. As I read it, any older reference to `docs/designs/RUST_ENGINE.md`, `docs/designs/rust-engine/...` or `docs/research/...` is stale. The master copy of RUST_ENGINE.md still contains many of those old paths (section 8).

| Document | Lines (master) | Master link | On main |
|---|---:|---|---|
| Plan: RUST_ENGINE.md | 925 | [link](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md) | [differs: +175/-59](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE.md) |
| Interfaces: RUST_ENGINE_INTERFACES.md | 2242 | [link](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md) | [differs: +2/-2](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE_INTERFACES.md) |
| Research index | 31 | [link](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/README.md) | identical |
| Beyond-engine research | 280 | [link](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/research/RUST_BEYOND_ENGINE.md) | identical |
| Crate boundaries (see file 02) | 1167 | [link](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md) | identical |

Notes:
- RUST_STORE_CRATE_BOUNDARIES.md is still under `docs/designs/`, not `internal/`. That is the one design doc in this set that did not move.
- Other files in `internal/docs/designs/rust-engine/` at master: [status.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/status.md) (generated), [status-inputs.json](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/status-inputs.json), [thesis.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/thesis.md), [multi-user-server.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/multi-user-server.md), [physical-copy-drill.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/physical-copy-drill.md), [review-record.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/review-record.md).

## 2. Architecture (RUST_ENGINE.md)

Source: [RUST_ENGINE.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md), sections "Architecture" (line 79) to "Engine selection" (line 220).

- The Rust engine is a third `BrainEngine` implementation, next to `PGLiteEngine` and `PostgresEngine`. The TypeScript class is `RustEngine` in `src/core/rust-engine.ts`.
- It loads in process as a napi-rs addon (`gbrain_engine.node`, built from `rust/`) through `process.dlopen`. The path comes from `GBRAIN_RUST_ENGINE_ADDON` or `<gbrain home>/engines/rust/<engine_build>/<target>.node`.
- It is selected only by `engine: "rust"` in config. It is default off.
- Everything above the engine stays TypeScript: CLI, MCP, operations, hybrid fusion, chunking, embedding, the persistence protocol and the error contract.
- A separate sidecar process was considered and rejected. Option B (accelerator), option C (SQL shim) and option C' (native Postgres) are rejected or deferred ("Options considered", line 309).

| Piece | What the plan says |
|---|---|
| Crates (lines 99-111) | `gbrain-store`, `gbrain-text`, `gbrain-trgm`, `gbrain-vector`, `gbrain-graph`, `gbrain-domain`, `gbrain-napi` (the only crate that knows JavaScript). Other dirs: `rust/bench/`, `rust/catalog/relations.json`, `rust/fixtures/`, `rust/scripts/`. |
| Storage | One key-value store (redb or bundled SQLite, chosen by the bake-off), a tantivy-like text index with `ts_rank` compatibility, an ANN index plus an exact SIMD scan, and `gbrain-trgm` to mimic `pg_trgm`. |
| Process model (line 176) | One owner process per brain directory, with an owner socket, a kernel lock and IPC. D20 says no PGLite-style locking. |
| Track 1 | Typed methods only. `executeRaw` is refused with `engine_capability_missing`, reason `raw_sql` (D18). Gating is in `src/core/engine-capabilities.ts`; every member is classified in `src/core/rust-engine/members.ts`. |
| Track 2 | Move about 5,324 raw-SQL lines in 1,174 files (re-measured at `9f1d54232d`) behind typed engine methods. A shrink-only ratchet enforces it (D6). |
| Multi-user | D19: a multi-user Rust server is the end state, phases M1 to M5, each needing the owner's yes. |

Reality check at master, as I read it: the repo has only `gbrain-napi`, `gbrain-sim` and `gbrain-store` under `rust/crates/` (checked with `git ls-tree` at master and at main). The five other crates in the layout (`gbrain-text`, `gbrain-trgm`, `gbrain-vector`, `gbrain-graph`, `gbrain-domain`) do not exist at either SHA. `gbrain-store` alone is 538 files and about 270,000 lines at master. File 02 covers the plan to split it.

## 3. Phases and PRs

Source: "Phases" ([line 370](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L370)) and "PR sequence" ([line 445](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L445)).

| Phase | What it is | Notes |
|---|---|---|
| 0 | Research maps | Done. Twelve maps (section 5). |
| 1 | Toolchain and CI | Effort budget: 8 calendar weeks or 25 merged PRs ([line 379](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L379)). |
| 2 | Storage, ANN and text bake-off | 2 days under D21. |
| 3 | Parity oracle | |
| 4 | Engine seam | PRs 4 to 9. Checkpoint C1 follows. |
| 5 | Core storage domains | PRs 10 to 14b. |
| 6 | Search parity | PRs 15 to 17. Gate E1. |
| 7 | Write path and owner model | PRs 18 to 20. Gate E2. |
| 8 | Preview | Gate E3. |
| S, S-swap | Shadow mode (PRs S1 to S4), then the swap (S5) | See section 4. |
| 9 | Full parity | Gate E4. |
| 10 | PGLite deprecation | 12 entry criteria ([lines 428-443](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L428)). |
| M1 to M5 | Multi-user server | Each needs the owner's yes. |

- The PR table runs 1 to 25, S1 to S5 and T1 to T14. Workstreams are W1 to W8.
- The parts plan in file 02 is the working breakdown of "Rust parts 5 to 9" that lands the code. Its numbering (5.1a, 6.1 and so on) is not the same numbering as the PR table here. As I read it, the two are not cross-referenced in either file; see section 8.

Schedule ("Dec 1 schedule", [lines 346-368](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L346)) at master versus main:

| Milestone | Master | Main (D25/D26) |
|---|---|---|
| Plan lands | Nov 17 | same |
| Store picked | Nov 19 | same |
| Core reads pass parity | Nov 24 | same |
| Shadow mode on the owner's brain | Nov 26 | Nov 26, shadow release is report-only |
| First `engine-bench` numbers | Nov 30 | parity suite Dec 1 |
| Opt-in swap | Dec 1 | Dec 3, with a 2-day shadow minimum until the end of Dec 13 PST (D26, ruling B1) |

On main, the owner's managed brain gets no swap (D25), and managed-mode support is estimated at about 8 to 12 weeks, "not started". See [main RUST_ENGINE.md](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE.md).

## 4. Gates

### 4.1 Parity

- Rust arm of the unit and parity suites: `GBRAIN_TEST_BACKEND=rust` plus the list `test/rust-unit-arms.txt`. Accepted divergences live in `test/rust-expected-divergence/`.
- CLI/JSON, MCP and markdown output must be byte-identical.

### 4.2 Eval gates ("Eval gates", [line 504](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L504))

| Gate | Phase | What it measures |
|---|---|---|
| E1 | 6 | LongMemEval `_s` plus categories 13, 13b, 10, 12, 7. Recall@5 at least both the PGLite and Postgres values. |
| E2 | 7 | Categories 1+2, 3, 4, 24, type accuracy, and memory-verb conformance 24 of 24. |
| E3 | 8 | Category 22 (zero leaks), 19, 27, 23. |
| E4 | 9 | Full parity set. |

- D24 defines "equal or better": the 95% paired lower bound of the recall difference must be at least -delta, with delta = 0.018 at N = 470.
- On main, a "Minder's ruling GBRA-108" line repeats this bound for the engine-bench gate.

### 4.3 Performance

- D17 bar: equal or better than Postgres (pgvector HNSW) and PGLite on every metric. D23 later changed this: the performance bar gates only turning Rust on by default. Rust merges to master when it works and stays default off.
- The "Proposed targets" ([line 536](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L536)) are marked as proposals "confirmed or corrected by the bake-off". As I read it, they are unmeasured on master.

### 4.4 Shadow mode and swap ([line 598](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L598))

- Shadow mode is a supervised child process: a follower plus a reconcile pass. Rows are classified as match, stale, diverged, privacy_diverged and others. The report says READY or NOT READY.
- Swap readiness has 11 criteria ([lines 667-682](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L667)). Criterion 1 is 14 days of shadowing; the override at [line 672](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L672) cuts it to 2 days for the owner's own brain.
- Swap steps: recovery checkpoint, write fence, drain plus digest, atomic switch. Then a reverse shadow, failback and recovery points.

### 4.5 PGLite deprecation

- 12 entry criteria ([lines 428-443](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L428)). Criterion 9 asks for four weeks of daily use on real brains.

## 5. Interfaces document (RUST_ENGINE_INTERFACES.md)

Source: [RUST_ENGINE_INTERFACES.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md) (2242 lines). Line 3: "Status: frozen for the parallel build toward 1x parity".

- It is a family-by-family build plan: family files per layer, shared files no family edits, and frozen contracts (errors, key layout, row encoding, timestamps, text order, scores).
- Six work groups: page_ops; extraction and aliases; page_body; memory records; takes and salience; graph and search reads. A "core hooks" table lists what each hook does. Persistence, jobs and trust are families.
- Estimates are "judgments... not measurements" ([line 2204](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md#L2204)).
- Main changes two lines only (+2/-2). One is that "asks Ember first" ([line 341](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md#L341)) becomes "asks the trunk lead first".

## 6. Research maps

Index: [research/README.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/README.md). Precedence note in the index: the maps' wider-rewrite passages are history, and the approved plan governs. The maps are pinned to gbrain `36bd05806a` and gbrain-evals `9ecc5b20`, 763 commits behind master (`git rev-list --count 36bd05806a..master`).

| Map | One-line summary |
|---|---|
| [01 engine-interface](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/01-engine-interface.md) | The `BrainEngine` seam, `engine-sql`, and how much raw SQL bypasses the interface. |
| [02 schema](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/02-schema.md) | `src/schema.sql` table by table: indexes, triggers, RLS, migration-created tables, graduation inventory. |
| [03 search-pipeline](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/03-search-pipeline.md) | Retrieval and ranking end to end: arms, fusion, boosts, filters, and the Postgres features each piece needs. |
| [04 ingest-chunk-embed](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/04-ingest-chunk-embed.md) | The write path: parse, chunk, embed, store, and the triggers that fire on write. |
| [05 cli-mcp-surface](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/05-cli-mcp-surface.md) | The agent-facing surface: operations, CLI verbs, MCP surfaces, scopes, exit codes. |
| [06 graph-and-knowledge](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/06-graph-and-knowledge.md) | Links and graph traversal, entities, facts, takes, timeline. |
| [07 jobs-and-cycles](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/07-jobs-and-cycles.md) | The Minions job queue, autopilot, cycle phases. |
| [08 concurrency-and-persistence](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/08-concurrency-and-persistence.md) | Locking, persistence ownership, the multi-process model. |
| [09 access-and-security](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/09-access-and-security.md) | Trust boundary, credentials, per-member access, and DB-enforced invariants that must move into Rust code. |
| [10 tests](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/10-tests.md) | TypeScript test suites as a parity oracle, and a `GBRAIN_BIN` harness proposal. |
| [11 gbrain-evals](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/11-gbrain-evals.md) | gbrain-evals as a parity oracle (history only; out of date). |
| [12 perf-and-operations](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/research/12-perf-and-operations.md) | Performance, scale and operations: sizing, budgets, install and upgrade paths. |

I took each summary from the index description. I did not re-verify the map contents against code.

## 7. RUST_BEYOND_ENGINE.md (research only)

Source: [RUST_BEYOND_ENGINE.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/research/RUST_BEYOND_ENGINE.md). Dated 2026-11-23, measured on master `13812b7780` (v0.60.766.0).

- The database takes 63 to 81 percent of CPU on PGLite paths. The biggest non-engine cost is the 0.5 s bundle parse. Bun `--bytecode` cuts `gbrain get` from 0.65 s to 0.09 s on Postgres, and grows the binary from 216 MB to 290 MB.
- Recommendation: keep the CLI, MCP, operations and doctor in TypeScript. Fix the CJK mention-matcher boundaries (`hasHangulMatchBoundary`, `hasKatakanaMatchBoundary`; 3.7 s of 17.8 s) in TypeScript now.
- Rust is a "later" candidate for the mention/link scanner and sync preparation inside the Rust write path.
- It cites a Rust vector scan at 337 ms against Postgres HNSW at 55 ms for 10k pages, taken from a gbrain-evals draft PR.
- The Rust engine itself was not measured on that machine (no toolchain there).
- Its "Proposed edits to the plan of record" are not clearly applied. At master, RUST_ENGINE.md does list "cold open to first `get`" as a metric ([line 533](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L533)), but I found no reference to RUST_BEYOND_ENGINE in the plan, so I read the other proposals as not applied.
- It cites `docs/contracts/public-surface.json`, which I did not check.

## 8. Status claims, with dates

| Claim | Where | Date | Check |
|---|---|---|---|
| "Status: design only, no production change." | [RUST_ENGINE.md line 3](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L3) | approved 2026-11-16 | Contradicted by the doc's own "As built" passages (lines 178, 180, 226, 264, 279, 595) and by status.md. |
| 291 of 588 members served (49.5%) | [status.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/rust-engine/status.md) | "as of 2026-12-03" | Master. Hand-kept rows are Dec 3; counts come from the generating tree. |
| 2609 of 2627 members served (99.3%), 17 refuse | [status.md on main](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/rust-engine/status.md) | "as of 2026-12-04" | The denominator moved from 588 to 2627. I found no explanation. Treat as unexplained. |
| Parts landed: part 1 of 9 is #10877, merged 2026-12-02; parts 2 to 4 are #10934, open | status.md (master) | Dec 3 | Superseded by file 02, which cuts 12 merged PRs. |
| Eval gate: E1, E2, E3 all FAIL | status.md (master) | eval file dated 2026-11-27, v0.60.777.0 | Rust answered 0 of 470 LongMemEval questions because every call refused `readManagedModeRows`, and passed 0 of 24 memory-verb cases. |
| Must-fix before any opt-in swap: vector search memory on ties, page-body purge memory | status.md (master) | Dec 3 | Matches MF-1 and MF-2 in file 02. Not repro-ed. |
| 116 open review findings on #10934 | status.md (master) | Dec 3 | #10934 has since been re-cut in the parts plan. |

## 9. Measured performance (main only)

Master has no measured results. Main adds a "Measured losses" section ([line 562 on main](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE.md#L562)). It is the only measured performance data in the plan:

| Metric | Rust | PGLite |
|---|---|---|
| `put_page` p50 | 40.4 ms | 28.0 ms |
| Hybrid search p50 | 152 ms | 88 ms |
| `list_pages` p50 | 36 ms | 2 ms (1.4 ms after keyed lookups, not re-measured) |
| Single-client reads per second | 25 | 35 |
| Writes per second at 1, 4, 16 clients | 22.6, 36.5, 38.6 | 51, 56, 56 |
| Multi-user mode | not measured | n/a |

The section heading on main reads "pending keyword records + store format 14, single writer", so the numbers are for a store state that is not final. Run on an 8 vCPU machine at 10,000 pages, N = 3. As I read it, N = 3 and 10,000 pages are small compared with the gate's own scales (200k and 1M chunks, [line 522](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L522)).

The "Open before `rust` can be selected" table ([lines 825-861](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L825)) has 19 rows:
- Row 4: keyword search at 50k pages and 200k chunks has p50 about 7,000 ms against a bound of p50 under 100 ms. Every member misses it, so "rust stays unselectable until the inverted index lands".
- Row 6: durable import costs 53 ms per page and grows.
- Rows 7 to 10: privacy parity cases are missing.
- Rows 11 to 19: "not reproduced yet".

Main also adds a "Named permanent losses" table (6 parity cases that only raw SQL can pass), a `serialized_transactions` capability note, and the statement that `doctor --fix` rebuilding derived indexes is "not built yet", so the failure drill does not run.

## 10. Stale, contradictory or unmeasured: file:line list

All at master unless marked.

### 10.1 Contradictions

| # | Location | Problem |
|---|---|---|
| 1 | [RUST_ENGINE.md:3](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L3) | "design only, no production change" versus the "As built" passages and the 291-of-588 status. |
| 2 | [RUST_ENGINE.md:8](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L8) | First goal "due 2026-12-01 (D21)". Today is Dec 6. On main it is amended by D25. |
| 3 | [RUST_ENGINE.md:672](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L672) | Cites "ruling B1", "ruling A1" and a 2026-12-08 date, but master has no D25 or D26 to hold those rulings. |
| 4 | [RUST_ENGINE.md:875 on main](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE.md#L875) | D26 heading says "5-day shadow until the end of Dec 8 PST". The schedule ([line 387](https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/designs/RUST_ENGINE.md#L387)) and criterion 1 say 2 days until Dec 13. |
| 5 | [RUST_ENGINE.md:783](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L783) | D12 is listed after D16. Ordering is odd; harmless but confusing. |
| 6 | D17 versus main's "Measured losses" | D17 says "equal or better on every axis"; measurements show losses on 5 axes. D23 makes this a default-on gate only, so it does not block the opt-in swap. |
| 7 | status.md on main | Denominator 588 became 2627 with no explanation. |

### 10.2 Stale dates

- [RUST_ENGINE.md:634](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L634): "ruling or fix by 6 PM PST Fri Dec 4". Past.
- [RUST_ENGINE.md:639](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L639): "driver change lands (due Fri Dec 4)". Past.
- [RUST_ENGINE_INTERFACES.md:2186](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md#L2186): "About 54 days of family work are open, against about 9 or 10 working days until Dec 1". Dec 1 has passed.
- [RUST_ENGINE.md:4](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L4): citations are pinned to master `9f1d54232d` (v0.60.733.0); the research maps are pinned to `36bd05806a`. Both are far behind the current tip.
- [RUST_ENGINE.md:346-368](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L346): the Dec 1 schedule is superseded on main.

### 10.3 Dead or moved paths

| Location | Reference | Problem |
|---|---|---|
| [RUST_ENGINE.md:4](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L4) | `docs/designs/rust-engine/research/01-engine-interface.md` | Old path. |
| [RUST_ENGINE.md:39](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L39) | `docs/research/pglite-persistence-throughput-2026-09-29.md` | Old path. |
| [RUST_ENGINE.md:293](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L293) | `docs/designs/engine-graduation-spike.md` | Old path. |
| [RUST_ENGINE.md:376](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L376) | `docs/designs/rust-engine/research/` | Old path. |
| [RUST_ENGINE.md:381](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L381) | `docs/designs/rust-engine/bakeoff.md` | File does not exist at any pinned SHA. |
| [RUST_ENGINE.md:440](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L440) | `docs/designs/rust-engine/preview-log.md` (also `shadow-log.md`) | Files do not exist at any pinned SHA. |
| [RUST_ENGINE.md:595](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L595) | `physical-copy-drill.md` | Real file is under `internal/docs/designs/rust-engine/`. |
| [RUST_ENGINE.md:796](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L796) | `docs/research/rust-engine/multi-user-prior-art.md` | Old path. |
| [INTERFACES:4](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md#L4) | `../../rust/README.md` | Resolves to `internal/rust/README.md`; the real file is `rust/README.md`. |
| [INTERFACES:1622](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE_INTERFACES.md#L1622) | `docs/research/rust-cli-contract-map.md` | Old path. |

The research index link `../../RUST_ENGINE.md` is correct at its new location.

### 10.4 Unmeasured

- Performance "Proposed targets" ([line 536](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L536)) and the shadow sampling defaults (`shadow.read_sample` 0.1, `shadow.write_sample` 0.05, [lines 646 and 651](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/internal/docs/designs/RUST_ENGINE.md#L646)) are marked [proposed]. Open question 4 (guard test) is also marked [proposed].
- Open-before-selectable rows 11 to 19 are "not reproduced yet".
- Multi-user mode performance is "not measured" on main.
- The effort estimates in the interfaces doc are "judgments... not measurements".
- Managed-mode support (8 to 12 weeks) is "not started" on main.
- The RUST_BEYOND_ENGINE vector-scan comparison (337 ms versus 55 ms) is second-hand, from a draft PR.

## 11. Questions for the reviewer

1. Is the master copy of RUST_ENGINE.md meant to stay behind main for D25, D26 and the "Measured losses" section until main lands, or should master carry them now? As I read it, master currently cites rulings it does not record.
2. The status line "design only" and the 291-of-588 status cannot both be true. Which one governs?
3. The two plan documents use different numbering (PR 1 to 25, S1 to S5, T1 to T14 here; cut ids 5.1a to 9.4 in file 02). Is there a mapping between them? I found none.
4. The gate set (E1 to E3) shows FAIL in the latest eval file on master (Nov 27). Is there a newer run that I could not see at these SHAs?
