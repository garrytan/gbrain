**Add tree-verified `rust-engine.yml/addon` pregate profile and narrow Rust CI triggers away from unrelated Cargo manifests and version-only `package.json` bumps.**

### Changed
- Added a fail-closed `rust-engine-tree` job and `rust-engine-tree` artifact (`tree.json`) in `.github/workflows/rust-engine.yml` that runs only on `workflow_dispatch` and `push` to `master` after all eight upstream Rust suite jobs succeed with full Linux and macOS scope.
- Added the matching `rust-engine.yml/addon` entry to `run_profiles` in `.gstack/pregate.json` requiring `rust-engine.yml`, `workflow_dispatch` or `push`, all ten full-suite jobs with no skip bypass, and exact-tree verification so merge-train runs clear the platform lane on identical git trees without commit-SHA mismatches.
- Narrowed `rust-engine.yml` Cargo triggers and `checks_paths` from wildcard `**/Cargo.*` to `rust/Cargo.{toml,lock}` and `rust/**/Cargo.{toml,lock}` (excluding unrelated trees such as `rust-next/**`), and updated `scope` to skip downstream Rust jobs fail-closed on pull requests and master pushes when `package.json` changed only its top-level version field.
