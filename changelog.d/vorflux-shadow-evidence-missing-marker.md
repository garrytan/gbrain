**Rust engine shadow evidence that lost ledger rows, or whose privacy question was never really answered, no longer counts toward swap readiness.**

### Fixed
- A shadow child that died before it signed out (a crash, an out-of-memory kill, a power cut), or whose ledger append failed or stopped short, lost the comparison rows it still held, and the evidence counted the rest as if nothing was lost. The child now writes a writer record before its first row and a loss record when an append fails; if the loss record cannot be written either, the child exits at once. When either record says rows were lost, `gbrain engine shadow status` reads `evidence missing (<reason>)` and the swap plan reads criteria 2 to 6 as missing until a reseed opens a new evidence epoch. A ledger file whose last line is cut off reads the same way.
- The swap plan checks the epoch's loss records again after its last wait, so a loss that lands while the plan reads the status refuses with the retryable `evidence_epoch_changed` instead of judging the old counts.
- A privacy check that could not judge the first Rust answer was settled by a matching rerun, which answers a newer question. The first answer is now asked again before the rerun; if that check is still not clean and complete, the privacy question stays open (check 6 waits up to 7 days), and a violation found then is `privacy_diverged`.
- A private read whose options also hold a key that looks like an internal codec tag (for example `$date`) is now checked for leaked private rows like any other private read.
- A vector read taken while the shadow follower was behind or a table was dirty is no longer scored for recall@10.
- The shadow comparator version moves to 8, so a running shadow starts a new evidence epoch and the minimum shadow days and read counts start again.

<!-- behavior-change: shadow_evidence_missing -->
