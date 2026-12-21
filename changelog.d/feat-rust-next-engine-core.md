**Add opt-in pure-safe `rust-next/stage1-integrated/` storage engine workspace and Linux + `macos-26` CI validation.**

### Added
- Added the self-contained pure-safe `rust-next/stage1-integrated/` Rust workspace (`#![forbid(unsafe_code)]`, 6 crates, locked dependencies) implementing Single-LSN WAL durability, BM25+ lexical search with `public_world_idf`, Roaring ACL bitmaps, CSR graph with `Supersedes` DAG checks, FP16/IVF-PQ vectors, encrypted backup/restore, and atomic `downgrade --to-v1` with `STORE_FORMAT_VERSION = 2` fail-closed fences.
- Added `.github/workflows/rust-next.yml` running Linux x86_64 (`strace` `fsync(2)` + full release suite) and `macos-26` arm64 (`aarch64-apple-darwin` build + live APFS `F_FULLFSYNC` file+dir runtime verification).
- Bare `gbrain init` defaults (`pglite`) and all existing PostgreSQL, PGLite, and `rust-next/crates/gbrain-next-*` crates remain completely unchanged.
