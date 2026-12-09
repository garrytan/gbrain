# Part 8 frozen review packet

## Frozen target

- Local-only branch: `vorflux/parts89-review8`
- Frozen head: `6d3f684342c51f68248376dec04b433b528f0ca9`
- Requested master: `8b5bce24d40bac71b29835c872f3c9ad873e6fa9`
- Actual merge base for all counts and artifacts: `05ec8436a9bde6ae72a18e6aea8e06f931b1a721`
- Status: FROZEN FOR REVIEW; COMPOSED TESTING BLOCKED. This is not landing clearance.

## Separate raw range

Full `git diff --numstat 05ec8436..6d3f6843`: `+239,040/-32,879` (271,919 gross), across 3,147 files. This intentionally includes inherited dependencies, docs, generated files, and tests; it is not a Part 8 ownership claim.

## Exact canonical ownership counts

Canonical manifest: `/code/.plans/parts89-canonical-ownership.json`, SHA-256 `ad5d835cfe6ed87ca2442ce80d468fe2114f7b9e6b712bd7704c65867faf23c5`. Both sets were recomputed from this frozen head and merge base with whole-file ownership plus exact AST member ownership in shared hubs.

| Scope owned by Part 8 | Whole-file +/− | Shared-hub AST +/− | Total +/− | Gross |
|---|---:|---:|---:|---:|
| Executable source | +3,191/-3,556 | +2,613/-78 | +5,804/-3,634 | 9,438 |
| Tests | +44,181/-722 | +3,308/-284 | +47,489/-1,006 | 48,495 |

The executable-source counter excludes inline Rust `#[cfg(test)]` lines across the whole comparison (`+1,019/-6`). The source and test counters are separate; neither includes inherited Part 5–7 changes in the Part 8 total.

## Artifacts

- Full frozen merge-base patch: `/code/.generated_artifacts/parts89-review8-mergebase.patch`
- Name/status index: `/code/.generated_artifacts/parts89-review8-mergebase-name-status.txt`
- Source machine-readable line accounting: `/code/.plans/parts89-review8-source-accounting.json`
- Test machine-readable line accounting: `/code/.plans/parts89-review8-test-accounting.json`

## Trials

`vorflux/parts89-trial8` and `vorflux/parts89-trial9` are BLOCKED, not ready: accepted current Part 6 (`9bf4a4971d7dbb3de785ccae00849edf57972713`) has 283 unresolved merge conflicts after the successfully committed Part 5 merge. No conflict choice or trial test was made.

- This part trial branch: `vorflux/parts89-trial8`, committed head `156cedc8e286b1994e74da784ce5397baf1ddcf3`; Part6merge unresolved. This SHA does NOT represent a completed composition.

## Known held items — do not report as new

- 9.3 A1: refusal-swallows-lane4.test.ts:85 is an existing must-fix gate. Part7 caller migration arrives through ordered dependency landing; no independent73c7d90128port or pin relaxation. Swallowed refusals are correctness bugs.
- 9.4 duplicateinsertPinnedQuestion property TS1117: known, local fix evidence in progress.
- 9.4 doctor receipt bytes: Rust unknown versus PGLite healthy-empty receipts. No healthy output for unread receipts. 5b-07receipt storage is a dependency;9.4 cannot land first.
- Seven held repair/doctor positives in repair-visibility-default.test.ts remain open.
- CJK positive parity is not claimed; master typed refusal remains. Owned-content populated recovery refuses explicitly; no positive parity claim.

## Review request

Run independent Gemini carbon and Gemini neon reads against this exact frozen head, constrained by the own source/test scope ledgers. Read callers outside the diff where required. Report severity, file:line, concrete failing scenario and minimal fix. Keep known holds separate from new findings. Do not edit, push, open PRs, dispatch CI, contact others or relax tests. State actual runtime model identity.

PR text draft follows.

Page, source and version reads match reference engines through typed Rust storage members.
Part 8 builds on part 7 and includes the accepted parts 5 and 6 prerequisites.
This is a PR text draft only; do not open a PR until the open-PR limit and landing gates clear.

## Scope

Parts 8.1–8.7: typed read/member coverage, engine parity, source and privacy boundaries, parser preservation, and transaction settings. Frozen review head and composed trial are recorded in the part 8 review packet.

## Verified fixes

8.5: alias byte ordering, typed unreadable-source check without swallowed refusal, caller-aware private version policy, explicit pending-source response expectations. Three-engine ordinary and managed checks: 32 pass, zero fail. 8.7: markTransactionReadOnly does not change isolation; census transactions call beginSnapshotRead first. Fail-first SQL25001 becomes25006, matching Rust. Marker suites17pass each; snapshot tests2pass per engine.

## Gates and known holds

Byte-identical output remains required. CJK search retains the reference typed refusal; no claim of positive CJK equality. Do not relax pins or tests. Inherited belief-purge raw callers route to part5. Registry suite results and Gemini carbon/neon findings remain pending. Any post-review fix requires a fail-first/revert check. No pushes before both model reports. No PR, CI dispatch or merge is authorized by this draft.

## Dependency base

Order: parts5,6,7,8,9. Test composition is local trial only, not landing clearance. Own source/test deltas and inherited deltas remain separate in the review packet. No-undo must pass against origin/master at the final candidate.
