### Tests run against gbrain v0.60.797.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.794.0 (`54bee78af`) to v0.60.797.0
  (`beb6174a1`), gbrain's newest release on 2026-12-02, 3 releases and 19 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No result was rerun.
- Adds keyless offline verification tests (`test/eval/gbrain-v060797-verification.test.ts`) proving automatic slot
  tagging across all 12 single-valued and scoped dimensions (`lead:<scope>`, `vendor:<scope>`, and headquarters to
  `location`) on non-person entities and unbacked name keys, `NAME_KEY_PAGE_DIRS` TypeScript-to-Rust parity, and
  derived validity windows in `readSlotHistory`, `query`, and `recall` on BG1-C S8 dev worlds, and updates
  `test/eval/gbrain-v060794-verification.test.ts` for the widened 12-dimension `SLOT_DIMENSIONS` set.
