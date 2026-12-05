### Tests run against gbrain v0.60.809.0

- `package.json` and `bun.lock` move the `gbrain` dependency from v0.60.807.0 (`deb2571b0`) to v0.60.809.0
  (`2006bf8fa`), gbrain's newest release on 2026-12-05, 2 releases and 19 commits later.
  [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) names the new pin. No published result was rerun.
- Adds `types/node-crypto-compat.d.ts` widening `node:crypto` `KeyObject.asymmetricKeyType` to include FIPS 204
  `ml-dsa-44`, `ml-dsa-65`, and `ml-dsa-87` keys so `gbrain v0.60.808.0+`'s offline release-manifest verifier
  (`release-mldsa65.ts`) type-checks cleanly against the hoisted `@types/node@18` declarations.
