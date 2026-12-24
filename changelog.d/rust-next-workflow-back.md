**The `rust-next` workflow checks `gbrain query` with the real Rust engine again.**

### For contributors
- `.github/workflows/rust-next.yml` and its test were at their v0.60.886.0 version until that release was stable. Both are back to the version from #13453, so a change only under `src/cli/rust-next/`, `src/core/rust-next/` or `test/rust-next-query*` starts the workflow again.
