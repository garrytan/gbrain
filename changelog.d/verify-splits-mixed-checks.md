**Ten more `bun run verify` checks stop a change only for the part that can't be undone.**

### Changed
- `check:public-surface`, `check:rust-engine-status`, `check:agent-contract`, `check:test-env-opt-ins`, `check:install-ref`, `check:skill-refs`, `check:layering`, `check:bootstrap-templates`, `check:compile-autoload` and `check:guard-self-test` hold findings of both kinds. A run that finds only the undoable kind is shown with its fix; one finding that can't be undone still stops it (docs/ci-guards.md#mixed-checks).

### Fixed
- `bun run check:privacy` also scans Rust, TOML, HTML, TSV, JSON Lines, SQL, Swift, `.cfg` and `.template` files. No private name was found in them.
