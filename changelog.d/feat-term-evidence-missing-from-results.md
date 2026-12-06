**Search and query now report query words absent from returned results.**

### Added
- `search` and `query` attach `_meta.retrieval.term_evidence` with `missing_from_results` whenever non-stopword query terms or identifiers do not appear in any returned result row, computed strictly over caller-visible returned rows with zero extra database or LLM calls.
- Clean hits omit `term_evidence` completely to keep token usage unchanged, while `explain: true` adds per-row `missing_terms` and full query-term breakdowns on MCP and CLI output.
- CLI `search` and `query` print a concise `Missing from results` line on stderr when query terms are absent from returned rows and expose `term_evidence` on `--json --timings`.
