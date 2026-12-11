# HANDOFF: multi-user Rust lane, round 15 (TAG EMBER-mu-r15)

Never merge this branch. Scope: the merged list from neon r2 (VERDICT FIX at e642d9ba07) and ruling
EMBER-mu-unitB-carbon-r2 (Gemini carbon r2, VERDICT FIX at e642d9ba07). Where the reviewers differed, the stricter one
won. /autoplan was not run: this is a fix round on an internal branch under Ember's brief.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `vorflux/mu-unitB` | 731bb13f2f | Round 15 head. Fast-forward from e642d9ba07 (33 commits, no merges). |
| `rust-engine/multiuser` | 52cfac9222, untouched | Do not push. |
| `vorflux/multiuser-trunk7-backup` | 52cfac9222, untouched | Never move. |

## Env
Worktree /var/tmp/wt-mu15. Scripts (copies in this directory): `WT=<wt> arms.sh <tag> <file> [pglite pg embedded
served config]`, `rerun.sh <tag> <listfile>` (writes `<tag>.summary`: file arm rc pass fail), `tally.sh <out>
[managed]`. Base addon (Rust unchanged since e642d9ba07): /var/tmp/mu15/base-addon/. Postgres:
postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test. Typecheck needs about 12 GB; run one at a time.

## Items (red / fix)
pass/fail. Same on pglite, pg, embedded, served and config unless stated. Green on the Rust arms had one extra
failure (the missing rust-tally row) until 016900639a.
| Item | Red | Fix | Red | Green | Revert-red |
|---|---|---|---|---|---|
| N1 saved_facts (carbon F1, 13b) | 47426025a5, 6b90ae212b | c53712c3b1 | parity 0/6; serial CLI 2/4 | 6/0; 6/0 | 0/6 |
| N1 second review (carbon F1) | 942c532981 | bef711462a | 9/2 | 11/0 | 9/2 |
| N1 fail closed (carbon F1) | a51e7ead07 | 297f2d22c6 | withheld 0/4 | 4/0 | 0/4 |
| N4 explain_target (c8b) + N5 CRAG (c8c) | 00d62e0b6b | 5751e05dae | explain-crag 2/2 | 4/0 | 2/2 |
| R1 meta (c8) | 5c330ec4fa | 7eca1eb823 | search-meta 2/1 | 3/0 | 2/1 |
| N2/N3 fetch, get --as (carbon F3, c10) | 032e966ec4 | afc38ecfac | CLI 0/7; parity 0/5 | 7/0; 5/0 | 0/7; 0/5 |
| N3 hideHeld (carbon F3) | 552116955f | e04be4825a, 33d18b696e | parity 5/1 | 6/0 | 5/1 (pglite, gate set back to the base value) |
| N6 bulletStarts (c11) | 9ca59cf0a6 | c91742c2d8 | 4/4 | 8/0 | 4/4 |
| NOTE 7 referrers cut | cd47779f70 | 70ded81c78 | 1/2 | 3/0 | 1/2 |
| NOTE 8 entityPages count | f50597d1ad | f302b17902 | 1/2 | 3/0 (Rust: stopped 3) | 1/2 |
| C2 trimmed rows (carbon F2 a/b/c) | 2077aff733 | 892191d47d | pglite, pg, embedded 0/3; served, config 1/2 | 3/0 | same as red |
| C2(a) under --as | 2077aff733 | 892191d47d + afc38ecfac gate | 0/1 at head with `&& !cut` reverted | 1/0 | 0/1 |
| C5 readerCtx scope | none possible | d9f879a2e3 | rows are already scoped | think 3/0 | n/a |
| NOTE 9 labels (carbon N4) | n/a | b478e1a658, 5aa8ed5c75, 2246fe6118 | n/a | n/a | n/a |
| NOTE 10 census Summary (carbon N6) | n/a | 731bb13f2f | n/a | n/a | n/a |

