### Tests run against gbrain v0.60.799.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.797.0 (`beb6174a1`) to v0.60.799.0
  (`d54f60558`), gbrain's newest release on 2026-12-03, 2 releases and 16 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Adds keyless offline verification tests (`test/eval/gbrain-v060799-verification.test.ts`) covering the four
  `#10944` temporal-history and slot-tagging fixes on BG1-C dev worlds, including verb-phrased leadership and
  supplier cues in `slot-history.ts` (`160/160` dev20 and `208/208` all-dev S8 coverage), entity-prefix topic-stem
  stripping on `Project` and `company` entities, broadened role-transition and correction `CHANGE_CUE` matching in
  `slots.ts` (`370/370` dev20 `change` and `60/60` `late` lines), and `unbacked` entity index remapping after
  withdrawal filtering in `conversation-window-extract.ts`.
