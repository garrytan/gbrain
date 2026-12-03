**Take grading now skips deleted, quarantined, and pending-rederive pages and stops endlessly retrying unparseable judge replies.**

### Fixed
- Take grading and local take listing commands (`gbrain takes list`, `gbrain takes search`, and `gbrain founder scorecard`) now enforce read eligibility so takes from soft-deleted, quarantined, or `needs_rederive` pages are excluded across PGLite, Postgres, and the Rust store (#10923).
- Evidence retrieval for `grade_takes` now drops pages marked `needs_rederive` in addition to soft-deleted and quarantined pages so hidden pages never reach external LLM judges (#10923).
- The `grade_takes` judge now passes `thinking: 'off'` with an 800-token output cap aligned to `thinkingOffOutputCap` in preflight budget checks so extended thinking no longer truncates JSON verdicts on Sonnet 5.5 and forced-thinking models (#10938).
- Unparseable `grade_takes` judge replies now log `stop_reason` and `output_tokens` and enter per-take exponential backoff (24 hours up to a 7-day cap) keyed to the evidence, judge model, and prompt version instead of burning tokens on every maintenance cycle (#10938).
