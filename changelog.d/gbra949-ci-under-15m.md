**A full CI run on a pull request finishes in about 15 minutes instead of waiting over an hour on GitHub's macOS queue, and no test or security check is dropped.**

### Changed
- A full-ci dispatch runs the macOS cells (the `security-regressions` macos-26 cell and the darwin `native-locks` cells) only when `scripts/ci-macos-scope.sh` finds a change that can break on macOS: install, platform, process, socket, durability, TLS, proxy or security paths, any file the macOS cells' tests name, shared test helpers and `bunfig.toml`. A renamed file is judged by its old path too, and anything the check cannot read runs them. The `macos-validation` label or `gh workflow run test.yml -f macos=true` forces them, and every master push that runs in full, the merge queue and the nightly run still run every macOS cell. The darwin `native-locks` cells, which were already advisory, leave the `native-locks.yml/native` profile in `.gstack/pregate.json`.
- The convergence chaos suite runs as three parallel cells instead of one, and the E2E corpus runs on 20 shards with re-mined weights. The unit Postgres arms keep all 32 shards with both engines.
- `harness-check` fetches only the pinned harness-evals commit at depth 1, and the guard self-test runs its guards in a parallel pool.
- The changed-file lists (`scripts/ci-changed-files.sh`, the census step, `select-e2e`'s local diff) include a renamed file's old path, and `select-e2e` never treats Markdown that agents load as a doc-only change.

### Fixed
- The flaky `facts-queue` shutdown tests hold their in-flight job on a gate the test opens instead of a short sleep, so a slow shard can no longer finish the job before the test sees it in flight.
