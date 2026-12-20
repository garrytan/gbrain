**Enable evidence date headers by default across search, query, and recall including chunk-mode and non-conversation pages.**

### Changed
- Default `search.evidence_date_header` to on for fresh and upgraded brains while honoring explicit opt-outs (`false`, `off`, `0`, `no`) and failing closed on config read errors.
- Attach `[observed YYYY-MM-DD]` and `[observed unknown]` headers on chunk-path `search`, `query`, and `recall` page results when evidence delivery does not run, preserving leading headers ahead of remote transcript fencing and never fabricating observation dates from `event_date` or row timestamps. <!-- behavior-change: search_evidence_date_header_default_on -->
