# Part 8 evidence for checkpoint c7aa6312c6 (item 8)

Evidence branch only. Never merge it. Base: c7aa6312c6 = vorflux/part8 = vorflux/part8-links.
c7aa6312c6 = e046d2830d (accepted checkpoint) + e61dc4f6d3 + 8fefb79af0 + c7aa6312c6.

- e61dc4f6d3: hand-port of listExactIdentityCandidates, rankEntities and readRankCoverage
  (donor fu-5.3-rust 2a03914192: d53e563951, ee84414555).
- 8fefb79af0: `cherry-pick -x 313c718d2d` (ranking reads move to src/core/engine-sql/cli-reads-ranking.ts).
- c7aa6312c6: drops the two silent-read-catches baseline rows that item 8 retired (see below).

All parity runs use `pt.sh`: PGLite, Postgres, and the Rust arm (`GBRAIN_TEST_RUST_ARM=1`,
`GBRAIN_TEST_RUST_ADDON_REQUIRED=1`). Addon: built from the 8fefb79af0 Rust source (the Rust source is
unchanged from db71e0ae29 to c7aa6312c6 except one doc file). Item 8 has no Rust source change, so one addon
serves the red, green and revert-red arms.

Postgres arm: from this checkpoint on, the Postgres arm runs on the pinned image
`pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f`
(Debian 12.15, glibc 2.36, PostgreSQL 16.16; logs/pg-pin-env.txt). This is the digest that
.github/workflows/e2e.yml pins. The item 8 red/green/revert-red arms ran on a local apt PostgreSQL 17.10
(Ubuntu glibc 2.39) before the switch; the checkpoint targeted run and every later run use the pin.

## Item 8: test/engine-parity/rank-identity-members.test.ts

| Log | Tree | Result |
|---|---|---|
| logs/item8-red.log | e046d2830d source + the new test and test/postgres-unit-arms.txt from 8fefb79af0 | 0 pass / 13 fail (`engine.listExactIdentityCandidates is not a function`); Rust 0/0/0 |
| logs/item8-green.log | 8fefb79af0 | 13 pass / 0 fail; Rust 11 equal, 0 refused, 0 diverged |
| logs/item8-revert-red.log | 8fefb79af0 with `git diff e046d2830d 8fefb79af0 -- src rust` reversed | 0 pass / 13 fail; Rust 0/0/0 |

Rerun on the pinned Postgres digest (484e8380, glibc 2.36), same trees and addon:

| Log | Tree | Result |
|---|---|---|
| logs/item8-red-pin.log | as item8-red.log | 0 pass / 13 fail (11 `is not a function`); Rust 0/0/0 |
| logs/item8-green-pin.log | 8fefb79af0 | 13 pass / 0 fail; Rust 11 equal, 0 refused, 0 diverged |
| logs/item8-revert-red-pin.log | as item8-revert-red.log | 0 pass / 13 fail (11 `is not a function`); Rust 0/0/0 |

The previous owner's red log (evidence-7, logs/item8-red.log) showed 0/12; the test file now has 13 tests
(the includeMarked refusal unit test), so this red is 0/13.

## Item 8: silent-read-catches baseline (c7aa6312c6)

The first full verify at 8fefb79af0 failed one check, check:silent-read-catches: two baseline rows were stale
(`src/core/ops/graph-rank.ts#rank_entities.handler` and `#readRemoteCoverage`, capability_refusal_swallowed,
baseline 1, actual 0). Item 8 made both catches rethrow a capability refusal first, so both sites fell to 0.
The baseline only falls; c7aa6312c6 deletes the two rows. The checker is unchanged.

| Log | What | Result |
|---|---|---|
| logs/item8-silent-red.log | 8fefb79af0, old baseline | rc 1, 2 stale rows |
| logs/item8-silent-green.log | c7aa6312c6 | rc 0 |
| logs/item8-silent-revert-red.log | item 8 source reverted (e046d2830d src), new baseline | rc 1: both sites "baseline 0, actual 1" |

## Checkpoint runs

