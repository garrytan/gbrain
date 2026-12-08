OVERALL STATUS: FAILED
FAILURE SUMMARY: 2 required PGLite comparison files pass on exact current master but fail at the final merged head: 1 store-boundaries assertion and 7 adapter digest/version assertions.

## TL;DR
We learned the final merged head introduces regressions that neither the original approved base nor current master has. You should return this change for correction; per the stop rule, no remaining heavy lanes or guards were run.

## Change Classification
- Has UI changes: NO
- Has mobile app changes: NO
- UI testing required: NO
- Mobile testing required: NO
- Higher-level testing required: YES
- Change scope: BROAD
- Change depth: FULL-FEATURE

## Approved scope and focused evidence
- Approved ruling: `EMBER-managed-A1-jsonnull-all`, exact 45-product-line patch, ledger 910/920.
- The two new Rust tests were demonstrated fail-first, then green:
  1. `persistence::carry::tests::batch_split::every_imported_json_column_refuses_json_null_without_writing_any_bytes`
  2. `restore::tests::missing_or_non_off_managed_brain_mode_refuses_restore_without_any_write`
- Fail-first evidence: `/var/tmp/m3/jsonnull-all-red.txt` — 0 passed, 2 failed.
- Green evidence: `/var/tmp/m3/jsonnull-all-green.txt` — 2 passed, 0 failed.
- Focused Rust suite evidence: `/var/tmp/m3/jsonnull-all-focused2.txt` — 124 passed, 0 failed.

## Scope and setup
- Original base verified: `72efafbb62550039ae0c3ed3317c838767e2cb9a`
- Current master baseline verified: `ecf1b7e6572cd538537165611570dadac163d0d9`
- Final merged head verified: `76200c9b1a1773d76dbda4fc179167c2ca73eb27`
- Bun 1.4.4 was loaded from `/var/tmp/m3/env.sh`.
- Created clean detached base/master worktrees, linked only the existing dependency directory, and removed both clean worktrees after the comparison. Final checkout stayed clean; no code or test edits were made.
- PGLite setup explicitly unset `DATABASE_URL`, `GBRAIN_DATABASE_URL`, `GBRAIN_TEST_ALLOW_DATABASE_URL`, and Rust-arm/addon variables.

## Required comparison results
At each ref, ran sequentially with PGLite:

```bash
timeout 900 nice -n 10 bun --no-env-file test --timeout=60000 test/rust-engine-store-boundaries.test.ts
timeout 900 nice -n 10 bun --no-env-file test --timeout=60000 test/shadow-adapter-identity.test.ts
```

| Test / assertion | Original base `72efafbb62` | Current master `ecf1b7e657` | Final `76200c9b1` |
|---|---|---|---|
| `check-store-boundaries.mjs > review 14: derives design totals from --edges and keeps exactly three section-four headings` | PASS | PASS | FAIL |
| `the generated adapter digests > list every adapter file on disk, with the SHA-256 of its exact bytes, and nothing else` | PASS | PASS | FAIL |
| `the generated adapter digests > the committed file is exactly what the generator writes (run bun scripts/build-adapter-digests.ts if not)` | PASS | PASS | FAIL |
| `the computed adapter version > this build computes its version from the generated file digests and the rule tags` | PASS | PASS | FAIL |
| `the run-time hash of a source checkout > equals the generated table on the same tree, and is what this process uses` | PASS | PASS | FAIL |
| `parallel branches > a CRLF checkout of the adapter files gets the same digests, and the generated file still checks clean` | PASS | PASS | FAIL |
| `parallel branches > an edit to chunk-input.ts, store-errors.ts or members/access.ts is caught as stale, like any other adapter file` | PASS | PASS | FAIL |
| `parallel branches > an adapter edit committed without regenerating the digests is caught` | PASS | PASS | FAIL |

File totals: original base and current master each passed `281 + 29` tests; final head had `280 pass / 1 fail` in store-boundaries and `22 pass / 7 fail` in adapter identity.

Evidence: `/var/tmp/m3/jsonnull-final-gates/named-comparison/results.tsv`

### MUST 1 — Rust store-boundaries design-total regression
- Failed only at final head: `check-store-boundaries.mjs > review 14: derives design totals from --edges and keeps exactly three section-four headings`.
- The assertion expected the design document to contain `**684 module pairs** with **8,741 resolved import sites**`; the final document does not match.
- Reproduction: run the first direct-file command above at final head.
- Log: `/var/tmp/m3/jsonnull-final-gates/named-comparison/final/test_rust-engine-store-boundaries.test.ts.log`

### MUST 2 — generated adapter digest/version mismatch
- The seven exact failing adapter tests are listed in the comparison table. They passed at both required baseline refs and failed at final head.
- The committed generated adapter-digest table and computed version do not match final adapter sources at the tested head.
- Reproduction: run the second direct-file command above at final head.
- Log: `/var/tmp/m3/jsonnull-final-gates/named-comparison/final/test_shadow-adapter-identity.test.ts.log`

## Additional final-head validation
- Rust workspace test suite at `76200c9b1`: exit 0; 3,555 passed, 0 failed, 24 ignored across 274 groups. The `gbrain-store` subset: 3,494 passed, 0 failed, 24 ignored across 268 groups. Log: `/var/tmp/m3/jsonnull-all-workspace.txt`.
- Typecheck at `76200c9b1`: job `a42f0e5c` exited 0. Log: `/var/tmp/m3/jsonnull-all-typecheck.txt`.
- Native Rust addon build at `76200c9b1`: exit 0. Log: `/var/tmp/m3/jsonnull-all-addon.txt`.
- Read-only money, specialist, and adversarial reviews each reported `NO FINDINGS`.
- GPT review is unavailable and is not counted as a pass. No red-team pass ran after the test MUST stop.

## Mandatory stop and unrun checks
A master-pass/final-fail comparison is a user-defined MUST stop condition. Therefore these were intentionally not started:

| Check | Status | Reason |
|---|---|---|
| Recovered exact 118 guard commands at master/final | NOT RUN | Stopped on the two new MUST regressions. |
| PGLite non-Rust lane | NOT RUN | Stopped on the two new MUST regressions. |
| PGLite/Rust lane | NOT RUN | Stopped on the two new MUST regressions; final addon rebuild was still owned by main. |
| PostgreSQL non-Rust lane | NOT RUN | Stopped on the two new MUST regressions. |
| PostgreSQL/Rust lane | NOT RUN | Stopped on the two new MUST regressions. |

Recovery supplied the exact historical 118-command list and confirms the parity selectors are 116 non-Rust files plus 66 Rust files. The archived expanded historical selection is unavailable, and the historical PostgreSQL collation is unverified; only the expected `en_US.utf8` convention is known. These facts did not affect the mandatory early stop.

## Unit-test audit
- The current ruling’s two new tests have fail-first and green evidence, and the supplied focused Rust run completed 124 passing tests.
- This is insufficient for release because the required higher-level four-engine-lane coverage did not run after the confirmed final-head regressions. The two failing comparison files are release-blocking defects.

## Cleanup
- Comparison worktrees were removed while clean.
- No database cluster or service was started by this verification run.
- No code/test fixes were attempted, as directed.
