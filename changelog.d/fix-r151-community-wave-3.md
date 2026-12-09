### Fixed
- OpenAI Standard token rates for `openai:gpt-5` ($1.25/$10 per 1M tokens) and `openai:gpt-5.2` ($1.75/$14 per 1M tokens) now match OpenAI's published pricing across canonical lookups and local usage-ledger calculations (#11302).
- Retired meeting pages with `merged_into`, `superseded_by`, or non-canonical frontmatter are now skipped by attendee link extraction, attended backfill, meeting timeline generation, and Life Chronicle discovery, execution, and backfill (#11255).
- Frontmatter link resolution now follows `merged_into` and `superseded_by` redirect chains with cycle and hop limits instead of linking to retired pages (#11205).
