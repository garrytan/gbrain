<!-- public-surface: no-behavior-change: additive read-only resolve_skills operation and opt-in scoped HTTP pre-auth with no breaking change to existing commands, flags, or tools -->

**Added scoped read-only MCP capability middleware restricted to 8 core worker tools, v2 shared-skill resolution, LF-normalized citation receipts, and an unexposed async relay audit sink.**

### Added
- Added opt-in scoped capability grant middleware (`src/mcp/scope-middleware.ts`, `src/mcp/scope-db-targets.ts`, `src/mcp/scope-http-helpers.ts`) restricting scoped sessions strictly to 8 read-only worker tools (`search`, `query`, `get_page`, `fetch`, `resolve_skills`, `list_skills`, head-only `get_skill`, and head-only `get_skill_asset`), with header-only Bearer auth, DB-first authorization before revision checks, shared per-store attempt budgets, and bounded streaming HTTP body and timeout handling (GST-6802).
- Added read-only `resolve_skills` MCP operation (`src/mcp/tools/resolve-skills.ts`, `src/core/engine-sql/shared-skills-resolve.ts`) ranking authorized v2 shared skills via BM25F over each caller's authorized corpus only with zero cross-tenant IDF leakage.
- Added LF-normalized citation receipts and an unexposed asynchronous `relay_audit` sink (`src/mcp/audit-receipts.ts`) storing only SHA-256 token digests without touching brain content tables.

### Security
- Hardened shared-skill privacy frontmatter parsing (`parseSkillPrivacyFrontmatter`, `parseSkillFrontmatter`), 4-element audience lattice publication checks (`readers`, `others`, broad principals, and specific principals), and catalog list/resolve filters to fail closed on BOM, CRLF, bare CR, YAML merge keys, policy-revoked dependents, and private frontmatter drift.
