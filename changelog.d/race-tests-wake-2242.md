**Five race tests in `test/facts-survive-early-stop-13122.test.ts` again wait for the statement that withdraws a changed day's old facts, and each fails if the second run never starts.**

### Fixed
- `test/facts-survive-early-stop-13122.test.ts`: the five tests around a changed day's withdrawal hooked an SQL text (`source_session=$2 OR context=$3`) that #14182 changed to `source_session=$2 AND source=...`, so the interleaved run never started and the tests passed without exercising the race. They now wait for the new text, and each asserts that the interleaved run (or the killed sync's withdrawal) actually happened, so a future text change fails them instead of silently switching them off. Test-only; no product code changed.
