# Part 9 frozen review packet

## Frozen target

- Local-only branch: `vorflux/parts89-review9`
- Frozen head: `be27296ae5890fcd68cedce03e5f8b4fad1fb0f9`
- Requested master: `8b5bce24d40bac71b29835c872f3c9ad873e6fa9`
- Actual merge base for all counts and artifacts: `05ec8436a9bde6ae72a18e6aea8e06f931b1a721`
- Status: FROZEN FOR REVIEW; COMPOSED TESTING BLOCKED. This is not landing clearance.

## Separate raw range

Full `git diff --numstat 05ec8436..be27296a`: `+315,165/-35,558` (350,723 gross), across 3,624 files. This intentionally includes inherited dependencies, docs, generated files, and tests; it is not a Part 9 ownership claim.

## Exact canonical ownership counts

Canonical manifest: `/code/.plans/parts89-canonical-ownership.json`, SHA-256 `ad5d835cfe6ed87ca2442ce80d468fe2114f7b9e6b712bd7704c65867faf23c5`. Both sets were recomputed from this frozen head and merge base with whole-file ownership plus exact AST member ownership in shared hubs.

| Scope owned by Parts 9.1–9.4 | Whole-file +/− | Shared-hub AST +/− | Total +/− | Gross |
|---|---:|---:|---:|---:|
| Executable source | +6,443/-1,018 | +95/-65 | +6,538/-1,083 | 7,621 |
| Tests | +32,292/-639 | +165/-4 | +32,457/-643 | 33,100 |

The executable-source counter excludes inline Rust `#[cfg(test)]` lines across the whole comparison (`+1,019/-6`). The source and test counters are separate; neither includes inherited Part 5–8 changes in the Part 9 total.

This freezes the correct current head rather than reusing the former 94 count: compared to the old head, the frozen review9 source result is exact canonical `+6,538/-1,083`; late residuals are not included in the ownership total.

## Artifacts

- Full frozen merge-base patch: `/code/.generated_artifacts/parts89-review9-mergebase.patch`
- Name/status index: `/code/.generated_artifacts/parts89-review9-mergebase-name-status.txt`
- Source machine-readable line accounting: `/code/.plans/parts89-review9-source-accounting.json`
- Test machine-readable line accounting: `/code/.plans/parts89-review9-test-accounting.json`

## Trials

`vorflux/parts89-trial8` and `vorflux/parts89-trial9` are BLOCKED, not ready: accepted current Part 6 (`9bf4a4971d7dbb3de785ccae00849edf57972713`) has 283 unresolved merge conflicts after the successfully committed Part 5 merge. No conflict choice or trial test was made.

- This part trial branch: `vorflux/parts89-trial9`, committed head `5a3a03056b357dec2c13b8c7845e2f1afcad2824`; Part6merge unresolved. This SHA does NOT represent a completed composition.

## Known held items — do not report as new

- 9.3 A1: refusal-swallows-lane4.test.ts:85 is an existing must-fix gate. Part7 caller migration arrives through ordered dependency landing; no independent73c7d90128port or pin relaxation. Swallowed refusals are correctness bugs.
- 9.4 duplicateinsertPinnedQuestion property TS1117: known, local fix evidence in progress.
- 9.4 doctor receipt bytes: Rust unknown versus PGLite healthy-empty receipts. No healthy output for unread receipts. 5b-07receipt storage is a dependency;9.4 cannot land first.
- Seven held repair/doctor positives in repair-visibility-default.test.ts remain open.
- CJK positive parity is not claimed; master typed refusal remains. Owned-content populated recovery refuses explicitly; no positive parity claim.

## Review request

Run independent Gemini carbon and Gemini neon reads against this exact frozen head, constrained by the own source/test scope ledgers. Read callers outside the diff where required. Report severity, file:line, concrete failing scenario and minimal fix. Keep known holds separate from new findings. Do not edit, push, open PRs, dispatch CI, contact others or relax tests. State actual runtime model identity.

PR text draft follows.

Typed Rust diagnostic and repair reads preserve reference engine results or explicit reference-matching refusals.
Part 9 builds on part 8, after parts 5, 6 and 7.
This is a PR text draft only; do not open a PR while the Rust open-PR limit remains reached.

## Scope

Parts9.1–9.4. Frozen review head, exact merge-base range, own source/test deltas and composed dependency trial are recorded in the part9 review packet. The earlier accepted ownership total7632 compared with~15K is not a current full-master diff count.

## Known held items — not new review findings

- 9.3 A1: refusal-swallows-lane4.test.ts:85 must pass after the part7 caller migration arrives through the ordered master merge. Do not independently port73c7d90128; do not relax pins. Swallowed refusals are correctness bugs.
- 9.4: duplicateinsertPinnedQuestion property causes TS1117; local fix and fail-first/revert evidence pending.
- 9.4: Rust doctor unknown versus PGLite healthy-empty receipt bytes remain different. Native receipt storage belongs to the5b-07sub-slice. No healthy result is permitted for unread receipts. 9.4 must not land before the receipt sub-slice; same-slot landing requires actual matching proof.
- 9.4: seven held repair/doctor positives remain unproved. Re-evaluate on composed dependencies; no test/pin relaxation.
- Owned-content populated snapshot/receipt recovery loss remains explicit; do not equate safe refusal with positive populated parity.

## Review and tests

Gemini carbon and neon reports pending. Registry suites run on a composed trial, not the raw frozen cut. Every part-owned failure needs fail-first and revert evidence. Hold pushes until review reports arrive, then one push per part. Byte-identical CLI output and no-undo remain gates. No PR, CI dispatch or merge is authorized by this draft.