- logs/ckpt-8fefb79af0.out, logs/ckpt-8fefb79af0-postmerge-summary.tsv (every postmerge step 0 except
  `silent` 1, the stale rows above; regen:all 0, plugin 0, tsc 0, dirty 0), logs/ckpt-8fefb79af0-gates-SUMMARY.txt
  (every gate 0, verify 1 = the same check), logs/ckpt-8fefb79af0-verify.log.
- logs/ckpt-8fefb79af0-targeted.log: 52 files (the 38-file checkpoint 7 list plus the item 8 list) on 3 arms,
  Postgres on the pin: 1156 pass / 0 fail. Includes part5-lineage-closed-direct (33/0).
- logs/ckpt-c7aa6312c6-gates-SUMMARY.txt and logs/ckpt-c7aa6312c6-verify.log: master-preserved, module-size,
  function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes, tsc and
  full verify (GBRAIN_VERIFY_TIMEOUT=600, 112 checks) all 0.
- logs/ckpt-c7aa6312c6-fmt.log (`cargo fmt --check` 0) and logs/ckpt-c7aa6312c6-clippy.log
  (`cargo clippy --all-targets --locked -- -D warnings` 0).
- The three allowed part 7b verify reds are now green: check:engine-sql-brands, check:test-isolation and
  check:newlines all pass inside the verify above.
- logs/ckpt-8fefb79af0-pm-plugin.log: check:openclaw-plugin 0. See "541ecd0a38" below.

## Named red: test/part7-repair33-caller-bytes.test.ts (inherited from part 7b, not part 8)

logs/r33-c7aa6312c6.log: 11 pass / 2 fail on the Rust arm (`tx.listRekeyLosers is not a function`,
`tx.readPurgeReplaySchema is not a function`). Cause: part 7b commits 1d02b0138f and 9687689838. Owner: part 7b.
The file is not edited here.

## Named limit: part5-lineage-closed-direct `shadow_seed_fingerprint_context` on glibc 2.41

The [postgres] arm of test/engine-parity/part5-lineage-closed-direct.test.ts failed with
"the primary's lower() or [[:space:]] differs from the en-us-v1 table at 27 code point(s)
(U+1C89, U+A7CB, U+A7CC, U+A7DA, U+A7DC)" (evidence-7 logs/lineage-base-e046.log). The test file is identical
on origin/master 1cbb948a85, e046d2830d and c7aa6312c6.

| Log | Postgres | Tree | Result |
|---|---|---|---|
| logs/lineage-pin-e046.log | pinned 484e8380 (glibc 2.36, PG 16.16) | e046d2830d | 33 pass / 0 fail; Rust 1/0/0 |
| logs/lineage-pin-8fefb79af0.log | pinned 484e8380 | 8fefb79af0 | 33 pass / 0 fail; Rust 1/0/0 |
| logs/lineage-pin-master-1cbb948a85.log | pinned 484e8380 | origin/master (no Rust arm) | 33 pass / 0 fail |
| logs/lineage-aptpg17-glibc239-8fefb79af0.log | apt PG 17.10, Ubuntu glibc 2.39 | 8fefb79af0 | 33 pass / 0 fail |
| logs/lineage-float-glibc241-e046.log | floating `pgvector/pgvector:pg16` = sha256:e6d8e5e3 (Debian 13.8, glibc 2.41, PG 16.16; logs/pg-float-env.txt) | e046d2830d | 17 pass / 1 fail: the same 27-code-point error |
| logs/lineage-float-glibc241-master-1cbb948a85.log | floating e6d8e5e3 | origin/master (no Rust arm) | 33 pass / 0 fail |

