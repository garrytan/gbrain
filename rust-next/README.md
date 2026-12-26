# gbrain-next — Native Rust Engine Foundation for GBrain v2 (In Development)

> **Status:** Active native Rust development inside an isolated Cargo workspace (`rust-next/`). **PostgreSQL and PGLite remain GBrain v1's supported production engines today** with zero live behavior or default changes, and **`0` existing components are authorized for deletion today** (see [README.md](../README.md)). For the GBrain v2 architectural north star, reconciled transitional retirement inventory, mandatory complexity-deletion review gate, why the PostgreSQL Rust accelerator was shelved, reproducible benchmark scopes, and how `rust-next/` differs from the first Rust engine, a retired Node-API addon, read the **[Rust Engine Roadmap](../docs/architecture/rust-roadmap.md)**.

`gbrain-next` is the clean-room, pure-Rust foundation for **GBrain v2: one native Rust engine everywhere** (`local`, `server`, and `hosted` — starting today as an embeddable library and single local executable over an owner-controlled directory with no database server, JavaScript runtime, or API key). Once independent evidence bars are satisfied across fault injection, concurrent/crash recovery, backup/restore, privacy, write-preserving rollback, hosted replication/HA, and real-task evaluations, GBrain v2 targets retiring **both PostgreSQL and PGLite** — permanent three-engine parity is **not** the destination, and PostgreSQL/PGLite stay supported during transition strictly for comparison, migration, and rollback with explicit exit conditions.

