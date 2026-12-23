**Documented the review of 17 opt-in features kept off and the live-trial rule for future feature evaluations.**

### Documentation

- Added `docs/research/2026-12-23-opt-in-feature-review-and-trial-rule.md`, indexed it in `docs/research/README.md`, and linked it from `internal/docs/eval/decisions/README.md`.
- Grouped all 17 opt-in toggles kept off into caused harm in tests (4), tested without a clear benefit (7), and never properly measured (6), noted that six search toggles wait for one isolated fair retest each while staying on the native Rust "do not port" list until one passes and the project owner agrees, and documented the live-trial rule (owner, end date, and server-recorded measure required before starting a trial).