Finding: the failure follows the C library, not the code. On glibc 2.36 and 2.39 it passes on master,
e046d2830d and part 8. On glibc 2.41 (the floating tag now resolves to Debian 13) it fails on e046d2830d.
Master passes there only because master runs no Rust arm, so it never reaches the shadow seed; the check
(src/shadow/seed-fingerprint-context.ts) and the en-us-v1 table are master code (dfb7117222, #11227).
Owner: the test environment and master's en-us-v1 fold table. Named limit: a Postgres primary on glibc 2.41+
refuses the shadow seed and fails closed ("no rows were imported"). Not part 8's.

## 541ecd0a38 (OpenClaw plugin bundle) is already covered

541ecd0a38 only regenerates plugins/gbrain-context-engine/index.js, against the donor tree. The bundle is
generated output, so its bytes depend on the tree. On part 8, 313c718d2d (in 8fefb79af0) moves the ranking reads
into src/core/engine-sql/cli-reads-ranking.ts, out of the bundle's import graph: e046d2830d..c7aa6312c6 has no
plugins/ diff, and the bundle holds 0 occurrences of rankEntities or listExactIdentityCandidates. Part 8's bundle
was last regenerated by b4b57d92b0; regen:all and check:openclaw-plugin are 0 at 8fefb79af0, so the bundle matches
the generator. regen:all fails on e61dc4f6d3 alone ("Browser build cannot import Bun builtin") and passes from
8fefb79af0, which is why the cherry-pick lands with the hand-port.

## B1 (source lines, src + rust; tests and fixtures excluded)

- own, prior: +38/-15
- own, item 7 plus the two c1-unit4 fixes (76ff565473..e046d2830d): +409/-177 (tests +230/-14)
- own, item 8 (e046d2830d..c7aa6312c6): +127/-24 (tests +416/-13; docs and baselines +8/-12)
  - hand-port e61dc4f6d3: +123/-24; cherry-pick -x 313c718d2d on top: +34/-30
- carried: imp +177/-45, flagreg +66/-18
- inherited: 7b +6100/-828

# Checkpoint 2326a906e9 (G5-40 and the shadow-off-cost red)

2326a906e9 = c7aa6312c6 + merge of vorflux/part8-g540 466c1aed65 (a3a6330258, no conflicts) + merge of
vorflux/part8-sof f6b7749aed (no conflicts). Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+
Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

## G5-40: the Rust-arm check ignores a refusal from a declared member the case never called

| Log | Tree | Result |
|---|---|---|
| logs/G540-green-a3a6330258.log | a3a6330258 | test/rust-arm-harness.test.ts 13 pass / 0 fail |
| logs/G540-revert-red.log | a3a6330258 with test/engine-parity/harness.ts from c7aa6312c6 (old capability set) | 12 pass / 1 fail: "FALSE PASS 3" |

Full sweep: all 344 files under test/engine-parity/ on 3 arms, addon from the 8fefb79af0 Rust source, Postgres on
the pin. Baseline at 8fefb79af0 (sweep-base-8fefb79af0/) and fix at a3a6330258 (G540-sweep-a3a6330258/), each with
summary.tsv (file, rc, pass, fail) and one log per file. All 344 files were rerun because the base, the addon and
the Postgres image all changed since the partial sweep on evidence-7.

- "never called" flips: 0 (`grep -rl "never called"` finds no log).
- Rust tallies: baseline 1519 equal / 247 refused / 0 diverged; fix 1520 / 247 / 0. coverage.test.ts has no Rust
  tally line in either sweep.
- Files that changed state: 1 of 344, test/engine-parity/retrieval-coverage.test.ts. Baseline rc 1 (4 pass / 1 fail,
  Rust 4/0/0), fix rc 0 (5/0, Rust 5/0/0). Cause: environment, not G5-40. The failing case is the [postgres]
  "readProjectionReadinessGeneration advances after a page write": `before` was null. The generation returns null
  unless `pg_snapshot_xmin(pg_current_snapshot()) = pg_snapshot_xmax(...)`, which is cluster-wide: the two sweeps
  ran at the same time on the same Postgres server (different databases), so an open transaction in the other
  sweep read as "a page write in flight". Reruns: rc-base-pin2-{1,2,3}.log and rc-base-fresh.log (8fefb79af0,
  5/0 each), rc-g540-pin2-{1,2,3}.log (5/0 each). The SQL is master code (src/core/engine-sql/retrieval-coverage.ts).

## shadow-off-cost red (introduced by 9fb1301e72)

listSharedSkillFollowSources matched the `/shadow|follow/i` check in test/helpers/shadow-off-cost.ts
(expectSameEngineObject). f6b7749aed renames it to listSharedSkillEnrollableSources in every layer (facade, SQL,
Rust store and napi, Rust member map, store member, member-access, confirming-reads, caller, coverage, goldens,
census). The helper is unchanged, so the check is as strict as before. Not on master, so no master surface changes.

| Log | Tree | Result |
|---|---|---|
| logs/sof-red-c7aa6312c6.log | c7aa6312c6, e2e Postgres twin | 3 pass / 1 fail: Received "listSharedSkillFollowSources" |
| logs/sof-pglite-8fefb79af0.log | 8fefb79af0 (same member surface), PGLite twin test/shadow-off-cost.test.ts | 3 pass / 1 fail |
| logs/sof-green.log, logs/sof-pglite-green.log | f6b7749aed | 4 pass / 0 fail each |
| logs/sof-revert-red.log, logs/sof-pglite-revert-red.log | f6b7749aed with its src and rust diff reversed | 3 pass / 1 fail each, same name |
| logs/sof-parity-green.log | f6b7749aed + its addon: shared-skill-members (Rust 16/0/0), coverage, surface, rule409, confirming-reads, both shadow-off-cost twins | 80 pass / 0 fail |
| logs/sof-cargo-test.log | gbrain-store shared_skill_members + shared_skill_catalog | 13 passed |

## Checkpoint run at 2326a906e9

- logs/ckpt-2326a906e9.out, -postmerge-summary.tsv (every step 0, dirty 0), -gates-SUMMARY.txt (every gate 0,
  verify 0), -verify.log, -fmt.log (0), -clippy.log (0).
- logs/ckpt-2326a906e9-targeted.log: 57 files (checkpoint 8 list + rust-arm-harness, shared-skill-members, both
  shadow-off-cost twins, retrieval-coverage) on 3 arms with the f6b7749aed addon: 1202 pass / 0 fail.
- Named red, inherited from part 7b: test/part7-repair33-caller-bytes.test.ts (logs/r33-c7aa6312c6.log).

## B1 for this checkpoint (src + rust)

- own, G5-40: +0/-0 (tests +24/-2)
- own, shadow-off-cost rename: +21/-21 (tests and goldens +14/-14)

## Preparation-deadline fix (2c8a85558b) and checkpoint 5af244378f

Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

| Proof | Result | Log |
|---|---|---|
| Unit red (2326a906e9 + new CALLS rows) | 32 pass / 3 fail | logs/prepguard/prepguard-unit-red.log |
| Unit green (2c8a85558b) | 35 / 0 | logs/prepguard/prepguard-unit-green.log |
| Unit revert-red (src at 2326a906e9) | 32 / 3 | logs/prepguard/prepguard-unit-revert-red.log |
| Guard e2e red (2326a906e9) | 47 / 1 (listSourceRecords, readRetiredChunkVectors) | logs/prepguard/prep-red-2326a906e9.log |
| Guard e2e green | 48 / 0 | logs/prepguard/prep-green.log |
| Guard e2e revert-red | 47 / 1 | logs/prepguard/prep-revert-red.log |
| Deadline e2e green | 9 / 0 | logs/prepguard/prep-deadline-green.log |
| Checkpoint 5af244378f: 68 files targeted, 3 arms | 1369 / 0; gates, verify, tsc 0 | logs/ckpt-5af244378f-* |

## Part 7b cb7f780e47 merge, checkpoint cd39de1ca1

Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

- cd39de1ca1 = plain 2-parent merge of 5af244378f and cb7f780e47. Five conflicts, all generated or list files.
- adapter-digests.generated.ts, coverage.tsv and rust-engine status.md: ours taken, then regenerated by their generators (build-adapter-digests.ts, coverage.ts --write, build-rust-engine-status.ts). regen:all then changed nothing.
- postgres-unit-arms.txt: the sorted union (scripts/postgres-unit-arms.ts accepts the order; check:postgres-lanes 0).
- RUST_STORE_CRATE_BOUNDARIES.md: conflicted Appendix A rows take count and first-4 items from the merged `--edges` output; the kind rows take ours + theirs - base (9f7deeca95); the total is the merged `--edges` sum (8,900 over 683 pairs = 8,881 + 8,873 - 8,854). Every Appendix A count matches the merged edges (resolve-boundaries-doc.py, edges *.tsv). Checker: ok, 8900 imports; boundary test 281/0.
- Targeted run, 83 files, 3 arms: 1604/0, including test/part7-repair33-caller-bytes.test.ts 13/0 (the 7b stub fix closes the named red) and test/engine-swap-cli.test.ts 48/0. All gates, verify and tsc 0. fmt 0, clippy 0.

## Boundary-doc row fix (a2f5fed0c2) on top of checkpoint cd39de1ca1

Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

- a2f5fed0c2 = one new commit on cd39de1ca1 (no amend, no force). It changes only the imported-items cells of ten Appendix A rows in docs/designs/RUST_STORE_CRATE_BOUNDARIES.md (+10/-10).
- Procedure: prep.py puts the part 7b side of each of the ten conflicted rows back. Then docrows.py (part 7b's generator, copied from the part 9 handoff evidence) renders each row against the live `--edges` scan of the merged tree (edges-cd39.tsv). docrows.log lists the nine rows it re-rendered; list_reads -> cli_reads already matched.
- All ten conflict rows now equal the docrows rendering. Empty items cells: 59, the same as part 7b (was 56 at cd39de1ca1). link_queries -> pages, takes -> pages and cli_reads -> facts stay blank, because docrows renders them blank.
- Site counts, the 8,900 total and the kind table are unchanged. Everything above Appendix A is byte-identical to part 9 26fb4834a6 (before-appendix-vs-part9.diff is empty).
- Appendix A vs part 9 26fb4834a6 (appendixA-vs-part9-26fb4834a6.diff): five rows differ (list_reads -> cli_reads, link_queries -> sources, facts -> keyword, cli_reads -> aliases, cli_reads -> facts). The imports of these five pairs are identical in both trees (edges-part9-26fb4834a6.tsv vs edges-cd39.tsv). Part 9 keeps the part 8 side cells for these rows; docrows does not re-render them there because their site counts match. The a2f5fed0c2 cells are the docrows rendering.
- Boundary check: ok, 556 files, 8900 imports. Boundary tests 281/0. Postmerge, all gates, verify and tsc 0 (gates/SUMMARY).

## Work in progress at handoff 5: w82m merge 72bca24b1c and w85 merge 9f4496c547 (not checkpoints)

Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).

- vorflux/part8-w82merge2-wip = 72bca24b1c = plain merge of a2f5fed0c2 and part8-w82m ac76ed1dc3. Not accepted, not on part8.
- ckpt-72bca24b1c/ (testlist-ckpt12.txt, 124 files): postmerge 0, every gate 0 except verify 1. Targeted run 2233 pass, 3 fail, all in test/search-post-rerank-concurrency.test.ts (search returns no rows). The same file passes 7/0 alone on PGLite at the merge and at ac76ed1dc3 (w82m/w82h-rerank.log, w82m/w82m2-rerank-pglite.log). Cause not yet found.
- verify fails 3 of 112 checks (ckpt-72bca24b1c/verify-failing/): core-world-reads (module-level WeakSet `pausesHeld` in eval-harness-reads.ts), chunk-visibility (3 stale rows that may only shrink), engine-sql-dynamic (6 splices in eval-harness-reads.ts:173 and memory-mutation-reads.ts:122). w82h-checks/ shows the same 3 checks red at the w82m head ac76ed1dc3: they are carried, not caused by the merge.
- vorflux/part8-w85merge-wip = 9f4496c547 = plain merge of 72bca24b1c and part8-w85 8318f20ff5. w85/ holds the conflict resolver (resolve.py), the boundary-doc render (docrows.log, render-check.py/.log: 683 rows, 59 empty, one row differs from a fresh render: trust -> generations keeps the "+7" tail written in 8318f20ff5's line), postmerge, gates without verify (0 after test/forget-expiry-zone.test.ts joined test/postgres-unit-arms.txt), tsc 0, addon build 0, fmt 0, clippy 0. No targeted run and no verify yet.
