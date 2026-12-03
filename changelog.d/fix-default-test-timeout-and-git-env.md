**Plain `bun test` now applies the 60s default timeout automatically and strips inherited Git author and committer environment variables.**

### Fixed
- Plain `bun test` invocations without `--timeout=60000` now apply `bunfig.toml`'s 60s timeout across every test file in sequential and `--parallel` runs through `test/helpers/default-timeout-preload.ts`, while keeping explicit CLI `--timeout` flags and per-file or per-test overrides intact.
- Inherited `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, and `EMAIL` environment variables are now scrubbed at test startup in `test/helpers/git-hermetic-preload.ts` and stripped directly in the affected Git fixture helpers (`scripts/contributor-audit-fixture.ts`, `test/db-wins-unimported-gst2579.test.ts`, `test/repair-file-drift-deleted-side-d5.test.ts`, and `test/repair-file-drift-origin-twin-gbra108.test.ts`).
