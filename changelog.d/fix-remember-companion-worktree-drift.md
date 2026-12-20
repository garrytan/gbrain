---
important: regression
---

**Attach the source worktree when `remember` retires a file-backed holding row for a missing entity page and fail closed on worktree-less companion updates.**

### Fixed
- **Prevent `memory/unattributed.md` drift when linking to a nonexistent entity slug** — Resolve and attach the source's canonical worktree at `remember` admission whenever the call retires a row on a file-backed holding page via implicit unlinked-copy linking or explicit `replaces`, so `memory/unattributed.md` is struck atomically on disk instead of committing database-only and wedging later unattributed saves with `file_database_drift` (#12876).
- **Preserve `write_through` receipt and missing-entity notice semantics** — Keep `outcome.write_through` anchored to the remembered target page when only a companion holding file is written, so `write_through.skipped` stays `entity_page_missing` and the `entity_page_missing` notice is still emitted.
- **Parity across `sync.write_through=off`, sandboxed subagents, and TOCTOU races** — Refuse linking a file-backed holding row under `sync.write_through=off` or a sandboxed subagent (matching `forget`), allow database-only holding pages to keep linking, and fail closed in `prepareFenceRowRetirement` and `publishMutation` if a file-backed companion page is updated without a bound worktree while preserving read-only mirrors, detached pages, and unbound database-only or connector pages.
