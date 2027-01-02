# Agent-native Rust design: recover guarantees from Postgres before choosing mechanisms

> **Architectural direction update (2026-12-19):** **GBrain v2** builds on the conclusion below with a single architectural north star: **one native Rust engine everywhere** (`local`, `server`, and `hosted` — one local executable and owner-controlled directory for local users), retiring **both PostgreSQL and PGLite** once all seven independent evidence bars are satisfied (fault injection, concurrent/crash, backup/restore, privacy, write-preserving rollback, replication/HA, and real-task evaluations). During transition, PostgreSQL and PGLite remain supported strictly for **comparison, migration, and rollback** with explicit exit conditions — permanent three-engine parity is not the destination, **live v1 defaults stay unchanged today, and `0` components are authorized for deletion**. GBrain v2 adopts a **single transactional authority** (no blind port of dual authority: stable entity IDs across merges/renames, preserved explicit deletion intent, independently retryable facts applied exactly once, portable/editable Markdown and Git via controlled imports and tested complete restore, and strictly disposable rebuildable indexes). Every migration review must explicitly answer **"What existing complexity does this allow us to permanently delete?"**, crediting deletion only when old operational burden is demonstrably eliminated without being recreated elsewhere (`0` deletion credit for database responsibilities transferred into Rust; hosted replication and HA remain open prerequisites before retiring PostgreSQL). The 4-step subsystem review standard and six negative-knowledge invariants below remain active engineering standards; see the **[Rust engine roadmap](../architecture/rust-roadmap.md)** for the reconciled transitional retirement inventory.
>
> **Superseded status update (2026-12-17):** The two-direction review below has concluded. **Direction A (the PostgreSQL Rust accelerator) is permanently shelved** because native PostgreSQL 16 + `pgvector` (`halfvec`, date-filtered and streaming visibility-filtered vector queries, and the zero-Rust skinny `chunk_fts` keyword projection) beat a Postgres-attached Rust sidecar on operational complexity versus end-to-end benefit. **Direction B (the native Rust engine, now in [`rust-next/stage1-integrated/`](../../rust-next/stage1-integrated/)) is the active Rust direction**, while PostgreSQL and PGLite remain GBrain's supported production engines. For current milestone status, reproducible benchmark scopes, and remaining work, see the **[Rust engine roadmap](../architecture/rust-roadmap.md)**. The original 2026-12-15 research note is preserved intact below for historical context.

> **Status:** Active architectural hypothesis — **NOT proven parity or a replacement mandate** · **Date:** 2026-12-15

- **PostgreSQL and PGLite remain GBrain's authoritative engines today.** The optional Rust engine ([rust/README.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/README.md)) is experimental and off by default, and there is **no mandate to use Rust** wherever a simpler PostgreSQL/PGLite, TypeScript/Bun, or zero-LLM baseline matches it.
- **Recover guarantees before choosing mechanisms.** Rather than mirroring PostgreSQL table-by-table or port-for-port, study why PostgreSQL provides each correctness, privacy, durability, or recovery guarantee, distill the agent-level invariant GBrain actually needs, and express the smallest idiomatic Rust abstraction that preserves it — backed by a failing-without-it test.
- **Parity tests can pass while silently producing wrong or empty answers.** Every evaluation must enforce positive controls, verified engine invocation, deterministic byte-order tie-breaking across locales, pre-match Unicode alias normalization, atomic batch checkpoints, and integrated merged-tree parity separate from unit-only store tests.

## Question

When exploring native Rust components for agent memory, how should GBrain choose between narrow index acceleration over authoritative PostgreSQL/PGLite versus a scoped pure-Rust embedded engine — and what review standards and failure-mode invariants prevent silent parity illusions or unnecessary complexity?

## Prior belief and confidence

