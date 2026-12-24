# Evaluation decision records

Per-experiment decision records, preregistrations, and machine-readable verdicts for GBrain retrieval, recall, and persistence changes. Original records under each subdirectory are preserved append-only.

## Consolidated opt-in feature review (2026-12-23)

See [`docs/research/2026-12-23-opt-in-feature-review-and-trial-rule.md`](../../../../docs/research/2026-12-23-opt-in-feature-review-and-trial-rule.md) for the consolidated review of 17 opt-in features kept off (separated into *caused harm in tests*, *tested without a clear benefit*, and *never properly measured*), the exclusion list for the native Rust rewrite (`rust-next/`), and the live-trial rule (every live trial requires an owner, an end date, and server-recorded measurement before starting).

Relevant records summarized there include:
- [`p5-dev-2026-10-04/verdicts.md`](p5-dev-2026-10-04/verdicts.md) — `put_page.similar_pages` (H5b failed on wrong-merge rate).
- [`entity-anchoring-query/README.md`](entity-anchoring-query/README.md) — `search.entity_anchoring` (dev gates 1–2 passed; held-out gate 3 never ran).
- [`temporal-fact-reserve/README.md`](temporal-fact-reserve/README.md) — `search.temporal_fact_reserve` (vacuous gate 2; preempted on budgeted queries by default-on `search.query_facts_block`).
- [`query-facts-arm/README.md`](query-facts-arm/README.md) — default-on query facts baseline.
