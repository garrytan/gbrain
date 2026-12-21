**Scope pregate lane selection for rust-next.yml so unrelated pull requests skip macOS rust-next checks.**

### Fixed

- Scope `rust-next.yml/macos-26-arm64-fullfsync` and `rust-next.yml/linux-x86_64` in `.gstack/pregate.json` to `rust-next/stage1-integrated/**`, `rust-next/Cargo.toml`, and `.github/workflows/rust-next.yml` through `test/scripts/rust-next-workflow.test.ts` so unrelated pull requests skip extra remote `rust-next` dispatches while changes to those paths keep macOS 26 durability enforcement.
