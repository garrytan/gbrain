# gbrain-next (Direction B — Zero-Bun Rust Facade, Standalone CLI/MCP, Persistent Storage & Streaming BM25)

Clean-room, zero-Bun Rust embedded memory engine and standalone binary for **Direction B** inside an isolated Cargo workspace (`rust-next/`). Compiles cleanly in ~15.5 s (`--release`), ships as a **5.22 MiB** stripped libc-only native binary (target `<= 8 MiB`, hard cap `<= 25 MB`) with zero Bun/Node/Tokio/NAPI runtime overhead, completes cold first-use (`init -> put -> search -> exit`) in **25.67 ms p50 / 26.91 ms p95** (1k) / **18.36 ms p50 / 21.02 ms p95** (10k), searches 10,000 pages in **0.08 ms warm p95**, and uses **7.95 MiB Linux PSS** at 1k pages (**27.19 MiB** at 10k pages; macOS PSS not measured on Linux).

## Architecture (M0 Scope & Subtraction Discipline)

Per `RUST-280467` (Garry Tan approvals `2026-12-15T17:53:35Z`, `2026-12-15T19:44:40Z`, and `2026-12-16T05:11:37Z` "Simplify, then ship"), M0 intentionally **subtracts** Node-API (`gbrain-next-napi`), TypeScript glue (`src/core/rust-next/`), and speculative multi-tenant server policy hatches (`RemotePrivacy::RelaxedByOperator`, `ForcedByGrant`, `RemotePolicy.privacy_relaxed`, `RemotePolicy.schema_version`, `RemotePolicy.restricted`, `ServesPolicy`/`ServesSource`, `strict_scoped_privacy`, `hide_private`, `owner_reads`, `actor`/`AttestedActor`, `audience_kind_members`), keeping **strictly zero edits outside `rust-next/`** (no `.github/`, `scripts/`, `src/`, `test/`, or `package.json` changes; macOS CI wiring is tracked separately with `GBRA-108`).

| Crate | Role | Direct External Deps |
|---|---|---|
| `crates/gbrain-next-domain` | Pure zero-IO domain types, simplified fail-closed `CallerAccess` privacy lattice (every remaining field compiler-checked and tested), single-owner memory rules (TIM-37, salience decay, supersession DAG, withdrawal fence, `NULL` valid-time, `W32` byte ties, `W186` Unicode alias normalization), multi-space `VectorSpace` (`1536` & `1024` dim), two-axis completeness + four-valued predicates (`KNOWLEDGE-280647 v1` / `HARN-1`), canonical `error-registry.ts` error mapping, non-spoofable `AtomicU64` counters (`W1`), unified normalize-first O(N) secret redaction, and `schemars` canonical FNV-1a digest (`b2072920647301d3`) | `serde`, `serde_json`, `schemars`, `unicode-normalization` |
| `crates/gbrain-next` | Public embeddable Rust facade (`Brain::open`, `OpenOptions`, `ScopedBrain`, `LocalHandle`, `RemoteHandle`, `Error` (`8 B`), `ErrorFix`) unifying `gbrain-next-storage` + `gbrain-next-index` with explicit `local()` / `remote(CallerAccess)` / `remote_anonymous()` trust scopes, `MEMORY_VERBS v1` (`remember`/`forget`/`recall`/`entity`), idempotent `put`/`edit`/`delete`, read-only snapshot concurrency, and Markdown export | `gbrain-next-domain`, `gbrain-next-storage`, `gbrain-next-index`, `redb`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-standalone` | Zero-Bun native `gbrain-next` CLI, keyless MCP stdio server (`serve`) with `.gbrain-owner.sock` UDS forwarding (downgrade-only `ceiling: "remote"` + `binary_version` check), side-by-side `setup claude-code|codex`, read-only `migrate --from-pglite`, `$0` offline 5-axis `bench ledger`, plus preserved M0 `abi-info` / `serve-stdio` / `execute` commands | `gbrain-next`, `gbrain-next-domain`, `gbrain-next-storage`, `gbrain-next-index`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-storage` | Persistent pure-Rust embedded ACID storage on `redb 5.0.1`: split `PAGE_META` / section-compressed `PAGE_BODIES` (`lz4_flex`, zero decompression on metadata scans, single-section `H4` hydration), `O(unique policies)` `POLICY_SETS` + `SLUG_INDEX` prefix exclusion + simplified fail-closed `CallerAccess` + `GBRA-575` fact gate, Unix `0700`/`0600` store hygiene, bounded `WriteOverlay` (64 ops / 16 MiB) + atomic same-tx `IDEMPOTENCY_KEYS` + `INDEX_LOG`, `W32` UTF-8 byte order, `W186` Unicode alias collision detection, `W34` + Axis-2 two-axis completeness, format-v1 fence, exclusive `flock` owner lock, open-time durability probe (`F_FULLFSYNC`/`fdatasync`, explicit `Barrier` stamps `durable: false`), `d33` reopen verification barrier, and library-safe `fsyncgate` handle poisoning (zero `std::process::exit`) | `gbrain-next-domain`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-sim` | Deterministic seeded crash simulator (`SimDisk`, `SimRng`, `check_recovery`) implementing `redb::StorageBackend` + `StorageHooks` with `DropUnsynced` / `TearLast` / `Subset` crash modes, shared-page-cache `fsyncgate` `EIO` modeling + `d33` eviction verification, mandatory negative controls, and real Linux `SIGKILL` 5-boundary verification | `gbrain-next-storage`, `redb 5.0.1` |
| `crates/gbrain-next-index` | Pure-Rust zero-unsafe streaming Block-Max WAND BM25 lexical index (`GBBM2502` immutable segment, 12 MiB external-sort k-way merge `SegmentBuilder`, lazy per-block CRC32C via `FileExt::read_exact_at`, atomic `CURRENT` + offline `verify_integrity`), unified epoch `SnapshotBundle` with bounded seqlock pinning & watermarked compaction, fail-closed ACL + static public-world remote IDF (`a11 F1`), corrupt-segment recovery (`a9 F6`), 4-signal bounded keyless RRF, multilingual NFC/CJK/Korean tokenizer, and deterministic Markdown/code directory ingestion (`H4`, `W32`, `W34`, `W186`, `## Facts` prose fence) | `gbrain-next-domain`, `gbrain-next-storage`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json`, `unicode-normalization` |

