**Keep doctor terminal-failure checks fast on large failure backlogs and prevent fence repair re-runs from tripping idempotency conflicts.**

### Fixed
- Replace the per-row correlated supersession lookup in `persistence_terminal_failures` (`readTerminalFailureSummary`) with a set-based linear-time CTE aggregate and matching linear-time Rust store index so Postgres brains with thousands of failed write receipts answer well under the 5-second statement limit instead of timing out as `unknown` (#11104, reported by @onchito-walks).
- Advance `repairRequestId` past already-committed terminal receipts by default while keeping in-flight request reuse and explicit committed-receipt replay opt-in for `overwritten-edits`, so re-running `gbrain repair fences --apply` after a prior committed repair starts a fresh attempt instead of failing with `idempotency_conflict` (#11105, reported by @onchito-walks).
