**Updated the yanked `pin-project-lite` Rust lockfile entry and pinned a narrow gitleaks allowlist for the format-7 shadow-store test fixtures.**

### Fixed
- Updated `pin-project-lite` from the yanked `0.2.17` release to `0.2.19` in `rust/Cargo.lock` so `cargo deny --locked check advisories` passes in the Rust engine CI workflow.
- Added a narrow `.gitleaks.toml` allowlist rule pinned to the exact synthetic `shared_skill_state.token_secret` record in the committed format-7 binary `redb` test fixtures (`test/fixtures/shadow-format7-seed/records.redb` and `test/fixtures/shadow-format7-seed/snapshot/records.redb`) so worktree secret scans pass without suppressing any other credential at those paths.
