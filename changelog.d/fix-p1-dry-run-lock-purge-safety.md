---
important: data-loss
---
**Dry-run commands in `sources` and `files` now preview without mutating disk or database state, dry-run previews skip per-page locks on read-only engines, and all classic source deletion paths tear down durability hooks and scheduled pulls.**

### Fixed
- **Zero-mutation `--dry-run` / `--preview` across `sources` and `files` (#12321)** — `sources purge`, `sources archive`, `sources remove`, `sources attach`, `sources detach`, `sources unharden`, `sources pull`, `files clean`, `files unmirror`, `files restore`, `files sync`, `files upload`, and `files upload-raw` now honor `--dry-run` and `--preview` (including flag-before-positional forms and `sources purge --dry-run` without a source id) without modifying files or failing against the read-only engine. Contributed by @DaCal90.
- **Dry-run cost previews on read-only engines (#12396)** — `extract-conversation-facts --dry-run` and `enrich --dry-run` now skip per-page advisory DB locks so read-only dry-run connections produce accurate previews instead of failing every page on `acquireCycleLock`. Contributed by @DaCal90.
- **Durability teardown across all classic source deletion paths (#12397)** — `sources purge <id>`, `purgeExpiredSources`, and `removeSource` (`sources_remove`) now run best-effort post-commit durability teardown (`unhardenBrainRepo`) alongside `sources remove`, with exact cron marker matching and absolute-path confinement so deleted sources tear down local host pull crons, post-commit hooks, and credential wiring without affecting remote MCP callers. Contributed by @DaCal90.
