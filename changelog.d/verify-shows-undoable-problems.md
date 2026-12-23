**`bun run verify` stops a change only for problems that can't be undone, and lists the rest with their fix.**

### Changed
- 35 checks about wording, file size, counts, generated docs and test hygiene no longer stop `bun run verify`. The run lists each finding with its fix command at the end, as a warning on the green GitHub job, and as `shown` in `outcomes.tsv`. A crash, a timeout or an unreadable input still stops the run (docs/ci-guards.md#shown-checks).
- `bun run regen:all --check` lets `verify` go on when only docs or inventories are stale. A stale schema, manifest, digest, plugin tree or skills file still stops it.
- `bun run build:llms --check` compares `llms.txt` and `llms-full.txt` with a fresh render without writing them.

### For contributors
- A new check blocks unless it is added to `SHOWN_CHECKS` in `scripts/run-verify-parallel.sh`.