- **Prior belief:** Separating **discovery**, **identity**, **evidence-backed predicates**, **deterministic set operations**, and **rendering** produces cleaner invariants regardless of implementation language. For local embedded workloads, a small idiomatic Rust engine or narrow index accelerator *may* remove PGLite's single-writer/WASM overhead without replicating PostgreSQL's full SQL surface.
- **Confidence:** High on pipeline separation and the parity-test failure modes documented below; explicitly **uncertain** (must be measured against strong baselines, not assumed) on whether Rust outperforms PostgreSQL/PGLite + TypeScript/Bun on end-to-end agent accuracy, tail latency, or operational simplicity.

## What would disprove it

1. A well-indexed PostgreSQL/PGLite + TypeScript/Bun implementation matching Rust on correctness, concurrency, latency, and cost across 10k–100k+ record corpora and multi-agent workloads.
2. A Rust prototype passing isolated `cargo test` unit suites while failing integrated merged-tree parity, durability under fault injection, or cross-domain transfer — or introducing maintenance/build overhead disproportionate to any measured gain.

## Tested revision, method, and strongest baseline

- **Tested revision:** Architectural hypothesis anchored to `v0.60.851.0` and existing public repo design/audit documents ([rust/README.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/README.md), [docs/designs/RUST_STORE_CRATE_BOUNDARIES.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md), [internal/docs/research/rust-test-audit.md](../../internal/docs/research/rust-test-audit.md), [internal/docs/research/RUST_BEYOND_ENGINE.md](../../internal/docs/research/RUST_BEYOND_ENGINE.md), [internal/docs/research/rust-engine/multi-user-prior-art.md](../../internal/docs/research/rust-engine/multi-user-prior-art.md)).
- **Strongest baseline:** Authoritative PostgreSQL + pgvector and local PGLite engines executing equivalent TypeScript/Bun code in `src/core/`, plus ordinary keyword/hybrid search controls where simpler queries already suffice.
- **Method — Two clean-room Rust directions under architectural review (neither committed):**
  - **Direction A (rebuildable narrow accelerator):** A narrow, rebuildable Rust retrieval/index accelerator layered over authoritative PostgreSQL/PGLite with zero SQL rewrites and clean fallback to the authoritative engine.
  - **Direction B (scoped pure-Rust embedded engine):** A strictly scoped pure-Rust embedded agent memory engine evaluated against explicit falsification criteria, crash-recovery tests, and integrated parity gates.
- **Mandatory 4-step subsystem review standard:** Before choosing or shipping any Rust mechanism for a subsystem, document:
  1. **Failure history PostgreSQL solved** (crash recovery, isolation, lock contention, collation, visibility/ACL confinement).
  2. **Agent-level invariant GBrain actually needs** (semantic guarantee, not every SQL quirk or legacy wire detail).
  3. **Smallest idiomatic Rust abstraction** that preserves that invariant.
  4. **Failing-without-it test** that fails red when the guarantee is removed and passes green only when enforced.
