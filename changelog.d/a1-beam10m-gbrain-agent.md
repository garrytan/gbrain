### Wire 40-turn gbrain-agent for BEAM-10M with metering proxy, recall and GBRAIN_F6=1

- [eval/runner/systems/gbrain-agent.ts](eval/runner/systems/gbrain-agent.ts) enables `recall` beside `query`,
  `search` and `get_page`, `GBRAIN_F6=1` conversation fact extraction with `safe-chunks` repair during
  `finishIngest`, `imessage-slack` inline-dated transcript rendering so long multi-line turns parse cleanly, and a
  default `token_budget` of 5,500 on F6 `query` calls so `search.query_facts_block` activates automatically, while
  leaving non-F6 callers unchanged and routing all in-process embedding, reranker, extraction and reader HTTP calls
  through `providerProxy` with sanitized loopback-only URL containment and scrubbed credential headers.
- [eval/runner/q1/cell.ts](eval/runner/q1/cell.ts), [eval/runner/q1/calibration-cell.ts](eval/runner/q1/calibration-cell.ts)
  and [eval/runner/metering-proxy.ts](eval/runner/metering-proxy.ts) unblock `GbrainAgentSystem` under
  `opts.providerProxy`, verify the installed or overlaid gbrain build against the cell's pinned version, commit and
  package hash before running in-process, stop in-process `gbrain-defaults` F6 cells before answers or judges when an
  F6 build fails while keeping shim F6 cells on their existing degraded path, enforce a paid window on paid
  `particle-1` cells and forward it through campaign and calibration launches, preserve accumulated turn usage on
  mid-answer lease refusals, register `BN10-agent`, `BN10-agent-particle` and `BN10-agent-dry` wave definitions
  without changing frozen waves, and include active addon cells in `pinnedJudgeRouteCaps`.
- [eval/runner/q1/cells/bn10.ts](eval/runner/q1/cells/bn10.ts),
  [eval/runner/q1/cells/bn10-cells.json](eval/runner/q1/cells/bn10-cells.json),
  [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) and
  [eval/runner/q1/cells/schema.json](eval/runner/q1/cells/schema.json) add the 40-turn `bn10-agent` BEAM-10M
  frontier cell, the isolated `bn10-agent-particle` cell, and the paired BEAM-1M ingest dry-run cells beside the
  existing single-shot `bn10-newest` cells without modifying frozen cells.
- [eval/runner/bn10/stage0-smoke.ts](eval/runner/bn10/stage0-smoke.ts) and
  [test/eval/gbrain-agent-proxy-f6.test.ts](test/eval/gbrain-agent-proxy-f6.test.ts) add the Stage-0 mechanical
  smoke planner, runner and reporter on public BEAM-1M conversation `1m-16` with authenticated proxy tokens,
  window-bound ledger tracking, reuse metadata validation and fail-closed completeness gates, alongside keyless
  mock-server regression tests.
