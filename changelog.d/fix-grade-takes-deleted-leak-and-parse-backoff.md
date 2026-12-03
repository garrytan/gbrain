**Take grading now skips deleted, quarantined, and pending-rederive pages and stops endlessly retrying unparseable judge replies.**

### Fixed
- Take grading and local take listing commands (`gbrain takes list`, `gbrain takes search`, and `gbrain founder scorecard`) now enforce read eligibility so takes on soft-deleted, quarantined, or `needs_rederive` pages are excluded across PGLite, Postgres, and the Rust store (#10923).
- `grade_takes` now rechecks each take before evidence retrieval, before the judge call, and before an ensemble tiebreaker, so a page deleted or quarantined in the middle of a run never reaches a judge or the verdict cache, and the recheck finds a take even on a page with more than 500 newer takes (#10923).
- Evidence gathered for a `grade_takes` judge now drops search hits from soft-deleted, quarantined, and `needs_rederive` pages before the evidence block is built, and a page whose state cannot be read loses only its own hits (#10923).
- The `grade_takes` judge now turns thinking off with an 800-token output cap on models that allow it, and sends native Claude Opus 5.5 and Claude Fable 5 adaptive thinking at low effort with a 4,096-token cap, with the budget check pricing the exact cap each call sends (#10938).
- Unparseable `grade_takes` judge replies now log `stop_reason` and `output_tokens`, back off across 24, 48, and 96 hours before parking after four failures, and skip paid evidence retrieval while backed off or when the budget is exhausted (#10938).
- A parked take retries when its claim, judge model, prompt, or judge call options change, parked entries are never dropped from the backoff record, and a run that skips parked takes or cannot read the backoff record reports a warning instead of a clean pass (#10938).
- Caching a verdict no longer makes `grade_takes` skip the next ungraded take when the work window spans more than one page (#10938).
