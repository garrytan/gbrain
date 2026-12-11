# HANDOFF: multi-user Rust lane, round 16 (TAG EMBER-mu-r16)

Never merge this branch. Scope: ruling EMBER-mu-r16-scope-1 (option A: neon r3 N1-N6, the pages.ts:209 alignment,
R1, R2, R3 and the read-visibility inventory) and ruling EMBER-mu-unitB-carbon-r3 (carbon r3 MUST 1-4 and item 3).
/autoplan and /ship were not run: this is a fix round on an internal branch under Ember's brief, as in round 15.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `vorflux/mu-unitB` | 67077c9fcf | Round 16 head. Fast-forward from 731bb13f2f (38 commits, no merges). |
| `rust-engine/multiuser` | untouched | Do not push. |
| `vorflux/multiuser-trunk7-backup` | untouched | Never move. |

## Env
Base worktree /var/tmp/wt-mu16 (731bb13f2f). Scripts (copies in this directory): `WT=<wt> arms.sh <tag> <file> [pglite
pg embedded served config]`; `item.sh` (red, green, revert-red with `git apply -R` of the fix patch); `rerun.sh <tag>
<listfile>` (writes `<tag>.summary`: file arm rc pass fail); `tally-new.sh` (embedded and managed tally of the new
parity files); `acc-cmp.sh` and `pg-cmp.sh` (base vs head, serial, md5 of the fail names); `after.sh` (stop-pin check,
then the served set on env and config); `served-base.sh` (the 7 red served files at base vs head). Rust addon:
rust/target/addon/gbrain_engine.linux-x64-glibc.node (Rust unchanged since 731bb13f2f). Postgres:
postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test, shared: run DB jobs one at a time. A full Rust debug
build fills the 98G /code volume (80G); build with CARGO_TARGET_DIR on the root disk.

## Items (red / fix)
pass/fail per arm: pglite, pg, embedded, served (env), config. Green on the Rust arms had one extra failure (the
missing rust-tally row) until 67077c9fcf; at 67077c9fcf the embedded rerun and both served routes show 0 fail in
these files.
| Item | Red | Fix | Red | Green | Revert-red |
|---|---|---|---|---|---|
| N1 saved facts on recall, cards, context_pack, hot memory, profiles | 535eca2c34 | f15bcc4340, f0d645eff0 | 0/8 all | 8/0 (Rust: profile stopped 1) | 0/8 all |
| N2 / MUST4 / MUST1 recall ranking, fact source pages | 7a47678fb0 | 8158a9bbc5 | 0/2 all | 2/0 | 0/2 all |
| MUST2 -word exclusion, correction cue | df272e9687 | 57e762fe61 | 0/3 all | 3/0 | 0/3 all |
| MUST1 entity card fact count | 177da95809 | c7f07d895d | 3/1 all | 4/0 | 3/1 all |
| carbon item 3 (p3) --as profile | 91f63be468 | 626f12cd6f | 0/1 all | 1/0 | 0/1 all |
| N3 --as card, names, timeline quotes, context pack | d2d990c79b | b1dbb13378 | 0/3 all | 3/0 | 0/3 all |
| N4 --as get_page tail digest, size, edit target | f697319aac | b1c0ab498b, cf7b0e8f45 | 0/2 all | 2/0 | 0/2 all |
| N5 --as search_exact, get_chunks, get_versions, find_experts, known_as_of | ab02d8710a | e8f515017b, cf7b0e8f45 | 0/4 all; known-as-of 0/1 (pglite, pg) | 4/0; 1/0 | 0/4; 0/1 |
| pages.ts:209 alignment (segmented whole body) | 1739158a1e | aeae9066b6 | 0/1 all | 1/0 | 0/1 all |
| R1 --as member reads world facts only | d7a98ba811 | bbea44bcd2 | 0/2 all | 2/0 | 0/2 all |
| R2 --as safety-indexed chunks only | 442c2084cb | 374c9d9d1e, d8a7e30719 | 0/3 all | 3/0 | 0/3 all |
| R3 diary redaction, third-party quoting under --as | 03e53f569e | 87d71ea747 | 0/3 all | 3/0 | 0/3 all |
| MUST3 find_contradictions under --as | 9cc0b60bc4 | d05efac026 | 0/2 all | 2/0 | 0/2 all |
| MUST3 get_page as_of under --as | 88d25db1a3 | 248dad66b0 | 0/1 all | 1/0 | 0/1 all |
| MUST3 search_by_image under --as (PGLite only) | b92497a4e9 | 6d7c3c25ba | 0/1 | 1/0 | 0/1 |
| N6 leftover reviewer labels | n/a | 67d4222cd1 | n/a | n/a | n/a |

