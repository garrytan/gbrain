# gbrain-next (Direction B — Zero-Bun Rust Domain, Standalone CLI/MCP, & Persistent redb Storage)

We built the clean-room, zero-Bun Rust contract and standalone binary foundation for **Direction B** inside an isolated Cargo workspace (`rust-next/`). It compiles in ~9.7 seconds clean (`--release`), ships as a ~2.17 MiB stripped native binary with zero Bun/Node/Tokio runtime overhead, starts in ~6.6 ms cold (`p95 ~7.0 ms`), and idles at ~4.5 MiB RSS (~2.65 MiB PSS).

## Architecture (M0 Scope & Subtraction Discipline)

Per `RUST-280467` (Garry Tan approvals `2026-12-15T17:53:35Z`, `2026-12-15T19:44:40Z`, and `2026-12-16T05:11:37Z` "Simplify, then ship"), M0 intentionally **subtracts** Node-API (`gbrain-next-napi`), TypeScript glue (`src/core/rust-next/`), and speculative multi-tenant server policy hatches (`RemotePrivacy::RelaxedByOperator`, `ForcedByGrant`, `RemotePolicy.privacy_relaxed`, `RemotePolicy.schema_version`, `RemotePolicy.restricted`, `ServesPolicy`/`ServesSource`, `strict_scoped_privacy`, `hide_private`, `owner_reads`, `actor`/`AttestedActor`, `audience_kind_members`), keeping **strictly zero edits outside `rust-next/`** (no `.github/`, `scripts/`, `src/`, `test/`, or `package.json` changes; macOS CI wiring is tracked separately with `GBRA-108`).

| Crate | Role | Direct External Deps |
|---|---|---|
| `crates/gbrain-next-domain` | Pure zero-IO domain types, simplified fail-closed `CallerAccess` privacy lattice (every remaining field compiler-checked and tested), single-owner memory rules (TIM-37, salience decay, supersession DAG, withdrawal fence, `NULL` valid-time, `W32` byte ties, `W186` Unicode alias normalization), multi-space `VectorSpace` (`1536` & `1024` dim), two-axis completeness + four-valued predicates (`KNOWLEDGE-280647 v1` / `HARN-1`), canonical `error-registry.ts` error mapping, non-spoofable `AtomicU64` counters (`W1`), unified normalize-first O(N) secret redaction, and `schemars` canonical FNV-1a digest (`b2072920647301d3`) | `serde`, `serde_json`, `schemars`, `unicode-normalization` |
| `crates/gbrain-next-standalone` | Zero-Bun standalone Rust library (`StandaloneKernel`), native CLI (`gbrain-next`), and pure-`std` stdio JSON-RPC 2.0 / MCP server (`StdioRpcServer`, immutably bound to `HandleTrustCeiling::RemoteOnly`), with `catch_unwind` panic isolation, kernel poisoning, single-`InFlightGuard` admission, and URL/secret redaction | `gbrain-next-domain`, `serde`, `serde_json` |
| `crates/gbrain-next-storage` | Persistent pure-Rust embedded ACID storage on `redb 5.0.1`: split `PAGE_META` / section-compressed `PAGE_BODIES` (`lz4_flex`, zero decompression on metadata scans, single-section `H4` hydration), `O(unique policies)` `POLICY_SETS` + `SLUG_INDEX` prefix exclusion + simplified fail-closed `CallerAccess` + `GBRA-575` fact gate, Unix `0700`/`0600` store hygiene, bounded `WriteOverlay` (64 ops / 16 MiB) + atomic same-tx `IDEMPOTENCY_KEYS` + `INDEX_LOG`, `W32` UTF-8 byte order, `W186` Unicode alias collision detection, `W34` + Axis-2 two-axis completeness, format-v1 fence, exclusive `flock` owner lock, open-time durability probe (`F_FULLFSYNC`/`fdatasync`, explicit `Barrier` stamps `durable: false`), `d33` reopen verification barrier, and library-safe `fsyncgate` handle poisoning (zero `std::process::exit`) | `gbrain-next-domain`, `redb 5.0.1`, `lz4_flex`, `rustix`, `sha2`, `serde`, `serde_json` |
| `crates/gbrain-next-sim` | Deterministic seeded crash simulator (`SimDisk`, `SimRng`, `check_recovery`) implementing `redb::StorageBackend` + `StorageHooks` with `DropUnsynced` / `TearLast` / `Subset` crash modes, shared-page-cache `fsyncgate` `EIO` modeling + `d33` eviction verification, mandatory negative controls, and real Linux `SIGKILL` 5-boundary verification | `gbrain-next-storage`, `redb 5.0.1` |

