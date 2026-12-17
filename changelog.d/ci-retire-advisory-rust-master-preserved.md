**Retire the duplicate advisory `rust-master-preserved.yml` pull-request workflow while keeping `Rust master preserved (base)` active on every pull request to `master`.**

### CI
- Removed the redundant advisory `.github/workflows/rust-master-preserved.yml` workflow and updated `test/scripts/rust-master-preserved-workflow.test.ts`, `docs/ci-event-parity.md`, and `docs/TESTING.md` so the authoritative `Rust master preserved (base)` `pull_request_target` guard remains the sole check.
