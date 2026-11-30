**The macOS Rust engine CI job now runs in about half the time: it reuses an addon already built from the same Rust sources and runs the engine test files side by side.**

### Changed
- The "Addon and Bun smoke" job keeps each built addon in the Actions cache under the git tree id of `rust/`. A run whose `rust/` tree matches a cached build skips the Rust toolchain, the Cargo cache and the build, and tests that addon. A miss builds as before (with the Cargo cache keyed on `Cargo.lock` and the toolchain) and saves the addon after its smoke test passes.
- The engine test files (store, the Rust arm of every parity file, install, shadow, transactions, private reads, CLI parity) run in one pool, one Bun process per file, as many at once as the runner has CPUs, longest first, with the PGLite schema snapshot. Each file keeps the environment, receipt lane and zero-executed-tests check it had; each file's log prints in its own group, and any failed file fails the step.
- The macOS cell also runs on pull requests that change `.github/workflows/rust-engine.yml`, so a change to this job is tested on macOS before it merges.
