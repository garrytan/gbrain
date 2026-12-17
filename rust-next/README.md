# gbrain-next — Standalone Pure-Rust Engine (In Development)

> **Status:** Active standalone Rust development inside an isolated Cargo workspace (`rust-next/`). **PostgreSQL and PGLite remain GBrain's supported production engines today** (see [README.md](../README.md)). For full milestone status (merged vs. in review), why the PostgreSQL Rust accelerator was shelved, reproducible benchmark scopes, and how `rust-next/` differs from the legacy experimental [`rust/`](../rust/README.md) Node-API addon, read the **[Rust Engine Roadmap](../docs/architecture/rust-roadmap.md)**.

`gbrain-next` is a clean-room, pure-Rust embedded memory engine and single native executable. The goal is local keyword search and embeddable memory without a database server, JavaScript runtime (Bun/Node.js), or API key.

All crates live in this isolated workspace with zero changes to the production TypeScript runtime, PostgreSQL/PGLite engines, or the legacy `rust/` Node-API addon. Release binary size, compile time, cold startup, and memory footprint depend on target platform, Rust toolchain, and feature scope; reproduce local measurements on your machine using the commands below rather than extrapolating foundation-crate timings to full production workloads.

## Workspace Architecture

To keep the surface small and verifiable, `rust-next/` intentionally excludes Node-API JavaScript glue, TypeScript bindings, and speculative multi-tenant server relaxation flags. Every crate enforces workspace-wide `unsafe_code = "forbid"` and `clippy::pedantic` with `-D warnings`.

| Crate | Role | Direct External Deps |
|---|---|---|
| `crates/gbrain-next-domain` | Pure zero-IO domain types, fail-closed `CallerAccess` privacy lattice (compiler-checked and tested), single-owner memory rules (salience decay, supersession DAG, withdrawal fence, `NULL` valid-time handling, deterministic UTF-8 byte-order tie-breaking, Unicode NFKC alias normalization), multi-space `VectorSpace` (`1536` & `1024` dim), two-axis completeness + four-valued evidence predicates, canonical `error-registry.ts` error mapping, non-spoofable `AtomicU64` counters, unified normalize-first `O(N)` secret redaction, and pinned `schemars` FNV-1a schema digest | `serde`, `serde_json`, `schemars`, `unicode-normalization` |
| `crates/gbrain-next-standalone` | Zero-Bun standalone Rust library (`StandaloneKernel`), native CLI (`gbrain-next`), and pure-`std` stdio JSON-RPC 2.0 / MCP server (`StdioRpcServer`, immutably bound to `HandleTrustCeiling::RemoteOnly`), with `catch_unwind` panic isolation, kernel handle poisoning, single-`InFlightGuard` admission, and URL/secret redaction | `gbrain-next-domain`, `serde`, `serde_json` |
| `crates/gbrain-next-storage` | Persistent pure-Rust embedded ACID storage on `redb 5.0.1`: split `PAGE_META` / LZ4-compressed section `PAGE_BODIES` (zero decompression on metadata scans, single-section long-document hydration), `O(unique policies)` `POLICY_SETS` + `SLUG_INDEX` prefix exclusion + fail-closed `CallerAccess` and dedicated owner/private-fact access enforcement, Unix `0700`/`0600` store permissions, bounded `WriteOverlay` (64 ops / 16 MiB) + atomic same-transaction `IDEMPOTENCY_KEYS` + `INDEX_LOG`, UTF-8 byte-order sorting, Unicode alias collision detection, two-axis completeness, format-v1 guard, exclusive `flock` owner lock, open-time durability probe (`F_FULLFSYNC`/`fdatasync`, explicit `Barrier` stamps `durable: false`), reopen verification barrier, and library-safe `fsyncgate` handle poisoning (zero `std::process::exit`) | `gbrain-next-domain`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-sim` | Deterministic seeded crash simulator (`SimDisk`, `SimRng`, `check_recovery`) implementing `redb::StorageBackend` + `StorageHooks` with `DropUnsynced` / `TearLast` / `Subset` crash modes, shared-page-cache `fsyncgate` `EIO` modeling + page-cache eviction verification, mandatory negative controls, and real Linux `SIGKILL` 5-boundary recovery verification | `gbrain-next-storage`, `redb 5.0.1` |
| `crates/gbrain-next-index` | Pure-Rust zero-unsafe streaming Block-Max WAND BM25 lexical index (immutable `GBBM2502` segments, 12 MiB external-sort k-way merge `SegmentBuilder`, lazy per-block CRC32C via `FileExt::read_exact_at`, atomic `CURRENT` pointer + offline `verify_integrity`), unified epoch `SnapshotBundle` with bounded seqlock pinning & watermarked compaction, fail-closed ACL filtering + static public-world remote IDF (preventing private-corpus term-frequency leaks), corrupt-segment recovery, 4-signal bounded keyless RRF, multilingual NFC/CJK/Korean tokenizer, and deterministic Markdown/code directory ingestion (section slicing, UTF-8 byte order, Unicode alias normalization, and `## Facts` prose fencing) | `gbrain-next-domain`, `gbrain-next-storage`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json`, `unicode-normalization` |

