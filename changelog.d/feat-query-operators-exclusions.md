**Fixed inline `-word` and `-"phrase"` exclusions across hybrid `search`, `query`, and `recall` via a single-AST query operator parser.**

### Fixed
- Added `src/core/search/query-operators.ts` and `src/core/search/operator-errors.ts` so `search`, `query`, `recall`, `hybridSearch`, `filter-hint`, and `term-evidence` share one NFKC and curly-quote aware operator parser instead of splitting negation handling between PostgreSQL `websearch_to_tsquery` and semantic search.
- Stripped inline `-word` and `-"phrase"` exclusions from `embedQuery`, query expansion, intent classification, reranking, filter hints, and returned-evidence term gap diagnostics while enforcing O(N) Unicode word-boundary and CJK negative filtering across vector, keyword, title, relational, exact-lookup, alias-fanout, saved-facts, facts-arm, and expanded evidence-delivery paths.
- Distributed exclusions across `OR` branches and keyless OR-fallback queries, normalized degenerate `OR` branches with a `query_operators_normalized` notice, guarded stopword-only branches against bare negated full-corpus scans, bypassed `SemanticQueryCache` on operator queries, and echoed caller-parsed operators under `_meta.retrieval.operators` with fail-closed secret redaction.
- Preserved leading-dash literals (`-5`, `-3.14`, `-20%`, `--flag`, `-#tag`, `-@handle`, lone `-`) as positive tokens in compiled `websearch_to_tsquery` output so lexical and semantic search agree, and refused Wave 1 `path:` / `-path:` globs and CJK `match: "keyword"` exclusions with `invalid_params` and actionable `find_pages` or hybrid fixes.

<!-- behavior-change: query_operators_exclusions_and_literal_parity -->