Shared helper: 0cb62cbe6b (`appliesHiddenCitationPolicy`, the one gate for remote and --as). CLI --as test for NOTE
7/8: 0116cdeaee (0/2 before the fix). Rust-arm red for N2/N3 and hideHeld was confirmed in a scratch harness that
logs and skips the PGLite-first throw (never committed).

## Follow-ups and regressions found
- 33d18b696e: hideHeld uses `worldOnlyFacts(appliesHiddenCitationPolicy(ctx))`, so a remote owner keeps seeing held
  rows (the literal gate hid them from the owner). The spy restore in the as-preview parity test is fixed too.
- 016900639a: registrations. 9 parity files in postgres-unit-arms, rust-tally, rust-managed-tally (8 equal files;
  entity-link-count stopped 3 on executeRaw in find_conflicts) and rust-served-set; 4 serial rows for the new --as CLI
  files; 2 serial rows already missing at base (query-image-hidden-citation, rust-served-stored-slug-claim);
  coverage.tsv 2602/2633.
- 9a31fa23ba: size ratchet. ops/search.ts went to 1528 (ceiling 1504) and ops/pages.ts to 747 (746). Moved the
  explain-target hidden trace to src/core/search/explain-target-hidden.ts and withheldFactsGuard to
  saved-facts-match.ts. No behavior change. Now 1503 and 746.

## Reruns at head
- 335 related files at 016900639a (492 runs: pglite 335, pg 99, embedded 58): 9 fail, all the same at base:
  engine-surface-coverage 10/1, entity-card-perf.slow 5/1, rust-engine-capital-read 1/2,
  rust-engine-legacy-spelling-write 1/21, rust-served-trust-floor-inventory 5/1, search-operator-meeting-quote 16/1
  (pglite, pg), rust-host-member-reads.serial 17/1, rust-owner-ipc-audience-takeover.serial 7/1.
- 48 files after the size refactor at 9a31fa23ba (110 runs): 0 fail.
- Served set, env and config, 319 files each: 7 red, the same 7 as round 14 (collate pin + 6 member_mismatch).
- cargo test -p gbrain-store 4105/0. typecheck, check:openclaw-plugin, check:regen-all (25 fresh),
  check:postgres-lanes, check-test-isolation, check:engine-sql-ratchet, check-engine-dynamic-import,
  check-jsonb-pattern, check-getpage-scoped-write, check-key-files-current-state: all green.
- Same at base: module-size 5 FAIL, function-size 3 FAIL.

## Census
- Fresh run at 9a31fa23ba (PG arm on): cli 279 cases, 235 equal / 18 differs / 13 refused / 13 skipped; mcp 194,
  175 / 5 / 14. Same totals and packages as e642d9ba07, so the GENERATED part was kept as it was; only the Summary
  and the intro pin line were rewritten.

## Size (src + gbrain-store src + changelog.d, minus seed/tests.rs and test_support.rs)
- vs e642d9ba07: 41 files, +323/-129. Whole diff: 93 files, +2461/-335.

## Residuals
- Facts arm: the g1 cosine embedding path is not covered; applyFactSourcePages is left unfiltered (it only picks
  pages); the match-path error fails closed with no degraded marker.
- matchHeadStems refuses on a non-English FTS language (Rust).
- relational_plan edges from hidden bullets: audited, not tested (no way found to make it differ).
- Cost: a target page with any hidden bullet reads target_not_retrieved for remote and --as callers.
- Rust arms: decide slots hit a refused executeRaw in decide/egress.ts; NOTE 8 is a typed refusal (stopped 3).
- Optional CLI subprocess test for search/query --as not written (covered in-process via openAsPreview).
- Noticed, not changed: tailDigest/inlineTailDigest under --as; editTarget and page-mutations.ts:663 use ctx.remote;
  get_page on a segmented page under --as throws page_body_segmented; profile/read.ts:121; sourceMentionPolicy in
  timeline-quote.ts; N6 drops the lookbehind (broader match, fails closed).
- 6 base-red served files (member_mismatch), collate pin; base-red items listed above.
