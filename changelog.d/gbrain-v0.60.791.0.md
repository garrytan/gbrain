### Pin gbrain v0.60.791.0, expand swap-plan write-loss checks, promote blind-spot gates, and measure dedupe auto --apply

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.787.0 (`3174db8e7`) to v0.60.791.0
  (`13e70cb42`), gbrain's newest release on 2026-12-01, 4 releases and 53 commits later;
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin.
- [eval/generators/swap-plan-adversary-cases.ts](eval/generators/swap-plan-adversary-cases.ts) and
  [eval/runner/swap-plan-adversary.ts](eval/runner/swap-plan-adversary.ts) add 11 plan-layer shadow-directory cases
  (`P20` to `P30`) covering lost write windows, pending markers, unsettled owed/sent/lost write files from short serve
  sessions, in-flight tallies, unrecorded write-sample faults, an unfinished reconcile repair, and a running binary
  upgraded before epoch rotation, and match written epochs via `setRunningInputsForTests` with a virtual settle sleep.
- [eval/registry.ts](eval/registry.ts) promotes `people-merge-round-trip` (15/15 clean) and `swap-plan-adversary`
  (2/2 controls READY, 0/80 adversarial READY) from `report-only` (held) to blocking CI gates, with receipts and
  report in [docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md](docs/benchmarks/2026-12-01-keyless-blind-spots-v060791.md)
  and all three November 29 findings marked fixed in [docs/benchmarks/2026-10-01-wave-bugs.md](docs/benchmarks/2026-10-01-wave-bugs.md).
- [eval/runner/person-dedupe.ts](eval/runner/person-dedupe.ts) adds `--auto-json` and `--identities-json` scoring for
  `gbrain dedupe auto --apply` and `gbrain dedupe reconcile` company auto-linking, with keyless results on both
  person-dedupe worlds and keyless verification of `eval/adapters/er-h2h/dedupe_arm.py` in
  [docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060791.md).
