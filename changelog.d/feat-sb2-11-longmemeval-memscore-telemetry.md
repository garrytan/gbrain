**Added isolated per-question retrieval timing, unmixed retrieved-context token sizing, and MemScore three-tuple reporting to `gbrain eval longmemeval`.**

### Added
- Measured isolated per-question `search_latency_ms` around retrieval execution in `gbrain eval longmemeval`, excluding table resets, haystack imports, synopsis and fact-key passes, trajectory routing, answer generation, judging, and embed-cache commits, while stamping `engine_kind` on rows and latency metadata.
- Emitted unmixed `retrieved_context_tokens` (computed with one consistent deterministic token estimator over the canonical rendered session block across `--retrieval-only` and reader runs) separately from diagnostic `reader_input_tokens`, plus an additive `memscore` summary block on `by_type_summary` and a one-line stderr `MemScore` summary with explicit `QA` versus `recall_all@k` labeling.
- Registered `memscore`, `search_latency_ms`, `retrieved_context_tokens`, and `reader_input_tokens` in the eval metric glossary and emitted them in `_meta.metric_glossary` whenever `by_type_summary` includes `memscore`.

### Fixed
- Preserved completed `search_latency_ms` and `retrieved_context_tokens` on emitted error rows when a downstream reader call throws, and marked pre-search aborts separately via `pre_search_failure` without imputing missing latency as zero.
- Preserved prior rows when `--resume-from` writes to a different `--output` path for both partial and no-op non-judge runs, and aligned live recall folding with resume re-scoring on hypothesis-less reader-error rows.
