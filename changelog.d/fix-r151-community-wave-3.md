### Fixed
- OpenAI Standard token rates for `openai:gpt-5` ($1.25/$10 per 1M tokens) and `openai:gpt-5.2` ($1.75/$14 per 1M tokens) now match OpenAI's published pricing across canonical lookups and local usage-ledger calculations, bumping `CANONICAL_PRICING_VERSION` to `2026-12-09.v1` (#11302).
- Retired pages with `merged_into`, `superseded_by`, or non-canonical frontmatter are now skipped for meeting attendee link extraction, attended backfill and repair, meeting timeline generation, and Life Chronicle discovery, execution, and backfill (#11255).
