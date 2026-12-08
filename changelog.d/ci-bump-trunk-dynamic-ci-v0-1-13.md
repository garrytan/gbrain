**Updated Trunk Dynamic CI in pull-request workflows to v0.1.13 while keeping workflow enforcement wiring unchanged, and allowlisted two synthetic redb fixture tokens in `.gitleaks.toml`.**

### Changed
- Bumped the pinned `trunk-io/dynamic-ci` action commit SHA from v0.1.12 (`09739668b8d766d05e3dbf6f3eb0159da6597aaf`) to v0.1.13 (`4b18b7fc95c1ebbdb6474c7268a62030538be8ef`) across `test.yml`, `persistence-validation.yml`, `tla-spec.yml`, and `scale-tier.yml`.
- Documented the v0.1.13 pin, non-2xx API error diagnostics on fail-open, and updated Trunk API key permission wording in `docs/ci-event-parity.md`.

### Fixed
- Allowlisted the exact synthetic `shared_skill_state.token_secret` entries inside `test/fixtures/shadow-empty-store-format20/records.redb` and `test/fixtures/shadow-seed-without-format-record/records.redb` in `.gitleaks.toml` so full-worktree secret scans pass on Ubicloud CI gates.
