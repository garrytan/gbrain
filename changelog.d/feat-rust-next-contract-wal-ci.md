### Added

- Add the opt-in pure-safe Rust storage contract and write-ahead log crates (`gbrain-contract` and `gbrain-wal`) under `rust-next/stage1-integrated/`, excluded from `rust-next/Cargo.toml` so default PGLite and PostgreSQL builds are unaffected.
- Add path-scoped `.github/workflows/rust-next.yml` validating pure-safe `#![forbid(unsafe_code)]` builds, Clippy (`-D warnings`), Linux x86_64 `strace` syscall durability checks, and `macos-26` arm64 `F_FULLFSYNC` file and directory durability proofs.
