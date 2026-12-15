<!-- public-surface: no-behavior-change: strictly additive dormant local-only gbrain gnosis command with zero changes to existing CLI, MCP, flag, config, or exit-code contracts -->

**Add the isolated synthetic-only Gnosis private store with a per-note body revision counter (`pages.body_change_epoch`) for Draft review.**

### Added
- Added migration `v352-gnosis-private-store.ts` (leaving `v351` free for open PR `#11807` until slot renumbering) creating the 13 RLS-enabled `gnosis_*` private tables, six `SECURITY INVOKER` pinned-`search_path` trigger functions, and `pages.body_change_epoch` maintained by a `BEFORE UPDATE ON pages` trigger with zero private-table lookups.
- Added isolated synthetic-only Gnosis decision, worker, review, recovery, and local CLI modules plus dual-engine PGLite and PostgreSQL 16 proof suites covering stale-attribution invalidation (`A -> B -> A`), transactional consistency on commit and rollback, restricted scoped writer compatibility, strict 13-table access isolation, migration and rollback reversibility, and prepared-read `0A000` invalidation across live DDL.
