---
important: security
---
**Read-time protection now hides legacy active facts covered by withdrawals or sourced from restricted, soft-deleted, quarantined, or rederive-pending pages across every fact read, search, recall, entity, count, and timeline surface, paired with a strictly dry-run doctor diagnostic.**

<!-- behavior-change: legacy_facts_read_guard_restricted_role_grants -->

### Security
- Extended read-time SQL and Rust store eligibility and private-visibility guards across `src/core/eligibility/sql.ts`, `src/core/search/private-visibility.ts`, `src/core/facts/provenance-slug-sql.ts`, `src/core/access/member-facts.ts`, `src/core/engine-sql/facts.ts`, `src/core/engine-sql/facts-purge.ts`, `src/core/engine-sql/facts-cycle.ts`, `src/core/facts/similar-active.ts`, `src/core/ai/decide/proposals-store.ts`, `src/core/trust/review.ts`, `src/core/postgres-engine.ts`, `src/core/pglite-engine.ts`, `src/core/review-lists.ts`, `src/core/engine-sql/cli-reads-ops.ts`, `src/core/facts/claim-conflicts.ts`, and `rust/crates/gbrain-store/` so pre-fix active facts matching `fact_withdrawals` or derived from restricted, private, renamed, purged, soft-deleted, quarantined, or rederive-pending origin pages (by holding slug, provenance slug, alias or rename history, or `derivation_inputs`) are never returned or exposed through counts, ontology views, timelines, trust reviews, conflict sweeps, or search.
- Preserved raw history reads when `activeOnly` is false without an explicit eligibility policy, preserved expired historical facts under `--include-expired`, and preserved untouched normal active facts across every surface.
- Documented Postgres restricted-role `SELECT` grants and RLS policies for `fact_withdrawals`, `derivation_inputs`, `slug_aliases`, `slug_rename_history` (source-scoped) and `access_policy_state`, `access_rules`, `access_pending_coverage` (`USING (true)`) in `docs/reference/engines-internals.md`.

### Added
- Added the strictly dry-run, read-only `legacy_facts_read_guard` check in `gbrain doctor` (classified under `brain` / `hygiene`) that reports counts of legacy active facts hidden at read time without mutating the database or echoing fact text, slugs, or row IDs, and fails closed with unknown health when RLS hides any guard table.

### Fixed
- Added a two-step candidate prefilter and `jitOff` execution path across fence-overlay held-row reads (`src/core/engine-sql/cli-reads-ops.ts`, `src/core/eligibility/fence-overlay.ts`), restated private-copy checks (`src/core/engine-sql/facts-trust.ts`), and trust-fence / purge / member-fact origin-guard queries (`src/core/engine-sql/trust-fence.ts`, `src/core/engine-sql/facts-purge.ts`, `src/core/access/member-facts.ts`, `src/core/postgres-engine.ts`) to prevent PostgreSQL 16 LLVM JIT stalls on complex origin-guard predicates.
