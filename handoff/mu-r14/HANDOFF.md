# HANDOFF: multi-user Rust lane, round 14 (TAG EMBER-mu-r14)

Never merge this branch. Scope: neon review (VERDICT FIX, b4bebcff9e..ea86d8eef1), ruling EMBER-mu-unitB-carbon-r1
(Gemini carbon, 12 MUST + NOTE 13a/b/c) and ruling EMBER-mu-vega-n23-1 (V1, V2, V3).
/autoplan was not run: this is a fix round on an internal branch under Ember's brief.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `vorflux/mu-unitB` | e642d9ba07 | Round 14 head. Fast-forward from ea86d8eef1 (68 commits). |
| `rust-engine/multiuser` | untouched | Do not push. |
| `vorflux/multiuser-trunk7-backup` | untouched | Never move. |

## Env
Worktree /var/tmp/wt-mu14. Scripts /var/tmp/mu14/: `arms.sh <tag> <file> [pglite pg embedded served config]`
(WT= worktree, ADDON= addon; served sets GBRAIN_TEST_RUST_MU_ARM=env, config =config), carbon-red.sh /
carbon-green.sh / carbon-revert.sh, revert2.sh, rerun.sh, tally-rows.sh. Base addon (ea86d8eef1):
/var/tmp/mu14/base-addon/. Postgres: postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test.
Typecheck needs about 12 GB; run one at a time.

## Neon (red / fix)
| Item | Red | Fix | Red at base | Green | Revert-red |
|---|---|---|---|---|---|
| MUST1 | d50f14f47a | eb204bd5d3 | append 12/2 (pglite, pg) | 14/0 | wholeregion 13/1, catch 13/1 |
| MUST2 | ee32959ff0 | 23e5ab0965 | segment-fallback 11/1 (5 arms) | 12/0 | readrange 11/1 |
| MUST3 | 4927ada90c | 9d78e5b63f | surfaces 4/3 (5 arms) | 7/0 | each of 5 sites 6/1 |
| MUST4 | 4a35b6b0f3 | bca24f7346 | surfaces | 7/0 | exactscan 5/2, searchexact 6/1 |
| MUST5 | d69a72123b | 4bfc3b04dd | edit-boundaries 6/1 | 7/0 | pageedit 6/1 |
| MUST6 | 7a57086a9d | b5ff9e899e | chunks 4/2 | 6/0 | evidence 4/2 |
| NOTE7 | a6c3cae3fe | 18781ed2d9 | chunks | 6/0 | search 5/1 |
| NOTE8 | 22a250f9a9 | e640a64577 | surfaces | 7/0 | brief 6/1 |
Follow-ups: 1400864138 (tallies), 53676d860d (served-set row), 3842689461 (L3b inventory row).

## Carbon and Vega (red / fix)
Red at ea86d8eef1 with the base addon. The numbers are pass/fail and are the same on pglite, pg, embedded, served and
config unless stated.
| Item | Red | Fix | Red at base | Green at head | Revert-red at head |
|---|---|---|---|---|---|
| c1 entity names | 4814c4abd3 | 1c3134bbe4 | 0/1 | 1/0 | 0/1 |
| c2 think | 1f7e3c994f | 39537c19a2 | 0/3 | 3/0 | 0/3 |
| c3 image | 9d787c4e58 | 7859b4e1e3 (+0947143b3b type) | 0/2 | 2/0 | 0/2 |
| c4 core memory | 619d166f7a | 6f5f4911bd | 0/2 | 2/0 | 0/2 |
| c5 last seen (TS+Rust) | 121881e4fc | 99c8f1e891 | timeline 0/3, views 1/4 | 3/0, 5/0 | TS: timeline 1/2, views 1/4 (pglite, pg); cargo 12/1 (green 13/0) |
| c6 insights/whoknows | 20bd2aba7e | 5adc07cf87 (+dcb3c586f1) | 0/2 | 2/0 | 0/2; whoknows embedded 1/1 |
| c7 markers | 485bae42b5 | f40a1e0944 | 0/4 | 4/0 | 0/4 |
| c8a keyword_zero | f7542682b1 | 1e011f95a1 | search-oracles 2/6 | 8/0 | 5/3 |
| c8b explain/evidence | 804267afd4 | 435d56d3f0 | (same file) | 8/0 | 7/1 |
| c8c vector cap | 1c4b88513d | 9746182119 | (same file) | 8/0 | 5/3 |
| c9 chunk slices | 63eebee9f2 | 4d595d8880 | slices 1/3 | 4/0 | 1/3 |
| c10 chunk reads | 713204efcc | 215e9bfa5c (+3db133ad2e) | 0/5 | 5/0 | 0/5 |
| c11 SRF | 2b284005b0 | c2e824f796 | srf 1/3 | 4/0 | 1/3 |
| c12 append | be84ee17b2 | ced962b92b | append 12/4 pglite, 12/5 pg | 16/0 | 14/2 |
| 13a get_versions | a8b408e990 | 82a641d6b7 | pglite, pg 1/1; Rust 2/2 | 2/0; Rust 4/0 | same as red |
| 13b evidence CJK/source | ee2d951d47 | 6446558365 | search-oracles | 8/0 | 6/2 |
| 13c chronicle | 7fb05094c3 | c023bf5a2f | timeline | 3/0 | 2/1 |
| V1/V2 | df74b409ec | closed by bf0efa47a1 (C3-4) | red at 40ff3c75d6 | n23-surfaces 5/0 | n/a |
| V3 get --as | 04e836d37d, d70c322936 | 40989d31d3, 05b70f0c84 | n23-surfaces 3/2; n23-as.serial 2/2 | 5/0; 4/0 | 3/2; 2/2 |

