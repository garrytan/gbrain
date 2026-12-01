### Tests run against gbrain v0.60.793.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.791.0 (`13e70cb42`) to v0.60.793.0
  (`e463caf11`), gbrain's newest release on 2026-12-01, 2 releases and 29 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin.
- Re-measured `gbrain dedupe auto --apply` and `gbrain dedupe reconcile` keyless on both stress seeds (`20261117` and
  `1975418963`) in [docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md):
  person `auto --apply` reached 40 of 40 C2 links, 20 of 20 C7 true collapses, 0 of 488 false merges (100.0%
  precision, 60 of 60), and 0 of 2,106 `--db-only` disk mutations; company `dedupe reconcile` stayed at 17 of 17 clean
  links and 0 of 172 false merges.
- Updated `eval/runner/swap-plan-adversary.ts` and case `P10` in `eval/generators/swap-plan-adversary-cases.ts` for
  v0.60.793.0's published `engine-bench.eval-gates/1` schema (emitting gbrain-evals' own publisher constant and
  recording `eval_gates_reason` per plan case), updated `test/eval/pinned-questions-paid.test.ts`'s refresh output-cap
  test for v0.60.793.0's raised `DEFAULT_MAX_OUTPUT_TOKENS` (8,192), and confirmed both blocking blind-spot gates
  (`people-merge-round-trip` 15 of 15 clean; `swap-plan-adversary` 2 of 2 controls READY, 0 of 80 adversarial READY)
  pass at `e463caf11`.
