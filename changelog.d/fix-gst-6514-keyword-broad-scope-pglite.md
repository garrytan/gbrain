**Scoped keyword search and counts stay fast on PGLite and Postgres when one source holds the brain's pages.**

### Fixed
- Short-circuited broad-scope detection in keyword page and count statements when every other registered source has zero rows in `pages` (guarded so row-level security and narrow `app.scopes` sessions remain fail-closed), skipping the 1,000-row offset scan and 64-point primary-key probe.
- Materialized the broad-scope check once per statement and shared a single `CROSS JOIN LATERAL` visibility probe across candidate arms in `buildKeywordCountStatement` and `buildKeywordPagesStatement`, removing duplicated remote visibility predicates that inflated cold query planning time after #11273 while keeping every GIN candidate fence and `body_generation` filter intact.