## Local Quickstart (Merged Foundation Crates)

Requires Rust `1.99+` (`edition = "2024"`, `unsafe_code = "forbid"`). The commands below exercise the foundation crates currently merged on `master` (`abi-info`, `doctor`, and `serve-stdio`); the expanded standalone CLI, public `gbrain-next` facade crate, and read-only PGLite migration are in review in [garrytan/gbrain#12087](https://github.com/garrytan/gbrain/pull/12087).

```bash
# 1. Verify formatting, clippy (-D warnings), unit/integration tests, and compile_fail doctests
cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path rust-next/Cargo.toml --workspace --locked

# 2. Build the stripped native release binary
cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked

# 3. Inspect ABI metadata, pinned schema digest, and self-diagnostics
./rust-next/target/release/gbrain-next abi-info --json
./rust-next/target/release/gbrain-next doctor --json

# 4. Run the standalone stdio MCP server (immutable RemoteOnly trust ceiling)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
{"jsonrpc":"2.0","id":2,"method":"shutdown","params":{}}
' \
  | ./rust-next/target/release/gbrain-next serve-stdio
```

## Contract Invariants Enforced

1. **Fail-Closed `CallerAccess` Lattice:** Remote privacy and member-access restrictions are unconditionally enforced without operator relaxation hatches; omitted `remote` and `exclude_private` default to `true`; unknown or unexpected wire fields fail deserialization via `#[serde(deny_unknown_fields)]`; single-caller `identity` strictly rejects multiple `member:` principals (no OR-union); group-only and unbound identities always clear `lineage` and private grants; remote `owner: true` always requires an explicit `remote_policy` matching `owner_member` and `audience: None`; `labelled_only` hides unlabelled pages and is refused on `owner`; `PolicySetTable` handles arbitrary principal counts (>64 tested) and enforces dedicated `allows_fact` (`owner` or `private_fact_sources` only, never `private_readable_sources`); `RemoteOnly` handles refuse `TrustedLocal` and client-supplied `caller_access` (requiring explicit host-bound `execute_with_bound_caller`) with `permission_denied`; remote hidden point-gets return byte-identical `not_found`, and remote `ExhaustiveSetQuery` probes with any zero-visible-row requested source collapse to opaque `PolicyFailClosed` (zero hidden-vs-absent-vs-deleted oracle).
2. **Compile-Time Unrepresentable Invalid States:** Ten `rustc compile_fail` doctests prove swapping `PageId`/`ChunkId`, forging `TxToken`/`LocalAuthority`/`AccessScope`/`ExactCount`, passing `LocalScope` into `RemoteExecutionGuard`, mutating validated `CallerAccess`, or reading raw `ScopedView` records fail to compile.
3. **Canonical Error Registry Mapping:** Matches `src/core/error-registry.ts` (`timeout` = exit `124`, `invalid_params` = exit `2`, `owner_unavailable(outcome_unknown)` = class `unavailable` + `retryable: false`, separate `rust_next_store_corrupt`).
4. **Two-Axis Completeness, Four-Valued Predicates & Hidden-Fact Supersession:** Separates `structured_index_complete` from `originating_corpus_complete`, keeps `MissingEvidence` and `Conflicting` distinct from `ExplicitlyFalsified`, separates proved `ExactZero` from `Unknown`, tracks per-source universe coverage before skipping soft-deleted rows (catching partial multi-source `UnindexedSource` locally without false alarms on all-deleted indexed sources), and enforces a no-existence-oracle supersession contract (authorized tips traverse hidden intermediates to retire obsolete visible ancestors, while unauthorized hidden tips do not suppress visible facts).
5. **Panic Isolation, Single-Guard Admission & Normalize-First Redaction:** `catch_unwind` isolates panics without aborting the process, publishes `poison_correlation_id` before poisoning the kernel handle (`rust_next_kernel_poisoned`) until closed/reopened, shares one `InFlightGuard` across `execute_json` admission and dispatch (preventing `OwnerUnavailable(NotSent)` with `engine_executed: true`), and strips control characters, soft hyphens, and invisible Unicode format characters once **before** scanning URLs (including quoted/escaped passwords and query `@`), Debug-escaped JSON secrets (exact backslash-run parity), compact `bearer` / `Authorization` headers, camelCase keys, and API key prefixes in strict `O(N)` time.

## Related Documents

- [Rust Engine Roadmap](../docs/architecture/rust-roadmap.md) — current milestone status, shelved PostgreSQL accelerator rationale, and remaining work
- [README.md](../README.md) — supported PGLite and PostgreSQL quickstart
- [rust/README.md](../rust/README.md) — legacy experimental Node-API addon (off by default)
- [CONTRIBUTING.md](../CONTRIBUTING.md) — how to file issues and contribute
