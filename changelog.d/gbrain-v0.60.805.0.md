### Tests run against gbrain v0.60.805.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.801.0 (`543c719a1`) to v0.60.805.0
  (`4caeb7a3a`), gbrain's newest release on 2026-12-05, 4 releases and 23 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Adds keyless offline verification tests (`test/eval/gbrain-v060805-verification.test.ts`) covering the `#11048`
  slot-history fixes across all 20 BG1-C dev worlds (`160/160` slotted and unslotted `s6_as_of` including all `7/7`
  `project-NN.lead|exact` queries across unbacked and page-backed project entities, unslotted `work* as` role cues
  with idiomatic and generic `work` stem guards, `160/160` `s7_as_known` including all `11/11` `deal-01.price`
  renewal-price paraphrases and `9/9` exact queries, `160/160` `s8_history`, `0/800` `S1-S5` live leaks, and
  `72/72` unslotted across the 3 long dev worlds) and `#11047` (`supersede_penalty_survives_rerank` end-to-end on
  keyless PGLite hybrid search and negative-score-safe `applyRankPriors`).
