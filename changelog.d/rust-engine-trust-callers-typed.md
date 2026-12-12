**Trust review, the trust backfill, the decision queue and the feedback boost now read through typed engine methods, so more of them run on a Rust brain.**

### Added
- Two engine methods, `listFlaggedPages` and `listActivationSuppressedPageIds`, give `gbrain trust review` its flagged-page and activation-suppressed lists on PGLite, Postgres and the Rust engine. They answer nothing on a brain that has no write-gate receipts, as before.
- On the Rust engine a version's trust reads can carry its write origin, and a decide proposal on a target can be looked up by target.

### Changed
- On a Rust brain, the trust backfill, the trust scan, the decision queue, the eligibility scan and the feedback boost no longer stop on a raw database read for the reads that now have typed methods. Reads that have no typed method yet (the access-token and catalog reads) still stop with a named refusal on a Rust brain.
- `gbrain trust explain` on a take now reports whether the take needs a rederive on every engine. A source that has a claim stamp but no tier is reported as not claimed instead of as unknown.
- The withdrawal ledger reads (the withdrawal dates, the withdrawn row and its backing fact) match the current and the first-generation fact fingerprints. The second-generation match returns with the schema change that adds its function.
- On the Rust engine, semantic take search now serves the private-page filter, the trust floor and the flagged-take filter instead of stopping on a named refusal.