Test fixes: f0d645eff0 (profile counts as stopped on Rust), cf7b0e8f45 and d8a7e30719 (on the served arm, ask the
remote member's reads the served arm refuses in process only). Before them, served/config green read N4 0/2, N5 3/1,
R2 2/1; after, 2/1, 4/1, 3/1 (the extra 1 is the tally row).

## Follow-ups and regressions found
- a71222f3bf: size ratchet. facts.ts went over its base size and recall.handler over its 358-line baseline; the
  withhold helpers moved to facts/question-recall.ts (`rankFactsOrWithhold`, `recallVisibleFacts`). No behavior change.
  facts.ts is 1509, the same as base.
- df16429b21: check:openclaw-plugin was red; the slim bundle is rebuilt. It holds no timeline-quote or
  timeline-source-blocks code, as at base; facts.ts and insights.ts load private-visibility.ts with dynamic imports.
- 89931e8c85: typecheck was red (TS2322) and coverage.tsv could not read looped parity cases; each case is one
  parityTest call now. coverage.tsv 2602/2633.
- 67077c9fcf: registrations. 15 rows in postgres-unit-arms (14 parity files and known-as-of-as-preview), 14 served rows,
  rust-tally and rust-managed-tally (13 files equal; saved-fact-reads 7 equal / 1 stopped; profile-as-preview-private
  stopped 1).

## Reruns at head (67077c9fcf)
- 421 related files (r16-rerun-files.txt; 646 runs: pglite 421, pg 153, embedded 72). embedded 72/72 green. Every
  failure is the same at base:
  - the 8 round 15 base-red files, same counts: engine-surface-coverage 10/1, entity-card-perf.slow 5/1,
    rust-engine-capital-read 1/2, rust-engine-legacy-spelling-write 1/21, rust-served-trust-floor-inventory 5/1,
    search-operator-meeting-quote 16/1 (pglite, pg), rust-host-member-reads.serial 17/1,
    rust-owner-ipc-audience-takeover.serial 7/1;
  - 9 access files on pglite, same fail names at base (acc-cmp.sh): access-labelled-only-fail-closed 13/1,
    access-member-personal-sources 6/3, access-owner-protected-sections-gst3058 16/1, access-ungranted-member-writes
    10/1, access-writes 12/1, access-archived-personal-source.serial 0/1, access-member-personal-sources-as.serial 7/1,
    access-member-personal-sources-preview.serial 0/2, access-member-personal-sources.serial 1/2;
  - 5 access files on pg, same fail names at base (pg-cmp.sh): labelled-only 14/1, member-personal-sources 6/3,
    owner-protected-sections 16/1, ungranted-member-writes 10/1, writes 12/1.
  - access-member-facts failed once on pg in the parallel rerun (a local `remember` returned isError after 5.1 s).
    Serially it is 22/0 at base and 22/0 at head three times: load flake, not a regression.
- Served set, env and config, 333 files each: 7 red, the same files and fail names at base (served-base.sh):
  collate-persistence-b (the stop pin), credential-grant-writes, remote-links, served-remote-oauth-principal,
  served-remote-skills-catalog, served-remote-write-requests, unbound-claim.
- Stop pin: test/rust-stop-pins/lane-2.tsv:6 (executeRaw@page-prepare.ts, lane LM) is past its due date 2026-12-10.
  rust-arm-harness 41/1 and collate-persistence-b 23/1, the same fail names at base. Not ours to move.
- cargo test -p gbrain-store 4105/0 (target dir on the root disk).
- Green: typecheck, check:openclaw-plugin, check:regen-all (25 fresh), check:postgres-lanes (2153 files, 2152 in a lane,
  1 allowlisted), check-test-isolation, check:engine-sql-ratchet, check-engine-dynamic-import, check-jsonb-pattern,
  check-getpage-scoped-write, check-key-files-current-state, engine-parity coverage 6/0.
- Same at base: module-size 5 FAIL (serve-http.ts 953/949, hybrid.ts 1566/1565, error-registry.ts 1712/1707,
  facts.ts 1509/1506, page-prepare.ts 1515 > 1500), function-size 3 FAIL (publishMutation 310, connectServed 312,
  sessionCalls 305), openclaw-assemble-node-loadable 3/2.

## Census
- Fresh run at 67077c9fcf (PG arm on, 982 s): cli 279 cases, 235 equal / 18 differs / 13 refused / 13 skipped; mcp
  194, 175 / 5 / 14. Same per-row Rust statuses and the same 37 packages as the committed report, so the report was
  kept as it is. One Postgres-arm cell moved: CLI `salience` pg equal -> differs (wall-clock recency scores; Rust was
  already differs).

## Size (src + gbrain-store src + changelog.d, minus seed/tests.rs and test_support.rs)
- vs 731bb13f2f: 31 files, +248/-124. Whole diff: 55 files, +2060/-176 (includes the plugin bundle). Rust: no change.

## Inventory (inventory-r16.md)
- 203 rows, UNVERIFIED 0: CLOSED 57, PARTIAL 19, LEAK-OPEN 46, ALREADY-COVERED 17, NOT-READ-VISIBILITY 64. Section (c)
  groups the open LEAK rows by root (A operator fence under --as, B think, C quote and render gates on ctx.remote, D
  scope/takes/paging, E byte oracle and cap, F held rows, G other). Section (d) has one line per open site (82 lines,
  65 rows: 74 open, 3 folded, 5 not open on re-read; 4 are GUESS/UNTRACED).
- The sweep summary's original-class counts (100/25/17/61) do not reconcile with the table (92/23/24/64) because of
  multi-class rows; the table wins.

## Residuals
- Carbon NOTE 6: explain-target-hidden.ts:15 `targetHeldByHiddenText` returns early on `results.some(r =>
  trace.matches(r))`. Fix: drop that clause. Needs a vector-arm fixture to write the red test. Not done.
- Round 17 list (carbon NOTE 5, stale labels): EMBER-mu-* tags in src/core/rust-engine/served/ (client.ts:330/468,
  session-calls.ts:150/226, session.ts:390, remote-trust-floor.ts:3-4, remote-config-classes.ts:3,
  remote-registry-guard.ts:3, remote-fact-guard.ts:3/18, remote-output-guard.ts:3), owner-ipc/ (routes.ts:138/187,
  client.ts:356/358), persistence/consumer.ts:1178, and test/remote-admit-dispatchers.test.ts:538/546.
- aroundChunk at get-page-body.ts:455 is closed by R1 in code; no dedicated test (optional).
- Open LEAK roots A-G in inventory-r16.md, root A first (the fence strip `stripPrivacyFencesForRemoteReader` is skipped
  under --as: pages.ts:315/208/254/318, claims.ts:63, valid-time-read.ts:213-214, known-as-of.ts:136).
- Served arm: get_page body, version body and assemble_evidence for a remote member are refused on the served arm; the
  tests ask them in process there. profile-as-preview-private and one saved-fact-reads case are typed refusals (stopped).
- R3 family sites not changed in this round are in inventory section (d).
- Base-red items listed above (7 served files, the stop pin, 8 base-red files, the access files).