- **First cross-record research slice (proposed 5-stage pipeline):**
  1. **Discovery:** Universe definition and coverage proof (explicitly separating complete vs incomplete scans).
  2. **Identity:** Pre-match Unicode alias discovery and canonical ID binding without false merges.
  3. **Predicates:** Fail-closed storage-boundary scope/ACL enforcement + `as-of` user corrections + four-valued evidence predicates (explicit positive, explicit negative, missing/unrecorded, contradictory).
  4. **Set operations:** Deterministic joins and fanout deduplication.
  5. **Rendering:** Per-item grounded evidence and honest completeness (preserving long-document section matching from [#10505](https://github.com/garrytan/gbrain/pull/10505) / [gbrain-evals#653](https://github.com/garrytan/gbrain-evals/pull/653)).
- **Three-part comparison matrix (required before any adoption claim):**
  1. Candidate vs released GBrain and cheap ordinary-tool controls.
  2. Rust candidate vs an equivalent TypeScript/Bun implementation over PostgreSQL/PGLite.
  3. Transfer to unseen domains and independently authored prose (an isolated sandbox win never counts as an integrated product claim).

## Observed result

- **New Rust directions (Direction A and Direction B):** *Not yet measured — active architectural hypothesis only.*
- **Verified public repo evidence shaping this hypothesis:**
  - **Don't move code outside storage without proof ([internal/docs/research/RUST_BEYOND_ENGINE.md](../../internal/docs/research/RUST_BEYOND_ENGINE.md), Nov 23, 2026):** PGLite accounted for 63–81% of CPU on measured PGLite paths, while Bun's bytecode build alone cut cold Postgres `get` from `0.65 s` to `0.09 s`; nothing beyond the storage engine justified moving to Rust.
  - **Why parity suites can give false green signals ([internal/docs/research/rust-test-audit.md](../../internal/docs/research/rust-test-audit.md), Nov 20, 2026):** Mutation audit on `rust-engine/main@0ce95bbf7f` caught 23 of 29 reachable injected bugs (79%), and documented how parity runs pass silently when adapter stubs return constant empty arrays on empty fixtures, when typed refusals short-circuit before running the target method, or when normalized/masked timestamps hide regressions.
  - **Embedded concurrency prior art ([internal/docs/research/rust-engine/multi-user-prior-art.md](../../internal/docs/research/rust-engine/multi-user-prior-art.md), Nov 16, 2026):** Evaluated optimistic serializable transactions and ordered batch commits over embedded KV engines (with `redb` leading the initial bake-off) to replace PGLite-style whole-brain locking without pulling in a Rust Postgres rewrite.

### Mandatory negative-knowledge test invariants

The six invariants below combine publicly audited parity defects with proposed test contracts that every future storage or cross-record prototype must pass before claiming parity:

1. **Empty answers can fake parity — assert positive controls and actual engine calls (verified failure class in [rust-test-audit.md](../../internal/docs/research/rust-test-audit.md), Issue 4):** Two engines both returning `[]` or short-circuiting on a refusal look "equal." Every positive read test must seed qualifying fixtures, assert specific non-empty expected records, and prove the target engine implementation actually executed (never an unimplemented stub or silent empty fallback).
2. **Deterministic timestamp tie ordering across locales (verified byte-order test pattern in [rust/crates/gbrain-store/tests/withdrawal_discovery.rs](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/crates/gbrain-store/tests/withdrawal_discovery.rs) + proposed timestamp-tie invariant):** Linguistic collations such as ICU `en_US` ignore or reorder punctuation (e.g., `_` vs alphanumeric characters) relative to raw byte order. Tie-breaking on equal timestamps or secondary sort keys must specify and test deterministic byte/codepoint ordering across host locales.
3. **Unicode alias normalization before matching (shared normalizer in [src/core/search/alias-normalize.ts](../../src/core/search/alias-normalize.ts) + proposed pre-match invariant):** Normalize entity aliases and query strings with one shared Unicode NFKC + case-fold + whitespace-collapse pipeline *before* alias discovery, indexing, and join matching so full-width, composed/decomposed, or accented names never silently diverge between write and read paths.
4. **Interrupted enumeration must never checkpoint partial coverage (proposed test invariant):** Simulate an interrupted multi-batch enumeration (for example, a 101-mention page crossing a batch boundary where an intermediate batch fails and a later retry succeeds) and assert that no partial coverage watermark or `complete: true` flag is persisted until the full enumeration commits cleanly.
5. **Integrated merged-tree parity over unit-only store tests (verified gap in [rust-test-audit.md](../../internal/docs/research/rust-test-audit.md) + proposed release gate):** Green unit tests inside `rust/crates/gbrain-store` do **not** prove integrated parity across N-API codecs, TypeScript wrappers, ACL/source confinement, CLI/MCP output shaping, or real PostgreSQL/PGLite fixtures. Keep isolated store tests strictly separate from integrated merged-tree parity evidence.
6. **Honest semantics and cross-domain transfer (proposed evaluation invariants):** Keep missing evidence distinct from explicit negation and unknown coverage distinct from exact zero; require transfer to unrelated synthetic schemas and independent prose so benchmark-specific shortcuts are rejected.

## Limitations

- **Hypothesis and invariants, not a benchmarked implementation:** Neither Direction A nor Direction B has an integrated cross-record evaluation yet.
- **Current Rust engine scope:** Per [rust/README.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/README.md) and [docs/designs/RUST_STORE_CRATE_BOUNDARIES.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md), the optional Rust engine remains experimental, off by default, refuses unimplemented `BrainEngine` members with `engine_capability_missing`, and `gbrain-store` is still one crate awaiting its post-landing boundary split.
- **Several invariants are proposed contracts:** Interrupted 101-mention partial-batch recovery, full locale-matrix timestamp tie tests, and the three-part Rust vs TS/Bun vs ordinary-tool comparison matrix are proposed test requirements rather than currently passing CI suites.

## Resulting product decision

- **Keep PostgreSQL and PGLite authoritative.** Do not flip defaults, do not revive a broad table-by-table Postgres port, and do not assume Rust beats simpler SQL or TypeScript/Bun solutions.
- **Gate any Rust proposal on the 4-step review, three-part comparison, and all six negative-knowledge test invariants** before promoting code from an isolated research slice into the production engine path.

## Evidence that would reverse that decision

- **To adopt Direction A (narrow accelerator) or Direction B (embedded engine):** Reproducible integrated merged-tree parity and crash-recovery tests passing all six invariants, paired with end-to-end benchmarks showing clear accuracy, latency, or multi-agent concurrency wins over the strongest PostgreSQL/PGLite + TypeScript/Bun baseline across multiple domains, with zero regression on existing suites (including [#10505](https://github.com/garrytan/gbrain/pull/10505) long-document section matching).
- **To shelve a Rust direction:** Evidence that Direction A or Direction B adds build/maintenance complexity without beating PostgreSQL/PGLite + TypeScript/Bun on any target workload, or fails integrated parity/durability under fault injection.

## Reproducer

- **Current experimental Rust addon & smoke checks:** [rust/README.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/README.md) (`bun run rust:build` and `bun rust/smoke/run.ts`).
- **Referenced public audits and live code contracts:**
  - [internal/docs/research/rust-test-audit.md](../../internal/docs/research/rust-test-audit.md)
  - [internal/docs/research/RUST_BEYOND_ENGINE.md](../../internal/docs/research/RUST_BEYOND_ENGINE.md)
  - [internal/docs/research/rust-engine/multi-user-prior-art.md](../../internal/docs/research/rust-engine/multi-user-prior-art.md)
  - [docs/designs/RUST_STORE_CRATE_BOUNDARIES.md](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md)
  - [src/core/search/alias-normalize.ts](../../src/core/search/alias-normalize.ts)
  - [rust/crates/gbrain-store/tests/withdrawal_discovery.rs](https://github.com/garrytan/gbrain/blob/archive/legacy-rust-engine/rust/crates/gbrain-store/tests/withdrawal_discovery.rs)

## Supersedes and next test

- **Supersedes:** None (initial entry; builds on [internal/docs/research/rust-test-audit.md](../../internal/docs/research/rust-test-audit.md) and [internal/docs/research/RUST_BEYOND_ENGINE.md](../../internal/docs/research/RUST_BEYOND_ENGINE.md)).
- **Next test:** Apply the 4-step subsystem review and all six negative-knowledge invariants to the first schema-agnostic cross-record research slice, comparing an equivalent TypeScript/Bun implementation on PostgreSQL/PGLite against any narrow Rust prototype before choosing Direction A, Direction B, or staying pure PG/PGLite + TS/Bun.
