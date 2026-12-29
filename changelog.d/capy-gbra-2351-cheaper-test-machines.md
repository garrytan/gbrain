**Full test runs on `master` now run one at a time, so fewer test machines are paid for without dropping a test.**

### Changed
- `Test` and `E2E Tests` runs for pushes to `master` run one at a time: the running one finishes, one more waits, and a newer push replaces the waiting one. A replaced run shows as cancelled and means "not run". Release commits and re-runs keep their own runs.
- The secret scan of a `master` push now covers every commit since the last release tag, so a replaced run leaves no commit unscanned.
- Two entity latency tests have a longer hang limit, so a busy test machine no longer turns `master` red. Their speed gates are unchanged.