## Quickstart (< 3 Minutes Clone-to-Green)

Requires Rust `1.99+` (`edition = "2024"`, `unsafe_code = "forbid"`).

```bash
# 1. Verify formatting, clippy (-D warnings), unit/integration tests, and 12 compile_fail doctests
cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path rust-next/Cargo.toml --workspace --locked

# 2. Build the stripped native release binary (~5.22 MiB, libc-only)
cargo build --manifest-path rust-next/Cargo.toml --release --locked --bin gbrain-next

# 3. Initialize a local brain, write & search a page, and inspect diagnostics
BRAIN=/tmp/my-brain-next
./rust-next/target/release/gbrain-next init --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next put hello --brain "$BRAIN" --title "Hello" --body "# Hello\n\nZero-Bun Rust memory." --json
./rust-next/target/release/gbrain-next search "Zero-Bun" --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next doctor --brain "$BRAIN" --json
./rust-next/target/release/gbrain-next errors --json

# 4. Run the keyless MCP stdio server (holds the brain owner lock & serves .gbrain-owner.sock)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' \
  | ./rust-next/target/release/gbrain-next serve --brain "$BRAIN"

# 5. Run the $0 offline 5-axis GBEV-316 verification ledger (1k or 10k pages)
./rust-next/target/release/gbrain-next bench ledger --tier 1k --json
```

## Coexistence Matrix (`gbrain` Bun/PGLite vs `gbrain-next` Rust)

`gbrain-next` installs and runs strictly side-by-side with the existing `gbrain` CLI without mutating `~/.gbrain` or overriding the default `gbrain` MCP server unless explicitly requested with consent:

| Surface | Existing `gbrain` (Bun / PGLite / Postgres) | Standalone `gbrain-next` (Zero-Bun Rust) |
|---|---|---|
| Binary | `gbrain` | `gbrain-next` |
| Default brain directory | `~/.gbrain` | `~/.gbrain-next` (override via `--brain` or `GBRAIN_NEXT_DIR`) |
| Default MCP server key | `gbrain` | `gbrain-next` (`gbrain-next setup claude-code` or `codex`) |
| Taking over `gbrain` key | n/a | Refused with exit code `3` unless `--takeover --confirm-takeover` is explicitly passed |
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
- `1` — runtime, lookup, permission, capability, lock, corruption, or poisoned handle (`not_found`, `permission_denied`, `engine_capability_missing`, `owner_unavailable`, `rust_next_store_corrupt`, `rust_next_kernel_poisoned`)
- `2` — invalid arguments, unknown flag/command, or idempotency conflict (`invalid_params`)
- `3` — explicit human consent required (`confirmation_required`: e.g. `delete --purge` without `--confirm-purge`, `setup --takeover` without `--confirm-takeover`, or `rust_store_unreadable` `durability_unsupported`)
- `124` — operation timed out (`timeout`)
- `130` — interrupted (`cancelled`)

