**Speed up date-bounded vector rescue lookups during hybrid search.**

### Fixed
- Narrow calendar-date vector searches now probe the existing expression index on `pages` and run an exact scoped chunk scan instead of falling back to full-table sequential scans of `content_chunks`, and date-bounded eligibility witnesses stay fenced on page-to-chunk lookups across both narrow and wide date windows while preserving caller-transaction fallback behavior.
