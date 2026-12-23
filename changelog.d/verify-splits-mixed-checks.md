**Ten more `bun run verify` checks stop a change only for the part that can't be undone.**

### Changed
- `check:public-surface`, `check:rust-engine-status`, `check:agent-contract`, `check:test-env-opt-ins`, `check:install-ref`, `check:skill-refs`, `check:layering`, `check:bootstrap-templates`, `check:compile-autoload` and `check:guard-self-test` hold findings of both kinds. A run that finds only the undoable kind is shown with its fix; one finding that can't be undone still stops it (docs/ci-guards.md#mixed-checks).
- The CI health report lists every check that fails on the newest master run without blocking it, with its fix and since when.

### Fixed
- `bun run check:privacy` also scans Rust, TOML, HTML, TSV, JSON Lines, SQL, Swift, `.cfg` and `.template` files. No private name was found in them. It stops when git can't list the files, where it used to pass with nothing scanned.
- Eight checks could miss a problem and still pass. They now stop on a file they can't read, an install ref such as `#stable/next`, a `.js` spelling of a banned import, a `kind:` line outside a notice's front matter, "try again" advice after a write that isn't safe to repeat, a paid command next to "without asking for approval", a test switch that only cleanup sets, and a guard that crashes on its bad example.