Notice: passing `--durability barrier` prints `[gbrain notice] durability=barrier (durable=false)` on stderr and stamps `"durable": false` on receipts. `--durability full` / `--durability full-sync` (`F_FULLFSYNC` / `fdatasync`) is the default.

## Contract Invariants Enforced

1. **Simplified Fail-Closed `CallerAccess` Lattice:** Remote privacy and member-access restrictions are unconditionally enforced in M0 (no operator relaxation hatches); omitted `remote` and `exclude_private` default to `true`; unknown, camelCase, or removed speculative wire fields fail deserialization via `#[serde(deny_unknown_fields)]`; single-caller `identity` strictly rejects multiple `member:` principals (no OR-union); group-only and unbound identities always clear `lineage` and private grants; remote `owner: true` always requires an explicit `remote_policy` matching `owner_member` and `audience: None`; `labelled_only` hides unlabelled pages and is refused on `owner`; `PolicySetTable` handles arbitrary principal counts (>64 tested) and enforces dedicated `allows_fact` (`GBRA-575`: `owner` or `private_fact_sources` only, never `private_readable_sources`); `RemoteOnly` handles refuse `TrustedLocal` and client-supplied `caller_access` (requiring explicit host-bound `execute_with_bound_caller`) with `permission_denied`; remote hidden point-gets return byte-identical `not_found`, and remote `ExhaustiveSetQuery` probes with any zero-visible-row requested source collapse to opaque `PolicyFailClosed` (zero hidden-vs-absent-vs-deleted oracle).
2. **Compile-Time Unrepresentable Invalid States:** 10 `rustc compile_fail` doctests prove swapping `PageId`/`ChunkId`, forging `TxToken`/`LocalAuthority`/`AccessScope`/`ExactCount`, passing `LocalScope` into `RemoteExecutionGuard`, mutating validated `CallerAccess`, or reading raw `ScopedView` records fail to compile.
3. **Canonical Error Registry Mapping:** Matches `src/core/error-registry.ts` (`timeout` = exit `124`, `invalid_params` = exit `2`, `owner_unavailable(outcome_unknown)` = class `unavailable` + `retryable: false`, separate `rust_next_store_corrupt`).
4. **Two-Axis Completeness, Four-Valued Predicates & Hidden-Fact Supersession:** Separates `structured_index_complete` from `originating_corpus_complete`, keeps `MissingEvidence` and `Conflicting` distinct from `ExplicitlyFalsified`, separates proved `ExactZero` from `Unknown`, tracks per-source universe coverage before skipping soft-deleted rows (catching partial multi-source `UnindexedSource` locally without false alarms on all-deleted indexed sources), and enforces an explicit M0 no-existence-oracle supersession contract (authorized tips traverse hidden intermediates to retire obsolete visible ancestors, while unauthorized hidden tips do not suppress visible facts; M2 storage will decide explicit tombstone retirement).
5. **Panic Isolation, Single-Guard Admission & Normalize-First Redaction:** `catch_unwind` isolates panics without aborting the process, publishes `poison_correlation_id` before poisoning the kernel handle (`rust_next_kernel_poisoned`) until closed/reopened, shares one `InFlightGuard` across `execute_json` admission and dispatch (preventing `OwnerUnavailable(NotSent)` with `engine_executed: true`), and strips C0/C1/DEL control chars, soft hyphen, and invisible Unicode format chars once **before** scanning URLs (including quoted/escaped passwords and query `@`), Debug-escaped JSON secrets (exact backslash-run parity), compact `bearer` / `Authorization` headers, camelCase keys, and API key prefixes (including Voyage `pa-`) in strict O(N) time (< 50 ms on 480 KB & 1 MiB adversarial payloads).