## Quickstart (< 3 Minutes Clone-to-Green)

Requires Rust `1.99+` (`edition = "2024"`, `unsafe_code = "forbid"`).

```bash
# 1. Verify formatting, clippy (-D warnings), unit/integration tests, and 10 compile_fail doctests
cargo fmt --manifest-path rust-next/Cargo.toml --all -- --check
cargo clippy --manifest-path rust-next/Cargo.toml --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path rust-next/Cargo.toml --workspace --locked

# 2. Build the stripped native release binary (<= 10 s clean, ~2.17 MiB)
cargo build --manifest-path rust-next/Cargo.toml --release --workspace --locked

# 3. Inspect ABI metadata, pinned schemars FNV-1a digest, and self-diagnostics
./rust-next/target/release/gbrain-next abi-info --json
./rust-next/target/release/gbrain-next doctor --json

# 4. Run the standalone zero-Bun MCP stdio server (immutable RemoteOnly trust ceiling)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"shutdown","params":{}}\n' \
  | ./rust-next/target/release/gbrain-next serve-stdio
```

## Contract Invariants Enforced

1. **Simplified Fail-Closed `CallerAccess` Lattice:** Remote privacy and member-access restrictions are unconditionally enforced in M0 (no operator relaxation hatches); omitted `remote` and `exclude_private` default to `true`; unknown, camelCase, or removed speculative wire fields fail deserialization via `#[serde(deny_unknown_fields)]`; single-caller `identity` strictly rejects multiple `member:` principals (no OR-union); group-only and unbound identities always clear `lineage` and private grants; remote `owner: true` always requires an explicit `remote_policy` matching `owner_member` and `audience: None`; `labelled_only` hides unlabelled pages and is refused on `owner`; `PolicySetTable` handles arbitrary principal counts (>64 tested) and enforces dedicated `allows_fact` (`GBRA-575`: `owner` or `private_fact_sources` only, never `private_readable_sources`); `RemoteOnly` handles refuse `TrustedLocal` and client-supplied `caller_access` (requiring explicit host-bound `execute_with_bound_caller`) with `permission_denied`; remote hidden point-gets return byte-identical `not_found`, and remote `ExhaustiveSetQuery` probes with any zero-visible-row requested source collapse to opaque `PolicyFailClosed` (zero hidden-vs-absent-vs-deleted oracle).
2. **Compile-Time Unrepresentable Invalid States:** 10 `rustc compile_fail` doctests prove swapping `PageId`/`ChunkId`, forging `TxToken`/`LocalAuthority`/`AccessScope`/`ExactCount`, passing `LocalScope` into `RemoteExecutionGuard`, mutating validated `CallerAccess`, or reading raw `ScopedView` records fail to compile.
3. **Canonical Error Registry Mapping:** Matches `src/core/error-registry.ts` (`timeout` = exit `124`, `invalid_params` = exit `2`, `owner_unavailable(outcome_unknown)` = class `unavailable` + `retryable: false`, separate `rust_next_store_corrupt`).
4. **Two-Axis Completeness, Four-Valued Predicates & Hidden-Fact Supersession:** Separates `structured_index_complete` from `originating_corpus_complete`, keeps `MissingEvidence` and `Conflicting` distinct from `ExplicitlyFalsified`, separates proved `ExactZero` from `Unknown`, tracks per-source universe coverage before skipping soft-deleted rows (catching partial multi-source `UnindexedSource` locally without false alarms on all-deleted indexed sources), and enforces an explicit M0 no-existence-oracle supersession contract (authorized tips traverse hidden intermediates to retire obsolete visible ancestors, while unauthorized hidden tips do not suppress visible facts; M2 storage will decide explicit tombstone retirement).
5. **Panic Isolation, Single-Guard Admission & Normalize-First Redaction:** `catch_unwind` isolates panics without aborting the process, publishes `poison_correlation_id` before poisoning the kernel handle (`rust_next_kernel_poisoned`) until closed/reopened, shares one `InFlightGuard` across `execute_json` admission and dispatch (preventing `OwnerUnavailable(NotSent)` with `engine_executed: true`), and strips C0/C1/DEL control chars, soft hyphen, and invisible Unicode format chars once **before** scanning URLs (including quoted/escaped passwords and query `@`), Debug-escaped JSON secrets (exact backslash-run parity), compact `bearer` / `Authorization` headers, camelCase keys, and API key prefixes (including Voyage `pa-`) in strict O(N) time (< 50 ms on 480 KB & 1 MiB adversarial payloads).