Design pillars enforced here (see the [reconciled transitional retirement inventory](../docs/architecture/rust-roadmap.md#reconciled-transitional-retirement-inventory)):

- **Single transactional authority (no blind port of dual authority):** Stable entity IDs across merges/renames, preserved explicit deletion and withdrawal intent, independently retryable facts applied exactly once, portable/editable Markdown and Git via controlled imports and tested complete restore, and strictly disposable, rebuildable indexes.
- **Mandatory complexity-deletion gate:** Every migration review must explicitly answer **"What existing complexity does this allow us to permanently delete?"**, counting complexity removed only when old operational burden is demonstrably eliminated without being recreated elsewhere (`0` deletion credit for transferred database responsibilities: WAL/crash recovery, transactional locking/concurrency, backup/restore `fsync` hygiene, and hosted replication/HA — hosted replication and HA remain open prerequisites before retiring PostgreSQL).
- **Retained verification oracle:** Retiring transitional three-engine comparison shims never deletes behavioral coverage — the independent behavioral oracle and regression cases (including ACL/demotion and crash-recovery regressions) stay permanently against the sole native Rust engine.

All crates live in this isolated workspace with zero changes to the production TypeScript runtime, PostgreSQL/PGLite engines, or the legacy `rust/` Node-API addon. Release binary size, compile time, cold startup, and memory footprint depend on target platform, Rust toolchain, and feature scope; reproduce local measurements on your machine using the commands below rather than extrapolating local harness timings to full production workloads.

On Linux `x86_64` with Rust `1.99.0`, the release binary compiles to **5.44 MiB** stripped (libc-only, zero Bun/Node/Tokio/NAPI dependencies), completes in-process cold first-use (`init -> put -> search -> close`) in **14.21 ms p50 / 21.81 ms p95** (1k run) and **12.62 ms p50 / 14.15 ms p95** (10k run), searches 10,000 pages in **0.18 ms warm p95**, and uses **8.21 MiB Linux PSS** at 1k pages (**26.33 MiB** at 10k pages; macOS PSS not measured on Linux).

## Workspace Architecture

To keep the surface small and verifiable, `rust-next/` intentionally excludes Node-API JavaScript glue, TypeScript bindings, and speculative multi-tenant server relaxation flags. Every crate enforces workspace-wide `unsafe_code = "forbid"` and `clippy::pedantic` with `-D warnings`.

[`swarmboard/`](swarmboard/README.md) is a separate program with its own lockfile: a board where coding agents hand each other jobs over MCP. It shares no code or data with the engine.

| Crate | Role | Direct External Deps |
|---|---|---|
| `crates/gbrain-next-domain` | Pure zero-IO domain types, fail-closed `CallerAccess` privacy lattice (compiler-checked and tested), single-owner memory rules (salience decay, supersession DAG, PostgreSQL-parity `pg_fact_normalize` / `pg_fact_normalize_v1` withdrawal fence, `NULL` valid-time handling, deterministic UTF-8 byte-order tie-breaking, Unicode NFKC alias normalization), multi-space `VectorSpace` (`1536` & `1024` dim), two-axis completeness + four-valued evidence predicates, canonical `error-registry.ts` error mapping, non-spoofable `AtomicU64` counters, neutralized agent-block markers in every error, and pinned `schemars` FNV-1a schema digest (`8c1b932886f69af4`) | `serde`, `serde_json`, `schemars`, `unicode-normalization` |
| `crates/gbrain-next` | Public embeddable Rust facade (`Brain::open`, `Brain::open_for_repair`, `Brain::close` / `CloseReceipt`, `OpenOptions`, `prelude`, `ScopedBrain`, `LocalHandle`, `RemoteHandle`, `Error` (`8 B`), `ErrorFix`) unifying `gbrain-next-storage` + `gbrain-next-index` with explicit `local()` / `remote(CallerAccess)` / `remote_anonymous()` trust scopes, `remember`/`forget` memory verbs with persistent withdrawal/purge enforcement (`fact_withdrawn` / `rust_fact_purged`), post-`wlock` compaction modes (`CompactionMode`) + `index_status()`, `search`, idempotent `put_page`/`edit_page`/`delete_page`, read-only snapshot concurrency, and lossless Markdown export | `gbrain-next-domain`, `gbrain-next-storage`, `gbrain-next-index`, `redb`, `rustix`, `sha2`, `serde`, `serde_json`, `unicode-normalization` |
| `crates/gbrain-next-standalone` | Zero-Bun standalone Rust library (`StandaloneKernel`), native CLI (`gbrain-next`, with embedded build git SHA in `--version`, `index compact [--full] [--storage]`, `index status`, `--compaction-mode` / `--compact-deadline-ms`, missing-store `doctor` check + `doctor --selftest`), keyless MCP stdio server (`serve`, defaulting to `background` compaction, exposing `serverInfo.build_sha`, `MEMORY_VERBS v1` `remember`/`forget`/`recall`/`entity` + core tools, and keyless `hybrid` fallback notices) with `.gbrain-owner.sock` Unix-socket forwarding (downgrade-only `ceiling: "remote"` and `binary_version` check), side-by-side `setup claude-code|codex`, read-only `migrate --from-pglite`, offline 5-axis `bench ledger`, plus preserved `abi-info` / `serve-stdio` (`StdioRpcServer`, immutably bound to `HandleTrustCeiling::RemoteOnly`) / `execute` commands with `catch_unwind` panic isolation, kernel handle poisoning, single-`InFlightGuard` admission, and neutralized agent-block markers | `gbrain-next`, `gbrain-next-domain`, `gbrain-next-storage`, `gbrain-next-index`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-storage` | Persistent pure-Rust embedded ACID storage on `redb 5.0.1`: split `PAGE_META` / LZ4-compressed section `PAGE_BODIES` (zero decompression on metadata scans, single-section long-document hydration), `O(unique policies)` `POLICY_SETS` + `SLUG_INDEX` prefix exclusion + fail-closed `CallerAccess` and dedicated owner/private-fact access enforcement, visibility-free hash-only `FACT_WITHDRAWALS` & `FACT_PURGES` tables (with one-time legacy backfill preserving `STORE_FORMAT_VERSION = 1`), Unix `0700`/`0600` store permissions, bounded `WriteOverlay` (64 ops / 16 MiB) + atomic same-transaction `IDEMPOTENCY_KEYS` + `INDEX_LOG`, UTF-8 byte-order sorting, Unicode alias collision detection, two-axis completeness, format-v1 guard, exclusive `flock` owner lock, open-time durability probe (`F_FULLFSYNC`/`fdatasync`, explicit `Barrier` stamps `durable: false`), reopen verification barrier, and library-safe `fsyncgate` handle poisoning (zero `std::process::exit`) | `gbrain-next-domain`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-sim` | Deterministic seeded crash simulator (`SimDisk`, `SimRng`, `check_recovery`) implementing `redb::StorageBackend` + `StorageHooks` with `DropUnsynced` / `TearLast` / `Subset` crash modes, shared-page-cache `fsyncgate` `EIO` modeling + page-cache eviction verification, mandatory negative controls, and real Linux `SIGKILL` 5-boundary recovery verification | `gbrain-next-storage`, `redb 5.0.1` |
| `crates/gbrain-next-index` | Pure-Rust zero-unsafe streaming Block-Max WAND BM25 lexical index (immutable `GBBM2502` segments, 12 MiB external-sort k-way merge `SegmentBuilder`, 64-shard segment page cache, lazy per-block CRC32C via `FileExt::read_exact_at`, atomic `CURRENT` pointer + offline `verify_integrity`), unified epoch `SnapshotBundle` with 256-slot `Arc`-bucketed persistent delta overlay, bounded seqlock pinning & post-`wlock` watermarked compaction (`defer` / `inline` / `background` / `manual`) with atomic `0600` `.gbrain-index-status.json` telemetry, fail-closed ACL filtering + static public-world remote IDF (preventing private-corpus term-frequency leaks), corrupt-segment recovery, 4-signal bounded keyless RRF, multilingual NFC/CJK/Korean tokenizer, and deterministic Markdown/code directory ingestion (section slicing, UTF-8 byte order, Unicode alias normalization, `## Facts` prose fencing, withdrawal/purge enforcement, and per-batch compaction) | `gbrain-next-domain`, `gbrain-next-storage`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json`, `unicode-normalization` |

## Local Quickstart

Requires Rust `1.99+` (`edition = "2024"`, `unsafe_code = "forbid"`).

```bash
# 1. Verify formatting, clippy (-D warnings), unit/integration tests, and compile_fail doctests
cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path rust-next/Cargo.toml --workspace --locked

# 2. Build the stripped native release binary
cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked

# 3. Initialize a local brain, write & search a page, and inspect diagnostics
BRAIN=/tmp/my-brain-next
./rust-next/target/release/gbrain-next init --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next put hello --brain "$BRAIN" --title "Hello" --body "# Hello\n\nZero-Bun Rust memory." --json
./rust-next/target/release/gbrain-next search "Zero-Bun" --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next doctor --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next index status --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next index compact --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next errors --json

# 4. Run the keyless MCP stdio server (holds the brain owner lock & serves .gbrain-owner.sock)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' \
  | ./rust-next/target/release/gbrain-next serve --brain "$BRAIN"

# 5. Run the offline 5-axis verification ledger (1k or 10k pages; zero external API calls)
./rust-next/target/release/gbrain-next bench ledger --tier 1k --json

# 6. Inspect ABI metadata, pinned schema digest, and standalone RPC harness
./rust-next/target/release/gbrain-next abi-info --json
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"shutdown","params":{}}\n' \
  | ./rust-next/target/release/gbrain-next serve-stdio
```

## Coexistence Matrix (`gbrain` Bun/PGLite vs `gbrain-next` Rust)

`gbrain-next` installs and runs strictly side-by-side with the existing `gbrain` CLI without mutating `~/.gbrain` or overriding the default `gbrain` MCP server unless explicitly requested with consent:

| Surface | Existing `gbrain` (Bun / PGLite / Postgres) | Standalone `gbrain-next` (Zero-Bun Rust) |
|---|---|---|
| Binary | `gbrain` | `gbrain-next` |
| Default brain directory | `~/.gbrain` | `~/.gbrain-next` (override via `--brain` or `GBRAIN_NEXT_DIR`) |
| Default MCP server key | `gbrain` | `gbrain-next` (`gbrain-next setup claude-code` or `codex`) |
| Taking over `gbrain` key | n/a | Refused with exit code `3` unless `--name gbrain --confirm-takeover` is explicitly passed (`--takeover` or `~/.gbrain` without `--confirm-takeover` also exits `3`) |
| PGLite migration | Source directory (read-only) | `gbrain-next migrate --from-pglite <DIR> --brain <OUT>` — verifies source SHA-256 tree digest before & after, preserves ACLs/links/facts |
| Multi-session MCP | Separate process per client | First `gbrain-next serve` owns the exclusive lock & exposes `0600` `.gbrain-owner.sock`; secondary `serve` sessions forward over UDS with downgrade-only `ceiling: "remote"` and `binary_version` matching |

## Say to your agent

- "Set up `gbrain-next` side-by-side for Claude Code without touching `~/.gbrain`." (`gbrain-next setup claude-code`)
- "Migrate my exported GBrain folder into `~/.gbrain-next` read-only and verify 100% parity." (`gbrain-next migrate --from-pglite <export-dir> --brain ~/.gbrain-next --json`)
- "Remember on `people/alice-example` that she leads embedded storage, then recall it." (`gbrain-next remember --entity alice-example ...` / MCP `remember` + `recall`)

## Embedding `gbrain-next` in Rust

```rust,no_run
use gbrain_next::{Brain, OpenOptions, PutPageRequest};
use gbrain_next_domain::{PageSlug, SourceNamespace};
use gbrain_next_index::SearchRequest;

let brain = Brain::open("/tmp/my-brain-next", OpenOptions::default())?;
let local = brain.local();
let src = SourceNamespace::new("notes")?;
let slug = PageSlug::new("intro")?;
local.put_page(PutPageRequest::new(src, slug, "Intro", "# Intro\n\nEmbedded Rust."))?;

// Untrusted / agent callers always execute through an explicit fail-closed remote scope:
let remote = brain.remote_anonymous();
let hits = remote.search(&SearchRequest::new("Embedded Rust", 10))?;
# Ok::<(), gbrain_next::Error>(())
```

## Operator Error Codes & Exit Statuses

Run `gbrain-next errors` (or `gbrain-next errors <CODE>` / `--json`) to inspect every canonical error code, retryability flag, and exit code aligned with `src/core/error-registry.ts`:

- `0` — success
- `1` — runtime, lookup, permission, capability, withdrawn/purged fact, lock, missing/corrupt store, or poisoned handle (`not_found`, `permission_denied`, `engine_capability_missing`, `fact_withdrawn`, `rust_fact_purged`, `owner_unavailable`, `rust_store_unreadable` `store_missing`, `rust_next_store_corrupt`, `rust_next_kernel_poisoned`)
- `2` — invalid arguments, unknown flag/command, or idempotency conflict (`invalid_params`)
- `3` — explicit human consent required (`confirmation_required`: e.g. `delete --purge` without `--confirm-purge`, `setup --takeover` without `--confirm-takeover`, or `rust_store_unreadable` `durability_unsupported`)
- `124` — operation timed out (`timeout`)
- `130` — interrupted (`cancelled`)

Notices & runtime flags:
- **Durability:** passing `--durability barrier` prints `[gbrain notice] durability=barrier (durable=false)` on stderr and stamps `"durable": false` on receipts. `--durability full` / `--durability full-sync` (`F_FULLFSYNC` / `fdatasync`) is the default.
- **Compaction & diagnostics:** control index compaction with `--compaction-mode defer|inline|background|manual` (`GBRAIN_NEXT_COMPACTION_MODE`; `serve` defaults to `background`, one-shot CLI commands default to `inline`) and `--compact-deadline-ms <MS>` (`GBRAIN_NEXT_INLINE_COMPACT_DEADLINE_MS`). Run `gbrain-next index compact [--full] [--storage]` for manual/repair compaction and `gbrain-next index status` to inspect `.gbrain-index-status.json`. `gbrain-next doctor` fails closed with `rust_store_unreadable` (`store_missing`) on an uninitialized path; use `gbrain-next doctor --selftest` to validate the local binary without a store.
- **Keyless hybrid fallback & build SHA:** requesting `--match hybrid` (CLI) or `match: "hybrid"` (MCP `search`/`query`/`recall`) serves BM25 lexical search with a visible `[gbrain degraded: keyless_hybrid_bm25_fallback]` notice (stderr + JSON `degraded` on CLI; `_meta.degraded` and notice text block on MCP). `gbrain-next --version` and MCP `initialize` `serverInfo.build_sha` report the embedded git build SHA (`GBRAIN_NEXT_GIT_SHA`).

## Contract Invariants Enforced

1. **Fail-Closed `CallerAccess` Lattice:** Remote privacy and member-access restrictions are unconditionally enforced without operator relaxation hatches; omitted `remote` and `exclude_private` default to `true`; unknown or unexpected wire fields fail deserialization via `#[serde(deny_unknown_fields)]`; single-caller `identity` strictly rejects multiple `member:` principals (no OR-union); group-only and unbound identities always clear `lineage` and private grants; remote `owner: true` always requires an explicit `remote_policy` matching `owner_member` and `audience: None`; `labelled_only` hides unlabelled pages and is refused on `owner`; `PolicySetTable` handles arbitrary principal counts (>64 tested) and enforces dedicated `allows_fact` (`owner` or `private_fact_sources` only, never `private_readable_sources`); `RemoteOnly` handles refuse `TrustedLocal` and client-supplied `caller_access` (requiring explicit host-bound `execute_with_bound_caller`) with `permission_denied`; remote hidden point-gets return byte-identical `not_found`, and remote `ExhaustiveSetQuery` probes with any zero-visible-row requested source collapse to opaque `PolicyFailClosed` (zero hidden-vs-absent-vs-deleted oracle).
2. **Compile-Time Unrepresentable Invalid States:** Twelve `rustc compile_fail` doctests prove swapping `PageId`/`ChunkId`, forging `TxToken`/`LocalAuthority`/`AccessScope`/`ExactCount`, passing `LocalScope` into `RemoteExecutionGuard`, mutating validated `CallerAccess`, reading raw `ScopedView` records, or calling local-only `export_dir`/`commit_batch` on `RemoteHandle` fail to compile.
3. **Canonical Error Registry Mapping:** Matches `src/core/error-registry.ts` (`timeout` = exit `124`, `invalid_params` = exit `2`, `owner_unavailable(outcome_unknown)` = class `unavailable` + `retryable: false`, separate `rust_next_store_corrupt`).
4. **Two-Axis Completeness, Four-Valued Predicates & Hidden-Fact Supersession:** Separates `structured_index_complete` from `originating_corpus_complete`, keeps `MissingEvidence` and `Conflicting` distinct from `ExplicitlyFalsified`, separates proved `ExactZero` from `Unknown`, tracks per-source universe coverage before skipping soft-deleted rows (catching partial multi-source `UnindexedSource` locally without false alarms on all-deleted indexed sources), and enforces a no-existence-oracle supersession contract (authorized tips traverse hidden intermediates to retire obsolete visible ancestors, while unauthorized hidden tips do not suppress visible facts).
5. **Panic Isolation, Single-Guard Admission & Inert Errors:** `catch_unwind` isolates panics without aborting the process, publishes `poison_correlation_id` before poisoning the kernel handle (`rust_next_kernel_poisoned`) until closed/reopened, shares one `InFlightGuard` across `execute_json` admission and dispatch (preventing `OwnerUnavailable(NotSent)` with `engine_executed: true`), and strips control characters, soft hyphens, and invisible Unicode format characters from error text, so that nothing quoted in it can open or close an agent block. An error repeats what it was given; the program holds no key or password of its own.

## Related Documents

- [Rust Engine Roadmap](../docs/architecture/rust-roadmap.md) — GBrain v2 single native Rust engine north star, complexity-deletion gate, reconciled transitional retirement inventory, and remaining evidence bars
- [Pluggable Engine Architecture](../docs/ENGINES.md) — live v1 PGLite and PostgreSQL configuration, migration, and transitional status
- [README.md](../README.md) — supported v1 PGLite and PostgreSQL quickstart
- [Recover a brain of the first Rust engine](../docs/guides/recover-old-rust-brain.md) — that engine is retired; its source is kept under the tag `archive/legacy-rust-engine`
- [CONTRIBUTING.md](../CONTRIBUTING.md) — how to file issues and contribute
