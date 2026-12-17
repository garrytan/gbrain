---
important: security
---
**Read-time protection now hides legacy active facts covered by withdrawals or sourced from restricted, soft-deleted, quarantined, or rederive-pending pages across every fact read, search, recall, entity, count, and timeline surface, paired with a strictly dry-run doctor diagnostic.**

### Security
- Extended read-time SQL eligibility and private-visibility guards in `src/core/eligibility/sql.ts`, `src/core/search/private-visibility.ts`, `src/core/facts/provenance-slug-sql.ts`, `src/core/engine-sql/facts.ts`, `src/core/postgres-engine.ts`, `src/core/pglite-engine.ts`, `src/core/review-lists.ts`, `src/core/engine-sql/cli-reads-ops.ts`, and `src/core/facts/claim-conflicts.ts` so pre-fix active facts matching `fact_withdrawals` or derived from restricted, private, soft-deleted, quarantined, or rederive-pending origin pages (by provenance slug or `derivation_inputs`) are never returned or exposed through counts, ontology views, timelines, or search.
- Preserved raw history reads when `activeOnly` is false without an explicit eligibility policy and preserved untouched normal active facts across every surface.

### Added
- Added the strictly dry-run, read-only `legacy_facts_read_guard` check in `gbrain doctor` (classified under `brain` / `hygiene`) that reports counts of legacy active facts hidden at read time without mutating the database or echoing fact text, slugs, or row IDs.
