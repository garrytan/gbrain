# `rust-next/stage1-integrated` — Converged Pure-Safe Native Storage Engine (Opt-In Preview)

Self-contained, pure-safe Rust storage workspace for GBrain v2 (`#![forbid(unsafe_code)]` across all 6 workspace crates, zero C-FFI, zero `mmap`, locked dependency graph).

## Workspace Crates

- `crates/gbrain-contract`: Wire schemas, segment/WAL headers, `STORE_FORMAT_VERSION = 2` fail-closed format fence, two-axis completeness contracts.
- `crates/gbrain-wal`: Single-LSN write-ahead log with CRC32C verification, group commit, strict file and directory durability barriers (`fdatasync`/`fsync` on Linux, `F_FULLFSYNC` via `rustix::fs::fcntl_fullfsync` on macOS).
- `crates/gbrain-meta-graph`: Roaring ACL bitmap index, CSR typed link graph with strict `Supersedes` DAG cycle rejection, fact withdrawal and physical purge tracking.
- `crates/gbrain-bm25`: MaxScore BM25+ lexical index with `public_world_idf` floor and paced Tier-2 streaming segment compaction.
- `crates/gbrain-vector`: FP16/IVF-PQ vector store with coalesced rerank and cgroup-aware thread caps.
- `crates/gbrain-stage1`: Integrated CLI and UDS/HTTP daemon (`gbrain-stage1`) and encrypted ChaCha20-Poly1305 backup/restore (note: `downgrade.rs` is a retained non-recovery format utility only; legacy binary downgrade is superseded by verified shadow convergence, atomic one-way cutover, and independently demonstrated zero-data-loss forward recovery).

## Opt-In Scope

Adding this nested crate workspace does **not** change `gbrain init` defaults (which remain on PGLite) or modify PostgreSQL, PGLite, or existing `rust-next/crates/gbrain-next-*` crates.

## Build & Verify

```bash
cd rust-next/stage1-integrated
cargo clippy --all-targets --locked -- -D warnings
cargo build --release --locked --bin gbrain-stage1
cargo test --release --locked
```
