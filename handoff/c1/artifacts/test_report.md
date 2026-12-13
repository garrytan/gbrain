OVERALL STATUS: PASSED

# C1 scratch stack stop map

TL;DR — We learned that the C1 doctor changes pass the owner-scoped acceptance gate: final aggregate verification completed 111 passed / 0 failed / 1 expected self-skip in 185 seconds, with typecheck passing in 18 seconds. The production-audited doctor behavior, fresh proof, warning audit, and authorized scratch-only combined proof remain valid because final follow-ups changed tests only. The one approved census remains at its known five inherited failures; this PASS means the scoped acceptance criteria were met, not that every repository census test is green.

## Change classification
- Has UI changes: NO
- Has mobile app changes: NO
- UI/mobile testing required: NO
- Higher-level testing required: YES
- Change scope: BROAD
- Change depth: FULL-FEATURE

The production doctor delta remains 556 changed lines. Final head `af36671a241ebe757cf3afe9bccc9a7433e19f83` differs from production-audited head `a406a0de4698899103a2c807de9a94d63c86dcac` only in three test files: 11 additions and 6 deletions. Verified: no non-test production path changed between these heads.

## Test plan and unit-test audit
The scoped plan covered capability-warning behavior, ordinary-error and known-finding preservation, complete served-route parity, shared observer behavior, fresh CLI behavior, aggregate verification, and the approved census selection.

Targeted coverage exists in:
- `test/c1-doctor-crasher-evidence.test.ts`
- `test/c1-doctor-falseok-evidence.test.ts`
- `test/c1-doctor-git-evidence.test.ts`
- `test/c1-doctor-shared-evidence.test.ts`
- `test/engine-parity/c1-doctor-served-routes.test.ts`

Chronology limitation, retained verbatim: “test-first order not kept for the doctor routes; red and revert-red proofs ran after”. Baseline/plain-revert RED and restored GREEN evidence distinguishes defects but does not establish test-first development globally.

The two test-only type corrections were exercised by name in PGLite, PG17, and PG16: two tests passed in each arm, with zero failures. Evidence: `/var/tmp/c1/057/final-two-types-targeted.log`.

The standalone corrected typecheck exited 0 before final aggregate authorization. Evidence: `/var/tmp/c1/057/typecheck-corrected.log`.

Unit-test audit result: sufficient for the scoped production paths and final test-only compile correction. No missing or insufficient coverage remains.

## Setup summary
- Used the repository Bun installation, `TMPDIR=/var/tmp`, existing Rust addon, and repository aggregate runner.
- Aggregate configuration: `GBRAIN_VERIFY_MAX_PARALLEL=1`, `GBRAIN_VERIFY_TIMEOUT=600`.
- No UI or mobile setup applied.
- Final aggregate used a 7,200-second outer allowance and completed normally in 185 seconds. It did not hit the 600-second per-check cap or an outer timeout.

## Fresh final-head doctor proof
The fresh proof used unique non-existent homes at `a406`; it remains applicable at `af366` because the final delta is test-only.

| Arm | Result |
|---|---|
| Rust | Init 0; doctor 316 checks, 189 warnings, only `minions_migration` failed; exit 1; `complete: false`; no fallback |
| PGLite | Init 0; doctor 314 checks, 0 warnings, no failures; exit 0; `complete: true`; no fallback |

Evidence: `/var/tmp/c1/057/final-truly-fresh-summary.log`

Warning accounting is exact: 189 = 17 warnings from 14 of 15 approved `(b)` entries + 170 warnings from the preserved other99 + 2 pre-existing direct-Postgres RLS warnings. Rust-only checks are `minions_migration`, `sync_failures`, and `transcript_secret_exposure`; PGLite-only is `pglite_scale`.

Warning audit: `/code/.generated_artifacts/c1-warning-breakdown.md`

Both unapproved `(a)` warning masks were backed out: `git-writer` matches accepted-base behavior, and rules has no catch-only warning mask.

