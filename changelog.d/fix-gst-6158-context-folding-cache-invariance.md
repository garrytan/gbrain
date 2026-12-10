---
important: regression
---
**Stop OpenClaw context folding from breaking Anthropic prompt caches on ordinary turns.**

### Fixed
- Stop `assembleMessagesWithFolding` from creating new tool-output folds during ordinary `assemble()` turns when `estimateMessageTokens` exceeds `tokenBudget`, preventing per-turn conversation prefix mutations that forced full Anthropic cache rewrites.
- Run new context-folding batches strictly when staged by `compact()`, while ordinary turns deterministically replay already-folded digests via `applyFolds()` and reserve dynamic-tail token headroom via `maxRoom` during compaction folding.
