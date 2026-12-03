**Take grading now skips deleted, quarantined, and pending-rederive pages and stops endlessly retrying unparseable judge replies.**

### Fixed
- Take grading and local take listing commands (`gbrain takes list`, `gbrain takes search`, and `gbrain founder scorecard`) now enforce read eligibility and revalidate takes before grading so soft-deleted, quarantined, or `needs_rederive` pages are excluded across PGLite, Postgres, and the Rust store (#10923).
- Evidence retrieval for `grade_takes` now filters `needs_rederive` pages inside hybrid search before hosted reranking or result slicing so hidden pages never reach rerankers or LLM judges (#10923).
- The `grade_takes` judge now passes `thinking: 'off'` with an 800-token output cap aligned to `thinkingOffOutputCap` in preflight budget checks on models that support disabling thinking, while giving native Claude Opus 5.5 a 4,096-token budget without an unsupported `disabled` flag (#10938).
- Unparseable `grade_takes` judge replies now log `stop_reason` and `output_tokens`, back off across 24, 48, and 96 hours before parking after four failures on the same tuple, skip paid evidence retrieval while backed off or when budget is exhausted, and paginate past backed-off rows so fresh takes keep grading (#10938).
