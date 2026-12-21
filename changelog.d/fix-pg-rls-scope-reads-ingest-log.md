---
bump: patch
important: security
---

**Bind PostgreSQL RLS scope across user-facing reads, refill remote ingest logs past hidden rows, and apply SQL diary filtering on entity views.**

### Fixed
- Promoted 39 user-facing PostgreSQL read paths across pages, aliases, links, tags, files, chunks, facts, ontology, takes, stats, health, ingest logs, code edges, and salience to `ScopedRead` so `GBRAIN_RLS_SCOPE_BINDING=1` binds `app.scopes` under non-owner `NOBYPASSRLS` roles without altering default behavior when the flag is off.
- Updated remote `get_ingest_log` to refill past rows referencing hidden or deleted pages in bounded batches up to 1,000 rows while scoping its page-access checks inside PostgreSQL RLS transactions (#12791).
- Extended case-insensitive SQL diary exclusion before `LIMIT` and RLS scope binding to entity cards, entity timelines, conflict lookups, and ontology queries.
- Isolated nested-transaction fail-closed trust and guest-source probes inside read-only savepoints and guarded non-Postgres engines in `withScopedEngineRead` so auxiliary privilege denials degrade cleanly without aborting enclosing PostgreSQL transactions.
