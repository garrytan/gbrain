# Failback fingerprint check: compare the live Rust pairs (design note)

## Problem

Failback (`gbrain engine swap --to pglite|postgres`, not on master yet) has a reverse fingerprint check. Its job is to
stop a failback when the old primary would fingerprint a stored fact differently from the Rust engine. In the part 9
branch, `reverseFingerprints(primary)` in `src/core/engine-swap/failback.ts` calls only `probeOnPrimary(primary)`. It
never reads the Rust store's fingerprints. So a Rust store whose fingerprint of a probe text differs from the primary's
passes the check.

`recovery-drills/fingerprint-failback.test.ts` shows this:

| Test | At master 5a8279cca5 |
|---|---|
| 1. live Rust store and PGLite primary agree on all probe pairs; `probeRecord` says `pass` | pass |
| 2. one changed Rust pair makes `probeRecord` say `fail` (1 mismatch) | pass |
| 3. typed `computeFactFingerprints` returns one fingerprint per text, no `fingerprint_v1` | pass |
| 4. the failback seam refuses `fingerprint_semantics_differ` on a changed Rust pair | RED (seam missing) |

Test 4 was also run against two scratch seams (not committed):

- a copy of the part 9 rule (primary only): red, `Expected "fingerprint_semantics_differ"`, `Received undefined`;
- the option A seam below: green, 4 pass;
- seam removed again: red.

## Choice: option A, a Rust store handle on the live engine

Add one failback dep, `rustFingerprints(texts)`, built in `src/commands/engine-swap-failback.ts` as
`rust.storeFor('factFingerprints').then(s => s.factFingerprints(texts))`. `reverseFingerprints` then compares:

```ts
const { sql, ...meta } = await probeOnPrimary(primary);
const record = probeRecord(sql, await deps.rustFingerprints([...PROBE_CORPUS]), meta, now);
if (record.state !== 'pass') throw swapRefusal('fingerprint_semantics_differ', ...);
```

`probeRecord` keeps today's code-point rule (`probeState`) and adds the pair comparison
(`countFingerprintMismatches`). It is the same call the shadow follower makes (`src/shadow/follow-child.ts`), so the
two directions share one rule.

Why not option B (a fingerprint read through an existing typed member): the only typed member is
`computeFactFingerprints`, and it returns `fingerprint` only (test 3). A difference in `fingerprint_v1` would pass.
Making B complete needs a new member or a changed return type, which changes adapter files under
`src/core/rust-engine/store-members/` and opens a new evidence epoch.

Option A needs no new member, no addon change and no stored-format change, and it keeps the evidence epoch.

## Limits

- `storeFor` works on the owner engine only. A client engine throws `store_closed`. Failback opens the Rust engine as
  the owner (the CLI closes other holders first), so this holds. If that changes, the check must refuse
  `verification_incomplete`, never pass.
- In the part 9 test world the "Rust" side is a PGLite engine (`test/helpers/failback-world.ts`). The dep must be
  injectable there, as the existing MIG-11 test does (`deps.rustFingerprints`).

## Size

About 40-60 source lines on top of part 9: the dep type and its build in the command (about 10), the
`reverseFingerprints` change (about 15), the refusal text with the mismatch count (about 5), and the test seam export
(about 10). No change to the stored format.
