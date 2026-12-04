### Tests run against gbrain v0.60.801.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.799.0 (`d54f60558`) to v0.60.801.0
  (`543c719a1`), gbrain's newest release on 2026-12-04, 2 releases and 23 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Adds keyless offline verification tests (`test/eval/gbrain-v060801-verification.test.ts`) covering the `#10976`
  temporal-history and self-correction fixes across all BG1-C dev worlds: `120/120` dev20 (`156/156` all-dev)
  `CHANGE_CUE` self-correction recall with `0` static false positives, `300/300` dev20 (`392/392` all-dev)
  single-valued `S6+S7` `DIMENSION_CUES` routing, `0/160` dev20 (`0/208` all-dev) `s5_withdrawn` venue leaks,
  `13/13` dev20 `in charge of operations` paraphrase queries narrowed to `lead:ops` with `0` scope leaks across
  `160/160` dev20 unslotted `S8` queries, and structurally gated unslotted fact cues (transitively updating
  `@ai-sdk/openai` `3.0.105` to `3.0.147` in `bun.lock`).
- Opts eval harnesses into the MCP metadata each requires under gbrain `v0.60.801.0`'s lean remote MCP payload
  default (`#10989`): `live-recall`, `scale-latency/probe.ts`, and `person-isolation-fuzz.ts` pass `includeMeta: true`
  (and HTTP `_meta.include_meta: true`) for `_meta.access`, retrieval `metaHook`, and `_meta.brain_hot_memory`, while
  `gbrain_provider.py` sends `_meta: { include_meta: true, hot_memory: "off" }` for `_meta.retrieval.delivery` with hot
  memory disabled.