Follow-up commits: 16fd324131 (tally row), dcb3c586f1 (whoknows strips readableHits before store calls; Rust
engine_capability_missing regression from c6), 165d7e346d (insights served stop pin LIVE_CHUNKS_SERVED_STOP due
2027-01-15; n23 V1 spies the volunteer telemetry write), 3748fd705f (tallies, coverage.tsv 2602/2633, 12 postgres lane
rows), e1a0c933b6 (openclaw plugin stub for timeline-quote; regression from c4), d4796960e3 (shadow digests),
3db133ad2e (lazy sourceScopeOpts import; module-init TDZ cycle from c10 broke 29 files), a5fede0f35 (11 served-set
rows), e642d9ba07 (rust-census).

## Reruns at head
- 192 related files (258 runs): only the 29 TDZ files failed; after 3db133ad2e they are 32/32 runs, 0 fail.
- served and config arms, 0 fail: segment-fallback 12, surfaces 7, chunks 6, keyword-count 3, keyword-match 2,
  served-remote-entity-context 2, page-visibility 10. run-rust-served-set + whole-ops 28/0.
- cargo test -p gbrain-store 4105/0 (20 ignored). typecheck, check:openclaw-plugin, check:regen-all,
  check:engine-sql-ratchet, check-engine-dynamic-import, check-jsonb-pattern: all green.
- Same at base: module-size 5 FAIL, function-size 3 FAIL, query-image-date-readiness 2/1, rust-engine-store-boundaries
  278/3, export-surface-golden 3/1, engine-sql-caller-raw-sql-pins 730/4, openclaw plugin-slim 12/2.

## L3b and census
- L3b trace (at 3842689461): env and config each ran 299 files, 7 red: the collate pin and 6 base-red member_mismatch
  files (credential-grant-writes, remote-links, served-remote-oauth-principal, served-remote-skills-catalog,
  served-remote-write-requests, unbound-claim). Only the L3b row was replaced. Full trace files are in this directory.
  Not re-traced at the final head: the carbon and Vega changes do not touch owner IPC routes.
- rust-census at e642d9ba07 (PG arm on): cli 279 cases, 235 equal / 18 differs / 13 refused / 13 skipped;
  mcp 194, 175 / 5 / 14. Old in-repo run (f4a0a90229 scratch): cli 171/23/50/13, mcp 124/11/34.
  The hand-written Summary above the GENERATED markers is still the old text.

## Size (src + gbrain-store src + changelog.d, minus seed/tests.rs and test_support.rs)
- vs b4bebcff9e: 72 files, +1417/-240. vs ea86d8eef1: 43 files, +604/-190.

## Residuals
- neon: C3-5, COST, COST-2, C3-6a (as ruled), C3-4 local hooks, authority partials.
- SRF: a fenced chunk with no span is still unseen; facts segments now fail closed.
- 10b withdrawal overlay.
- c8: rerank_gate, relational_plan, decide, answerability and collapse meta not audited; chooseFill counts unfiltered
  rows; remote readers on restricted brains lose the keyword_zero signal; a search saved_facts block can leak a hidden
  line.
- c3: a hidden-only page can use up VIEWS_MAX_PAGES and the scanned.pages truncated flag; heading_pages continuation
  line edge case.
- c1/c4: local hooks stay unfiltered.
- c7: streamSegmentedGet (pages over 256 KB) under --as not checked; `fetch --as` not confirmed.
- Served, pre-existing, fail closed: listLiveChunksByIds for a remote find_contradictions (pinned, due 2027-01-15;
  OWNER_IPC_REMOTE_HAND_READS frozen); insertVolunteerEvents telemetry write.
- 6 base-red served files (member_mismatch); inventory partial regen; base-red items listed above.
