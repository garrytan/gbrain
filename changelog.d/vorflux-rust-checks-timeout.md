**The Rust engine CI checks job no longer times out, and pull requests that change nothing it reads now skip it instead of waiting about 25 minutes for cargo tests.**

### Fixed
- Raised the `checks` job (format, clippy, unit tests, cargo-deny) in `.github/workflows/rust-engine.yml` from a 25-minute to a 45-minute limit, because a cold `cargo test` takes about 21 minutes after about 4 minutes of cache restore.
- On a pull request, the existing `scope` job now also decides whether `checks` runs. `checks` runs when the pull request changes `rust/`, any `Cargo.toml` or `Cargo.lock`, `package.json`, `bun.lock`, `bunfig.toml`, this workflow, or a script, test, fixture or design document the job reads. Otherwise it is skipped, and a skipped job counts as passed.
- The skip needs one complete file list (its count matches the pull request's changed-file count) read while the pull request's head and base stayed the run's head and base. A failed read, a moved head or base, or a failed `scope` job runs `checks`.
- When this workflow runs on a push to master, a manual dispatch or the daily schedule, `checks` runs regardless of changed paths.
- Added the two cargo test inputs outside `rust/` (`internal/docs/designs/RUST_ENGINE_INTERFACES.md` and `test/fixtures/shadow-seed-without-format-record/`), the install helper `scripts/ci-bounded-run.ts` and `bunfig.toml` to the workflow's trigger paths, so a pull request that changes only them starts the workflow.
