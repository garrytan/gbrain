**Score skill trigger phrases, routing rows, and folded reference docs individually in BM25F v3 so large multi-workflow hub skills stop flooding casual messages with false positives.**

### Fixed
- Upgraded the skill resolver ranker and binary index to `RANKER_VERSION = 3` (keeping `INDEX_FORMAT = 1` so metadata-only readers stay compatible before automatic rebuild), replacing flat bag-of-words trigger and reference concatenation with disjunctive per-phrase scoring, per-file `references/*.md` child scoping, and per-candidate query-expansion deduplication.
- Added IDF-weighted phrase coverage with multiple-testing and query-focus dampening on large hub skills (more than 16 unique phrases or more than 4 folded reference docs) while preserving leaf-skill recall, hub child-workflow recall, and `top_gate` calibration across Variant D and Variant T catalogs.
- Fixed `parseReferenceDoc` so `## When to use` and `## Triggers` sections end on blank lines or trailing non-bullet paragraphs instead of leaking body prose into child triggers, and preserved each trigger bullet as its own phrase.
