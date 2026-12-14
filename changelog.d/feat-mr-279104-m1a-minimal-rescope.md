<!-- public-surface: no-behavior-change: additive opt-in read-only resolve_skills operation and scoped middleware; existing commands, tools, flags, and defaults are unchanged -->
**Added read-only source-scoped MCP capability middleware, version 2 shared-skills resolution, and LF-normalized citation receipts.**

### Added
- Added opt-in read-only source-scoped MCP middleware over Streamable HTTP and dispatch with header-only Bearer auth, strict `Cache-Control` no-store enforcement, DB-first live source and target checks before budget consumption, per-attempt read budgets, UTF-8 body and result caps, and fail-closed refusals for non-read-only grants, deferred slug-prefix filters, and version 1 or brain-resident skill catalogs (GST-6802, supersedes #11825).
- Added the read-only `resolve_skills` MCP operation over version 2 shared skills with per-skill BM25F term-frequency caching, per-caller dynamic IDF with zero cross-tenant leakage, unified shared-skill audience filtering across `list_skills`, `get_skill`, and `resolve_skills`, and canonical privacy frontmatter parsing in `src/core/shared-skills/manifest.ts`.
- Added LF-normalized `excerpt_sha256` citation receipts with deterministic chunk-to-line mapping and an unexposed async-batched `relay_audit` sink for NDJSON and SQLite WAL audit logging.
