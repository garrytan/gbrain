# Part 7 rotation handoff

WIP ONLY. Remove this file before a PR. No PR opened.

## Head and ancestry

Implementation head: `634ba52df4523b21c492796845e903a4c01238c0`. This file is a separate child commit; obtain branch delivery head with `git rev-parse HEAD`. Branch: `vorflux/part7-r3-handoff`. Direct cut on Part 6 `1e39bb86ed89f253fdcc0ba098709a8e54c9dbf7` (PR https://github.com/garrytan/gbrain/pull/11343), which merges 1b63b27103 and master dfb7117222. No merge or commit was in progress when rotation arrived.

Latest ruling EMBER-p7-rotate-r3 authorizes plain WIP commits and ONE push to this NEW branch only, no PR. It supersedes the immediate publication hold for this handoff only. Real /ship has NOT run; this branch is NOT READY. Next owner waits for the supplied fixed Part 6 head, merges it once with --no-ff or rebuilds directly on it, and preserves Part 6/master semantics. Do not rebase, amend, reset, stash, force-push, merge PRs, enable auto-merge, dispatch CI, post GitHub comments or contact Minder.

## Merge and generated outputs

Expected overlap: Part 6 seed test fix; preserve explicit fingerprint context. Prior port conflicted in engine roots/contracts, Rust registry, SQL scanner helper, raw-SQL baseline, generated status/adapter digests/SQL classification. Keep ALL base facade-members.ts content: old Own33 filenames collided with base hundreds-method facades. Own33 now installs separate descriptors. Preserve both TSV inventories; use owning generators, not manual unions. Raw-SQL baseline currently keeps base rows and shrink-only old Own33 values; still needs owning prune.

Boundary allowlist/domains unchanged. Repair native implementation sits under facts/part7_repair33.rs, NOT a new root domain. Latest check:543 files,8748 cross-domain import sites,685 pairs. Doc Appendix A updated to exact edge counts; category totals6302+325+103+105+1849+64=8748. Run `node rust/scripts/check-store-boundaries.mjs --edges` and boundary test after merge. Do not raise ceilings.

Run owning regen: Bun1.4.4 first on PATH, regen:all (goldens as needed), generated status/adapter digests/classification, coverage and tally generators, plugin build. Preserve both lists if C1a PR11342 overlaps test/part5-rule409-surface-absence.test.ts; second lander owns conflict unless directed. No todo-only test files.

## Each of the 33 conversions

All33 implemented in this commit. Each previously had isolated fail-first proof on old25db; current pre-fixed-Part6 three-engine scoped run passed. No final-head proof exists.

| Member | Status | Primary test |
|---|---|---|
| `clearConversationPageFacts` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `deleteConversationOutcomeRows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `expireAndDetachFact` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `expireFactInPlace` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `expireFactsByIds` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `factsOrAliasesMayMatch` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `installFactEmbeddings` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `linkConversationFact` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `lockPageById` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `maxConversationRowNum` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `moveConversationSourceWindows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `narrowConversationExpiredCopies` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `placeRelinkedFact` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `scanUnfencedFactRows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `setFactSupersededBy` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `stampConversationSourceWindows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `updateFenceFactCells` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `adoptFactIntoFence` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `clearFenceHoldRows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `moveKeptFactRows` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `setRowTrustTier` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-facts21.test.ts |
| `replayPagePurges` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `restoreArchivedSource` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `writeReasonPurgeTombstones` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `expireCapturedFacts` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `insertImpactLogRow` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `reattributeSessionFacts` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `rehomeEntityFacts` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `replaceOpCheckpointAtVersion` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `restoreOntologyFact` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `retireSessionTakes` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `deriveAccessReaders` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |
| `rewriteTimelineRow` | done; tested before required Part6 fix; final retest open | test/engine-parity/part7-repair33.test.ts |

Checkpoint/replay also have part7-repair33-checkpoint.test.ts and part7-repair33-replay.test.ts. Contract/pins/abort/adapters/caller tests: test/part7-facts-{master-sql-pin,member-isolation,rust-adapter,sql-abort,caller-output-capture}.test.ts and test/part7-repair33-{master-sql,request-abort,rust-adapter,caller-bytes}.test.ts.

## Complete scope is NOT done

Own33 is not complete Part7. Static audit finds251 assigned methods,38 current contracts,213 missing. Historical54 is only an intersection;21 of54 still lack surfaces. The full frozen audit below records donor sources and exact missing repairs. No runtime proof exists for full7.1–7.6.

| Cut | Assigned/current/missing | Status and test guidance |
|---|---|---|
|7.1|86/19/67|open; Own21 subset tested; full closure untested|
|7.2|53/5/48|open; five Own33 subset tested; matcher hold lifted but preserve new master fold|
|7.3|19/4/15|open; repair33/replay subset tested; purge closure incomplete|
|7.4|58/8/50|open; fence-field fix still missing; facts_rows_by_ids_shape.rs donor regression|
|7.5|30/2/28|open; repair33 two subset tested; remaining closure incomplete|
|7.6|5/0/5|open; horizon methods missing; donor497bc19 recovered, no newbase runtime proof|

## Open rulings and final delivery

- EMBER-part7-own-33: Part7 owns all33 typed conversions, master SQL/binds/output are oracle. No SQL escape, no new API/config/error. Approximately15K own source ceiling; stop and propose7a/7b if exceeded. Original scope also includes full7.1–7.6 extraction.
- EMBER-part7-part5-landed: use actual landed Part5 behavior, not old stand-in prerequisites. Historical54 excludes488 prerequisite and62 later-Part names. No broad donor hubs or four returned-store factories.
- EMBER-p7-go-on-p6-1e39bb: complete extraction on exact final Part6 base, direct cut chosen; final one normal non-draft stacked PR based vorflux/part6a-cut, name PR11343 and say it builds on Part6. Required dated owner go-ahead; no private names/Slack IDs in public PR.
- EMBER-p7-p6-seed-fingerprint:1e39 alone fails addon-required because Part6 seed fixture lacks context; Part6 owner fixes it. Next owner integrates supplied fixed head before PR. shadow_seed requires fingerprint context BEFORE importing rows. Copy master's configureSeedFingerprintContext pattern with same seed ID; add no API or bypass.
- Fresh addon: rebuild from exact merged source BEFORE any GBRAIN_TEST_RUST_ARM=1 run. Do not reuse the currently built pre-fix addon.
- Required PR text: fence-field fix7.4; owner-identity privacy fix; refusal loss table45; capability-floor removal reason AND restoration condition; type-group move; Chronicle pin updates; Track2 conversion33. These text items do not mean implementation exists. See gap audit.
- Run requested final checks before push: targeted3engines33+7.1–7.6; bun run verify and boundary test; scripts/ci-census-tests.sh --run 1 2 and --run 2 2; bun run check:regen-all and typecheck; bun scripts/check-master-preserved.ts --no-fetch --head <new>; bun test test/scripts/rust-ci-evidence.test.ts; cargo fmt --check; cargo clippy --all-targets --locked -- -D warnings in rust/.
- Real gstack /ship required before READY. Then report exact head, ancestry, resolutions, PR URL, checks, B1 and HOLD. Outside review pair belongs to coordinator; no self-merge/Minder/comments/CI dispatch.

## Accounting so far

Against exact1e39 base: **+1852/-219** production text lines in54 changed files. Gross additions include imports/comments/blanks and inline Rust tests, exclude separate test trees. Count is a conservative Own33-current-tree number, NOT full Part7 extraction. Inherited base production text under src/ and rust/crates/ is **1437100 lines**, separate and NOT charged as own additions. This uses ts/rs/sql files, excludes rust/crates/**/tests/. Full extraction still needs recomputation including any other production formats. Old provisional4522 and extraction2177/repair471/conversion1874 refer to old25db sources, not a complete applied newbase union.

## Setup and local-only material

Exact gstack install used: `bash /code/garrytan/gstack/vorflux/install.sh`
Installed main3d086382832aa8835f8c9f0d30fe4e0db19f469e, receipt VORFLUX_INSTALL: ok git=fast-forwarded bun=ok. Skill check: `bash /code/garrytan/gstack/capy/skill/gstack/scripts/install.sh --check --for ship`; gstack: ok1.109.3.0 for=ship. Read vorflux/factory.md and ship/DRIVER.md. GSTACK_HOST=vorflux, GSTACK_PREGATE_CI_CARRY=1; GPT login helper /memory/scripts/vorflux-gpt-review.sh before workflow. No ship run yet.

Approved plan /code/.plans/part7-own33-track2.md; approved run /code/.plans/part7-own33-autoplan/run.json, gate_rev1 receipt a-ccf4f6a89608. Do not replan approved direction. Standing rules: read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full; pass this requirement to each agent/child.

Bun1.4.4: /home/ubuntu/.gstack/runtimes/bun/1.4.4/bun. node_modules symlink points to held integration. Synthetic PostgreSQL16 en_US.utf8 port55434 DB gbrain_part7_test; PgBouncer56543. Database tests require GBRAIN_TEST_ALLOW_DATABASE_URL=1. Final addon in rust/target/addon is local-only, stale after merge.

All old worktrees are local preservation inputs, not assumed remotely pushed. Held /code/part7-track2-integration at25db contains uncommitted Own33 source provenance; new final commit preserves integrated source. /code/part7-1 has local test-only+12/-3. Partial literal graph snapshots live under /var/tmp/part7-actual-manifest-snapshots/7.1..7.5; mixed /code/part7-actual-candidate is NOT runnable/full candidate. Original manifest and applied/rejected patches under /code/.generated_artifacts/part7-actual-base-manifest-candidate/. No7.6 snapshot; exact donor available per audit. Do not silently lose unpushed local inputs.

Worktree/head inventory at handoff:
```text
worktree /code/garrytan/gbrain
HEAD d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8
branch refs/heads/master

worktree /code/part7-1
HEAD 03be5f4b9eca2a071edc1e3143be95e255664744
branch refs/heads/vorflux/part7-1-facts

worktree /code/part7-2
HEAD 4163032dd53800224b82a79d4688755c481575b2
branch refs/heads/vorflux/part7-2-facts

worktree /code/part7-3
HEAD 34645f20ffa1a751e3fc8faebe8668f6317a56a9
branch refs/heads/vorflux/part7-3-purge

worktree /code/part7-4
HEAD 3a9c3bbbf8c0c18cbb3bd87617f2c70146a79510
branch refs/heads/vorflux/part7-4-repair

worktree /code/part7-5
HEAD 29cb5cd04f2b9a957d2850d9d3980a99dc5a2fd3
branch refs/heads/vorflux/part7-5-repair

worktree /code/part7-actual-candidate
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
branch refs/heads/vorflux/part7-facts-base-candidate

worktree /code/part7-chronicle-phase-proof
HEAD e77cf28989afdd872bb6800ab10704b7b60a4855
detached

worktree /code/part7-chronicle-proof
HEAD 191eca44d1761c3855413e2f16cf15246c885d7f
detached

worktree /code/part7-final
HEAD 634ba52df4523b21c492796845e903a4c01238c0
branch refs/heads/vorflux/part7-r3-handoff

worktree /code/part7-handoff
HEAD f90ae76aaf61516226a47d7534b69b1eafe839a3
branch refs/heads/vorflux/part7-handoff

worktree /code/part7-later-72
HEAD e5479c8596c34f39edb7561483c1639b29f29534
branch refs/heads/vorflux/part7-later-72-guard

worktree /code/part7-later-73
HEAD 7a89230e7b89159b152b646b53949da4824681f0
branch refs/heads/vorflux/part7-later-73-guard

worktree /code/part7-later-74
HEAD 1957a298e00bd988612982095afd90e8867ad5b0
branch refs/heads/vorflux/part7-later-74-guard

worktree /code/part7-later-75
HEAD a0cc36747adedf18b1dcbd53c203316684a0835e
branch refs/heads/vorflux/part7-later-75-guard

worktree /code/part7-later-75-cron
HEAD a0cc36747adedf18b1dcbd53c203316684a0835e
branch refs/heads/vorflux/part7-later-75-cron

worktree /code/part7-later-top-tests
HEAD 5ca8442af91d3ffd903f6f07e3be60e11827c76f
branch refs/heads/vorflux/part7-later-top-tests

worktree /code/part7-master
HEAD d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8
detached

worktree /code/part7-own21-caller-capture
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
branch refs/heads/vorflux/part7-facts-caller-output-proof

worktree /code/part7-recall-guard-fix
HEAD e5479c8596c34f39edb7561483c1639b29f29534
branch refs/heads/vorflux/part7-recall-guard-fix

worktree /code/part7-registry-fix
HEAD 7dae5e904d7929f56d062b3fe382e34d5a8f5786
detached

worktree /code/part7-registry-master
HEAD d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8
detached

worktree /code/part7-registry-owner-current
HEAD 4e1b8de676e93341324024022e3301d0169deda8
detached

worktree /code/part7-registry-scope5
HEAD 71b6aa1c710e691dbd9105fda1b8838cd684a7ab
detached

worktree /code/part7-regression-rule1-75
HEAD a0cc36747adedf18b1dcbd53c203316684a0835e
detached

worktree /code/part7-regression-rule1-cut3
HEAD 7a89230e7b89159b152b646b53949da4824681f0
detached

worktree /code/part7-remove-link-cut1
HEAD 646a83c1fc7c7a3e455a45c18d6054d5f7856ec9
detached

worktree /code/part7-remove-link-cut2
HEAD e5479c8596c34f39edb7561483c1639b29f29534
detached

worktree /code/part7-remove-link-owner
HEAD 9bf4a4971d7dbb3de785ccae00849edf57972713
detached

worktree /code/part7-remove-link-standin67
HEAD e3ece1a2b6786ab0180f454774b648b094ee613e
detached

worktree /code/part7-remove-link-standin68
HEAD a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe
detached

worktree /code/part7-track2-facts
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
branch refs/heads/vorflux/typed-fact-callers

worktree /code/part7-track2-integration
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
branch refs/heads/vorflux/typed-fact-repair-integration

worktree /code/part7-track2-repair
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
branch refs/heads/vorflux/typed-repair-callers

worktree /code/part7-v2-callers
HEAD a400b9bf2ae8d175722b023ccdcd75e768d388a6
branch refs/heads/vorflux/part7-v2-callers

worktree /code/part7-v2-moves
HEAD a400b9bf2ae8d175722b023ccdcd75e768d388a6
branch refs/heads/vorflux/part7-v2-moves

worktree /code/part7-v2-writers
HEAD a400b9bf2ae8d175722b023ccdcd75e768d388a6
branch refs/heads/vorflux/part7-v2-writers

worktree /code/part7-verify-71
HEAD 646a83c1fc7c7a3e455a45c18d6054d5f7856ec9
detached

worktree /code/part7-verify-72
HEAD e5479c8596c34f39edb7561483c1639b29f29534
detached

worktree /code/part7-verify-73
HEAD 7a89230e7b89159b152b646b53949da4824681f0
detached

worktree /code/part7-verify-74
HEAD 1957a298e00bd988612982095afd90e8867ad5b0
detached

worktree /code/part7-verify-75
HEAD a0cc36747adedf18b1dcbd53c203316684a0835e
detached

worktree /code/part7-verify-master
HEAD d4ea2d097a7937f4a428612b8d3ec2c8466c0cf8
detached

worktree /var/tmp/chronicle-a-master-ad47
HEAD ad47a64a50a6eebc2030f42d9c6c850cef043458
detached

worktree /var/tmp/chronicle-a-master-e77
HEAD e77cf28989afdd872bb6800ab10704b7b60a4855
detached

worktree /var/tmp/part7-B2-live-baseline
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-actual-manifest-snapshots/7.1
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-actual-manifest-snapshots/7.2
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-actual-manifest-snapshots/7.3
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-actual-manifest-snapshots/7.4
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-actual-manifest-snapshots/7.5
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-case-master
HEAD ad47a64a50a6eebc2030f42d9c6c850cef043458
detached

worktree /var/tmp/part7-case-master-9fa8
HEAD 9fa8fa5ee338326501ac967f37d95958f05bf05e
detached

worktree /var/tmp/part7-case-part5
HEAD 3abb803963239f7a3a486b6ad8c45bbe15dffd5f
detached

worktree /var/tmp/part7-case-part6
HEAD 5db75c1cd8484fd292b4198f50c37ae1ee1f351b
detached

worktree /var/tmp/part7-case-part6a-25db
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

worktree /var/tmp/part7-case-part6a-4e1b
HEAD 4e1b8de676e93341324024022e3301d0169deda8
detached

worktree /var/tmp/part7-repair33-baseline
HEAD 25db6a93d986527be4c39eacc4ca916dbe6eb8ba
detached

```

## Latest test report (embedded for machine-independent handoff)

OVERALL STATUS: PARTIAL
BLOCKED REASON: Final Rust-arm evidence must wait for the Ember-owned Part 6 seed-fingerprint fix, then rebuild the addon from the exact merged head and rerun the Rust-arm scope.

# Part 7 local verification

## Scope and status

This is a partial Own-33 verification report. Broader 7.1–7.6, `bun run verify`, census shards, regeneration, typecheck, master-preservation, Rust CI evidence, formatting, and clippy remain intentionally deferred until the final merged integration head.

## Build results

1. Initial native build:

```bash
cd /code/part7-final
PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH" bun run rust:build
```

FAILED. Evidence: `/code/.generated_artifacts/part7-final/16-own33-rust-build.log`.

Root causes were two integration defects: `facts.rs` placed `pub mod part7_repair33;` before the inner-doc block (E0753), and `embed_backfill.rs` imported unavailable/private fingerprint helpers (E0432/E0603). Main corrected both.

2. Rebuild after those corrections:

```bash
cd /code/part7-final
PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH" bun run rust:build
```

PASSED. Built `rust/target/addon/gbrain_engine.linux-x64-glibc.node`. Evidence: `/code/.generated_artifacts/part7-final/18-own33-rust-rebuild.log`.

This addon is not final evidence under EMBER-p7-p6-seed-fingerprint: it predates the required owner-supplied Part 6 seed-fingerprint merge.

## Three-engine verification

Command:

```bash
cd /code/part7-final
DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:55434/gbrain_part7_test' \
GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
GBRAIN_TEST_RUST_ARM=1 \
GBRAIN_TEST_RUST_ENGINE_ADDON="$PWD/rust/target/addon/gbrain_engine.linux-x64-glibc.node" \
bun test --timeout=120000 \
  test/engine-parity/part7-facts21.test.ts \
  test/engine-parity/part7-repair33.test.ts \
  test/engine-parity/part7-repair33-checkpoint.test.ts \
  test/engine-parity/part7-repair33-replay.test.ts \
  test/part7-facts-master-sql-pin.test.ts \
  test/part7-facts-member-isolation.test.ts \
  test/part7-facts-rust-adapter.test.ts \
  test/part7-facts-sql-abort.test.ts \
  test/part7-facts-caller-output-capture.test.ts \
  test/part7-repair33-master-sql.test.ts \
  test/part7-repair33-request-abort.test.ts \
  test/part7-repair33-rust-adapter.test.ts \
  test/part7-repair33-caller-bytes.test.ts
```

PASSED after fixture correction: 190 tests, 936 expectations. Evidence: `/code/.generated_artifacts/part7-final/22-own33-strict-three-engine-and-contracts-retest.log`.

- Facts parity: PGLite/PostgreSQL/Rust each served 22 cases; Rust had 22 equal outcomes, zero typed-refusal stops, zero expected divergences.
- Repair parity: PGLite/PostgreSQL/Rust each served 12 cases; Rust had 12 equal outcomes, zero typed-refusal stops, zero expected divergences.
- Checkpoint and replay parity passed across all three engines.
- SQL pins, adapter contracts, abort guards, member-isolation, and caller-output checks passed.

The first database-backed attempt intentionally stopped before executing tests because `DATABASE_URL` requires the one-shot guard opt-in. The retry above used the repository-mandated `GBRAIN_TEST_ALLOW_DATABASE_URL=1` and the test-shaped synthetic database.

## Test fixture bug fixed

The first opted-in run found a test-fixture failure, not a product behavior failure:

```
[rust] shadow_seed: seed part7-repair33-replay must configure a fingerprint context before importing rows
```

The Rust replay fixture used `importRelation` without binding a source fingerprint context. It failed replay parity and reached assertions while all other scoped tests passed (188 passed, 4 failed). Evidence: `/code/.generated_artifacts/part7-final/20-own33-strict-three-engine-and-contracts.log`.

Test-only fix:
- `test/engine-parity/part7-repair33.test.ts`
- `test/engine-parity/part7-repair33-replay.test.ts`

Both fixtures now call:

```ts
await store.configureSeedFingerprintContext('part7-repair33-replay', 'native-v1');
```

immediately before importing `page_purges`, with the same seed id. This follows the master consumer contract; no production API or guard changed. Focused re-test passed: 13 tests, 190 expectations. Evidence: `/code/.generated_artifacts/part7-final/21-repair33-replay-fixture-retest.log`.

## EMBER seed-fingerprint audit

All Part 7 tests were searched for `importRelation`. Only the two repair replay fixtures above import a relation; both now configure their fingerprint context first.

The fixture convention matches master `dfb711` consumers including `test/rust-engine-store.test.ts`, `test/e2e/shadow-en-us-purge-readiness.test.ts`, and `src/shadow/seed-pieces.ts`: bind a source-specific fingerprint context before import.

Added test-only regression:

- `test/part7-seeded-embedding-withdrawal.test.ts`

It now inserts the withdrawn fact before the seeded withdrawal import, asserts it remains active after import, includes an unwithdrawn eligible control fact, and uses an en_US Unicode fingerprint witness (`Alpha\u0085Beta.`). It checks that only the control reaches stale embedding census/batch. The regression was corrected but not executed after the final fixture rewrite because owner rotation prohibited new test execution.

The originally executed weaker version passed at 1 test / 2 expectations (`/code/.generated_artifacts/part7-final/24-seeded-embedding-withdrawal-regression-retest.log`), but it inserted the fact after import, so insert-time withdrawal behavior could have masked an `embeddable_staleness` defect. That earlier result is not accepted as mutant proof.

No historical/native-only predicate mutation was built or run in an isolated checkout. Therefore discriminating fail-first mutant evidence is MISSING.

## Pending test-only changes for integration

1. `test/engine-parity/part7-repair33.test.ts` — context binding before Rust page-purge fixture import.
2. `test/engine-parity/part7-repair33-replay.test.ts` — same context binding.
3. `test/part7-seeded-embedding-withdrawal.test.ts` — corrected, unexecuted discriminating seeded en_US embedding-withdrawal regression.

Current test-only patch snapshot: `/code/.generated_artifacts/part7-final/25-own33-seed-fixture-tests.patch`.

## Required next verification

After Ember supplies and main merges the Part 6 owner fix:

1. Rebuild the native addon from that exact merged source.
2. Run the full scoped Own-33 command above with the rebuilt addon.
3. Run `test/part7-seeded-embedding-withdrawal.test.ts` with the rebuilt addon.
4. In an isolated own source checkout, substitute the historical/native-only matcher predicate, rebuild a fresh addon, and demonstrate that the corrected seeded regression fails; then restore the corrected source and demonstrate it passes.
5. Only then record final Rust-arm evidence. Do not treat the current pre-Ember addon results as final.

## Unit-test audit

Current Own-33 coverage is substantial and was executed in the scoped suite, but final adequacy remains pending the Ember-head rebuild/re-run. The seeded matcher regression exists as test-only WIP and has not been rerun after its corrected discriminating rewrite. This is an explicit outstanding gap, not a passing claim.


## Frozen gap audit (embedded for machine-independent handoff)

# Part 7 new-base gap audit — owner-rotation handoff

Status: partial read-only findings frozen for immediate handoff. No further audit requested. Findings describe the inspected uncommitted tree, not imminent commits or a verified final head.

## Scope and evidence boundary

- Repository: garrytan/gbrain; integration worktree: /code/part7-final.
- Inspected HEAD/base: 1e39bb86ed89f253fdcc0ba098709a8e54c9dbf7, Part 6 branch vorflux/part6a-cut, https://github.com/garrytan/gbrain/pull/11343.
- Verified ancestor: master dfb7117222d8e4fd86a1e47c0a6159e3587fa143, including #11227 text/withdrawal rules.
- Latest main-agent scope covers 7.1–7.6, approximately 15K own production additions, one stacked PR. This audit does not narrow that scope to Own-33 or the historical54 intersection.
- No repository edits, refs, commits, tests, builds, generators, CI dispatches, or PR mutations performed by this audit. This handoff file is a diagnostic artifact only.
- Preserve actual-base descriptor installation, the 685 boundary allowlist, master SQL/binds, and #11227 WithdrawalMatcher semantics.

## Critical scope gap: 54 is not the complete approved extraction

The historical54 members are an intersection with an older registry failure, not the whole Part 7 manifest. All54 lacked inherited public contracts/facades; current Own-33 supplies33, leaving21.

Original manifest assigns251 distinct PGLite methods. Static current-contract census:

| Cut | Assigned | Present | Missing |
| --- | ---: | ---: | ---: |
| 7.1 | 86 | 19 | 67 |
| 7.2 | 53 | 5 | 48 |
| 7.3 | 19 | 4 | 15 |
| 7.4 | 58 | 8 | 50 |
| 7.5 | 30 | 2 | 28 |
| 7.6 | 5 | 0 | 5 |
| Total | 251 | 38 | 213 |

Present38 = converted33 + embedding-support2 + inherited3 (readFactActivity, listPurgeProbeItems, listHeldGenerationRows). Contract presence is not runtime proof. Finishing only33 or54 does not establish full7.1–7.6 completion.

## Exact21 still absent from current contracts

| Cut | Members | SQL source |
| --- | --- | --- |
| 7.1 | settleFactsReconcile; lockReconcileRevision; selectFactsReconcileDrain | src/core/engine-sql/facts-purge.ts:101,122,131 |
| 7.1 | expireFactsOfGonePages; heldEntityPageDeleted; heldTargetPageLive; heldMoveDue | facts-purge.ts:375,451,468,497 |
| 7.1 | lockSourceShared; lockAgentWritebackSetting | facts-trust.ts:576,612 |
| 7.2 | linkSupersededFact | facts-trust.ts:458 |
| 7.3 | expireFactsByWithdrawal; setPurgeEffectData | facts-purge.ts:344,420 |
| 7.3 | lockApprovedFacts; expireApprovedFacts | repair-applies.ts:110,115 |
| 7.3 | replaceVersionChangeReasons | Helper absent; donor /code/part7-3/src/core/engine-sql/version-reasons.ts:63–72 |
| 7.4 | supersedeDuplicateFacts; linkStruckDuplicateFacts; restoreExtractorFact; moveFactClaimDates; detachFenceRowFacts | repair-applies.ts:43,54,83,97,164 |
| 7.5 | setTakeSupersededBy | takes-reads.ts:249 |

Correction to preliminary board note:20/21 SQL helpers inherited, NOT21. Native names present18/21; exceptions are three lock adapters. lockSourceShared must use the later readSourceMembership native-transaction-view adapter from1031ce247c, not the earlier unconditional no-op. lockApprovedFacts donor validates IDs and relies on store write-transaction serialization.

All21 still need appropriate contract, installed SQL-engine descriptors, Rust TS adapter, registrations/access/IPC/surface metadata, and selected caller closure.

## Other missing manifest-owned leaves

- 7.1 Rust TS: facts-quoted.ts.
- 7.2 SQL: fact-text-repair.ts, label-repair-reads.ts, lost-fence-reads.ts, version-prune.ts. Rust TS: facts-forget.ts. Older forget implementations must not replace #11227 semantics.
- 7.3 SQL: purge-verify.ts. Rust TS: facts-holding-purges.ts, facts-purge-journal.ts, facts-purge-probe.ts, facts-purge-receipt.ts, facts-purge-tx.ts.
- 7.4 SQL: repair-busy.ts. Rust TS: label-line.ts.
- 7.5 SQL: repair-fence-scans.ts.

Historical ownership/extraction evidence: /code/.plans/subplans/part7-realbase-evidence/original-cut-plan.json and /code/.generated_artifacts/part7-actual-base-manifest-candidate/manifests/. Saved old25db applied patches are partial/red snapshots, not runnable new-base transplants.

## Part7.6: ownership and implementation still missing

7.6 is approved scope and remains unimplemented at the inspected public surfaces. Its five owned horizon methods are deleteTakeHorizon, listHorizonScanRows, listTakeHorizons, readTakeClaim, upsertTakeHorizon. Native Store/NAPI implementations are inherited; contracts, SQL helpers, TS adapters, metadata and caller integration are missing.

Sources recovered; missing snapshot is NOT a blocker:

- Isolated donor: https://github.com/garrytan/gbrain/commit/497bc19dd2300e1571a56943738fc33c18f30b50 (12 changed paths; parent e3ece1a2b6786ab0180f454774b648b094ee613e).
- Local combined ownership donor: 523573536e53599c01364dff31b531e00c80e1a3. Do not transplant its whole tree.
- Combined-donor SQL/types block: src/core/engine-sql/takes-reads.ts:353–410; TS native adapter block: src/core/rust-engine/store-members/takes-reads.ts:160–194.
- Native inherited sources: rust/crates/gbrain-store/src/takes/horizons.rs and rust/crates/gbrain-napi/src/families/takes/reads.rs:465–521.
- Original manifest7.6 whole-file assignments: changelog.d/rust-engine-journal-writer-2.md; changelog.d/rust-engine-journal-writer.md; rust/crates/gbrain-store/tests/journal.rs; rust/docs/store/journal.md; src/core/forecast-journal.ts; src/core/takes-horizon.ts; test/engine-parity/write-request-reads.test.ts; test/held-read-signals.test.ts; test/persistence-journal.test.ts.
- Five-method hub ownership also covers engine-members/read-statements.ts, both SQL-engine facades, Rust member-access and members/ledgers, owner-ipc/typed-member-classes, parity coverage FAMILIES, surface INTERFACE_METHODS, SQL DOMAIN_OF.

Prerequisite ownership must remain explicit: donor forecast-journal calls readForecastPredictions/readPredictionLedgerEvents/readLatestTakeGrades, owned by5.3 and absent inherited TS surfaces/helpers. Isolated donor dream-journal adapters readDreamDeferralReceipt/listLaterPersistenceRequests/listCommittedOutputRequests have facade owner5.10, also absent. Preserve current raw portions or extract dependencies narrowly with provenance; do not label these inherited or import whole Part5 modules. No complete7.6 new-base extraction or runtime proof was produced here.

## Exact missing repairs

1. Fence fields: https://github.com/garrytan/gbrain/commit/21b7a281488f0f4038c44429472a26aae5ef1591. facts/remember_reads.rs list_fact_rows_by_ids still directly calls f.to_json(None,false). Add SQL fields row_num, source_markdown_slug, event_type, dimension, value, value_hash, dim_status, preserving explicit nulls. Keep current None API, not historical false,false. Regression: rust/crates/gbrain-store/tests/facts_rows_by_ids_shape.rs, fact_id_rows_keep_sql_fence_columns_and_nulls.
2. Owner privacy: https://github.com/garrytan/gbrain/commit/1031ce247cd049f7b0cbf49586012859a76ae251. Add defaulted MemberWithdrawalArgs.deny_other_pages and native guard AFTER own-page exception. Missing readMemberPageWithdrawal TS adapter validates member identity with ACCESS_ID_RE, constructs downgraded policy when invalid, passes denyOtherPages. Regression: test/engine-parity/first-day-fact-bindings.test.ts.
3. Refusals: ca749d431ec6519a8aa0f12a8ea606f5bf1ddc33 adds55 stops;1031ce247c removes10, leaving45 historical. Do not replay all45: EXACT8 intersect current35 converted/support methods (deriveAccessReaders, insertImpactLogRow, installFactEmbeddings, listStaleFactEmbeddingBatch, readStaleFactEmbeddingCensus, replayPagePurges, retireSessionTakes, writeReasonPurgeTombstones). Replaying would override them. Preserve zero-touch refusal behavior for genuinely unserved members.
4. Capability floor test absent. Historical exclusion reason: “they depend on unfinished part 6 members”. Exact restoration condition: “Re-add the capability-floor tests in the first cut that merges part 6's head with those members present.” Not a permanent waiver. Required-member condition was not runtime-tested here.
5. Chronicle: raw current master callers already contain retirement rules, but native mirrors remain old. Accepted source8ba9539e4a5ce6addfde6e4e9aea06e53fc97a71; inspect git show -m --first-parent. Native chronicle_reads retired filtering, chronicle_ledger completed-retirement/supersession, and executor discovery retirement/reopen logic missing. Whole donor-state diff additionally includes unrelated filters/source-list changes; do not misattribute. Do not import5.10 publication closure. Chronicle8.7 remains named loss.

## Size/accounting cautions

At inspection: engine.ts3694/ceiling3701; PGLite3557/3552; Postgres3927/3920. Genuine narrow factoring needed; no ceiling raise authorized by this audit. Historical standalone FactAttribution/NewFact and LinkPageMetadataRow type moves are candidates, not blanket authorization for unrelated mixed191eca changes. Preserve accepted471 gross repair additions and distinguish literal extraction, repair, and Own33 conversion. No final budget measured.

## Hypotheses evaluated

- Rejected: newbase inherits54 public methods; native/helper presence does not install public surfaces.
- Rejected: Own33 or completing54 finishes Part7; manifest scope251.
- Corrected: all21 SQL helpers inherited →20, missing replaceVersionChangeReasons.
- Rejected:7.6 unavailable; exact isolated and combined sources recovered.
- Rejected:#11227 includes fence/privacy repairs; exact hunks absent.
- Rejected: replay45 historical stops unchanged; eight would override current adapters.
- Rejected: capability-floor exclusion permanent; explicit restoration condition exists.
- Rejected: current raw Chronicle guarantees current native mirror; native guards absent.
- Rejected:7.6 typed prerequisites inherited;5.3/5.10 dependency gaps identified.
- Rejected: every old stand-in repair remains necessary; current source and real sizing must justify selection.

No green-runtime, full-completion, final-head, or final-budget claim is supported by this read-only audit. Handoff commits are owned by the main agent.