## Authorized scratch-only combined proof
No merge was made into the actual carry. The following was an authorized, isolated scratch-only combination of the production head and queue:
- Production parent: `a406a0de4698899103a2c807de9a94d63c86dcac`
- Queue parent: `3410366f7996ac5baae4ac65efe28f339350de82`
- Canonically generated combined tree: `0ef9be06cd8980d1f29503bf31b0da600192eda1`

The sole plugin conflict was resolved only by the official generator, whose second run was byte-identical. Fresh isolated Rust init applied all five setup migrations with none pending; normal doctor exited 0 with 315 checks and no `minions_migration` row.

Evidence: `/code/.generated_artifacts/c1-057-combined-doctor-evidence.md`

## Aggregate verification chronology

### Gate 1: `a406` — failed, retained
The first authorized aggregate completed all 112 scheduled checks: 110 passed, `check:moved-skills` self-skipped, and typecheck failed after 149 seconds with seven TypeScript diagnostics across three C1 test files. It completed normally; it was not a timeout.

Evidence: `/var/tmp/c1/057/final-verify.log`

### Gate 2: `48a7` — failed, retained
The test-only fix gate completed all 112 scheduled checks in 188 seconds: 110 passed, `check:moved-skills` self-skipped, and typecheck failed after 20 seconds with two diagnostics:
1. `test/c1-doctor-shared-evidence.test.ts:111` — possibly undefined `rejected` promise.
2. `test/engine-parity/c1-doctor-served-routes.test.ts:60` — readonly expected array mismatch.

It completed normally; it was not a timeout.

Evidence: `/var/tmp/c1/057/postfix-verify.log`

### Gate 3: final `af366` — passed
Command:
```sh
GBRAIN_VERIFY_MAX_PARALLEL=1 GBRAIN_VERIFY_TIMEOUT=600 TMPDIR=/var/tmp bun run verify
```

Result: all 112 scheduled checks completed. 111 passed, one expected self-skip (`check:moved-skills`), zero failed; exit 0. Typecheck passed in 18 seconds. The repository working tree was clean after the run.

Raw evidence: `/var/tmp/c1/057/final-clean-verify.log`

## Exact approved census
The census ran once at `a406`, before the later test-only corrections. It used the base `scripts/ci-census-tests.sh` set plus exactly the required three carry tests and five new C1 tests, sorted unique; `DATABASE_URL`, `GBRAIN_DATABASE_URL`, and `GBRAIN_SHARD_WEIGHTS_DIR` were unset.

Command form:
```sh
bun test --timeout=120000 --max-concurrency=4
```

Result: 2,875 passed, 53 skipped, 47 todo, 5 failed, 28,332 expectations; 2,980 tests across 213 files in 478.26 seconds; exit 123.

The five failures exactly match the known inherited failures: valid-until writer allow-list, open-state write-request decision inventory, changelog remediation command resolution, rename write-path unrelated-schema error handling, and write-attribution inventory. The census was not repeated for the final test-only corrections, as authorized. This report's overall PASSED verdict is scoped to the owner-approved C1 acceptance condition, including these five known inherited failures; it does not claim the full census has zero failures.

Evidence:
- `/var/tmp/c1/057/final-census.log`
- `/var/tmp/c1/057/final-census-files.txt`

## Bugs found and fixed
1. Initial aggregate: seven test-only TypeScript diagnostics across crasher, shared-evidence, and served-route tests. Fixed through typed `executeRaw`, `STOP_DOCTOR` narrowing, and rejected-promise handling; first follow-up gate reduced this to two errors.
2. Follow-up aggregate: shared identity assertion still accepted an optional promise, and served-route matcher received a readonly expected array. Fixed with a runtime non-null assertion guard before the identity assertion and a mutable expected-array copy. The standalone typecheck and named three-arm tests passed before the final aggregate.

No production behavior or assertion weakening was introduced by the final corrections.

## Cleanup
- PG16 and PG17 test listeners are down.
- Temporary C1-056/C1-057 PostgreSQL trust entries were removed.
- No VMs were started or left running.
- No merge was made into actual carry; the only combination was the authorized scratch-only proof described above.
- No PR, push, Slack message, or other external action was created during verification.
