**Full CI runs finish faster: the longest Test and E2E jobs are split across more machines, and a full run starts macOS jobs only when the change can affect macOS.**

### Changed
- Unit tests run on 64 shards instead of 46, and the Postgres unit arms on 40 instead of 32. The longest predicted unit shard drops from 555 s to 399 s.
- Selected E2E runs on up to 32 workers instead of 20, and the tier-1 graduation suites on 3 shards instead of 2.
- The crash robot takes a `--robot-concurrency` option. CI runs the PGLite robot with 4 workers on an 8-vCPU runner and keeps 2 workers for Postgres.
- On a full-ci dispatch, a small `macos-scope` job decides whether the macOS cells run. It only reads the scope scripts, so a branch that is behind master on unrelated CI files still skips them. Only the 23 test helpers that macOS cells load now trigger them, instead of any file under `test/helpers/`. Pushes to master, the nightly run and the merge queue still always run macOS. If `macos-scope` fails, the jobs that wait on it don't start, so the run fails rather than passing on fewer checks.
- `.gstack/generated.json` registers `skills/skills.lock.json`, the bundled skills module and `llms.txt`/`llms-full.txt` as generated files, so a master merge that only regenerates them keeps the PR's review.

### Fixed
- The typecheck wrapper test no longer treats an unreaped (zombie) child as still running.
- The native data-safety "stuck suite" test gets a timeout longer than the bound it waits out.
