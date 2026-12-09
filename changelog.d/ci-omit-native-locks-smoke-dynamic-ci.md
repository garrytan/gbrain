**Omitted `native-locks` from Trunk Dynamic CI `job-keys` on smoke pull requests where `changes` already skips it.**

### Changed
- Updated `.github/workflows/test.yml` so `dynamic-ci` depends on `changes` and omits `native-locks` from `job-keys` whenever `changes.outputs.native-scope == 'smoke'`, while keeping `native-locks` and all other gated jobs unchanged whenever `native-scope != 'smoke'`.
- Extended `scripts/check-dynamic-ci.ts`, its unit tests, its guard self-test fixtures, and `docs/ci-event-parity.md` to validate conditional `job-keys` expressions, non-empty duplicate-free branches, balanced expressions without a top-level `||` before `&&`, and declared `needs` and `outputs` references.
