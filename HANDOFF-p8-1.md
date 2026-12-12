# Part 8 handoff 1 (ruling H)

Written 2026-12-11 22:15 PST (2026-12-12 06:15 UTC) by part 8 owner session
ed6b8e05-7475-440f-8c9e-6e4da727ab2e after its 4th compaction.

TL;DR: part 8 is pushed at `cb3216f8e993fc5cbe437b30503bb249f9e2d6d9`
(must-fix 7 done, cut 8.4 merged, gates green except the 3 verify reds that 7b owns).
Cuts 8.2 and 8.5, four Astra 6.3 fixers and the Rust init fixer are still running
in their own worktrees. Not READY yet.

## Branches

| Branch | Head | State |
|---|---|---|
| `origin/vorflux/part8` | `cb3216f8e9` | Checkpoint. Worktree `/code/garrytan/gbrain-part8`. |
| `origin/vorflux/part8-handoff-1` | this commit | `ASTRA63-P8-VERIFY.md` (41 audit rows + 6 Rust init rows) and this file. Worktree `/code/garrytan/gbrain-p8h`. |
| origin/master | `e59f336b92` | Not merged. Merge base `28174606db`. Batch the master merge. |
| `origin/vorflux/part7b` | `376a6d3995` (last fetch) | Not merged. Wait for the 7b owner c3617fd3's checkpoint (ruling L). |
| `origin/vorflux/p9-init-red` | `e4b5e7feba` | Never merge. Take the red tests with `git checkout 1e51f6e0ba -- <files>` in a test-only commit. |

Part 8 commits since the last reported checkpoint `2ec10be9e7`:
- `b6a96510b6` plain merge of cut 8.4 (`vorflux/part8-w84` at `92ddce0068`; w84's own regen commit `d9c1dc93e3` dropped).
- `e85892cbc3` Regenerate generated files.
- `cb3216f8e9` gate fix: `listLiveSlugOrigins` binds the slug list as one `ANY($1::text[])` parameter
  (check:engine-sql-dynamic), `engine-kind-branches-baseline` imports.ts 2 -> 1, chunk-visibility
  row moved from `source-health.ts` (1) to `engine-sql/health.ts` (2 -> 3; the donor has 3; the reader is
  master's `chunkCountsBySource`, now `countChunksBySource`). Net chunk-visibility total is unchanged.

Gates at `cb3216f8e9` (logs `/var/tmp/p8/logs/m84-gates/`, `/var/tmp/p8/logs/m84-fix/`):
master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary,
store-boundary-tests, postgres-lanes all 0; tsc 0. verify fails only on the 3 checks 7b owns
(the 4 checks fixed in `cb3216f8e9` rerun to 0). Rust-arm sweep of part8-84-served, sync-git-paths,
origin-guard-6948, hardened-git-stream-6712: 73 pass, 0 fail (4 equal, 1 typed refusal).

## Done-means status

1. Must-fix 7 (doctor callers onto typed members): DONE (`ab4ec24395` + gate fixes `2ec10be9e7`). Green, red, revert-red recorded.
2. Cuts: 8.4 DONE and merged. 8.2 running (task w82). 8.5 running (task w85; carries must-fix 2).
3. Must-fix 6 (cherry-pick -x `313c718d2d742080fbf6beb55467406cf69c7369`, `541ecd0a38dba658f2f57a8ff49c75bddb639e93`):
   waits on `listExactIdentityCandidates`, `rankEntities`, `readRankCoverage` (member-cut.tsv cut 5.3; in no carry list).
   If no cut brings them, raise BLOCKED or DECISION.
4. B1 size: not measured after 8.4. Last estimate about +7,529 at `d07de71a46`. 8.4 added 933 / removed 424.
   Report own, carried 5/6 and inherited on separate lines; raise a DECISION before any split.
5. READY items: see the list at the end.

## A1 revert-red proofs (all five earlier must-fixes done)

Summary `/var/tmp/p8/logs/a1/SUMMARY.md`.
- slot-ends `a1a1dd0852`: green 12/0; revert-red 7/5 (Rust arm only).
- belief purge `daa3d33ceb`: green 5/0; revert-red 4/1 (Rust arm only, addon rebuilt with the fix reverted).
- init --rust `cd319d85db`: green 2/0; revert-red 1/1.
- doctor callers `ab4ec24395`: green 9/0; revert-red 6/3.
- collation audit `30d9b8e8fd`, `33fccf83d3`: green 66/0; revert-red 56/10. Not covered: alias-target,
  symbol-name, git-gap, generation-activation sites.

## Subagent tasks at handoff time (superseded by the wind-down table below)

Each fixer has worktree `/code/garrytan/gbrain-<id>`, branch `vorflux/part8-<id>`, database `gbrain_<id>` on pg5441,
logs `/var/tmp/p8/logs/astra/<ID>-*.log`, result `/var/tmp/p8/astra/fix-<id>.md`. Fixers do not commit generated files.

| Task | Branch | Work |
|---|---|---|
| w82 | `vorflux/part8-w82` (head `ff1eea7c27` + uncommitted) | Cut 8.2: must-fix 1 (slotWindows), facts-slot-history-gbra574 addon lane, 12 carried members, P8-G3-3. Must report the commit that lands hasHiddenFactCopy, isFactEntityUnbacked, listEvalCandidateQueries, ownerReachesFact, readForgetTarget, readLinkedFactCopies, readRemoteForgetTier. |
| w85 | `vorflux/part8-w85` | Cut 8.5 + must-fix 2 (privacy; red `ff40b6675a`, green `ff25de79b7` + `a84af1e73a`, TS pin `cb9d5f09fe`). 22 carried members incl. listActivationSuppressedPageIds, listFlaggedPages. P8-G4-5, P8-G4-6. Waits for my message that part 8 has the 8.2 members, then one plain `git merge vorflux/part8`. |
| fxa | `vorflux/part8-fxa` | Rust: G1-1, G1-2, G5-11, G5-12, G5-13, G5-18, oracles G5-22, G5-47. |
| fxb | `vorflux/part8-fxb` | TS: G1-4, G1-5, G1-6, G2-4, G2-5, G3-1, G5-1, G5-2, G5-3. |
| fxc | `vorflux/part8-fxc` head `9758e3153e` | DONE 22:16 PST. Tests: G3-4 `dcf468b7c2`, G3-5 `1707e0a26f`, G3-6 `8e6b99d063`, G4-1 `b6d0670ea9`, G4-4 `20d638e7ff`, G4-8 `501c6dd088`, G4-9 `9cf18b08f0` + `9758e3153e`, G4-11 `a7b7ff7ef8`. Red/green/revert-red logs per ID; table `/var/tmp/p8/astra/fix-fxc.md`. tsc 0. Ready to merge. |
| fxd | `vorflux/part8-fxd` | Rust init findings 1-6 (INIT-ROUTING, INIT-OPTIONS, INIT-CONFIG, INIT-ERRORS, EMBED-UPGRADE, NO-EMBED-HINT). Reports whether the cli-flag-registry needs a regen. |

Branches come from `2ec10be9e7`. The branches are local only (not pushed).

## Next steps for the successor

1. Collect w82, w85, fxa, fxb, fxc, fxd results.
2. Merge w82 into part 8 (plain merge, drop its regen commit), run `bash /var/tmp/p8/scripts/postmerge.sh <wt> <tag>`,
   commit "Regenerate generated files", run `gates.sh`. Then message w85 to merge part 8, and merge w85 when done.
3. Merge fxa, fxb, fxc, fxd (plain merges), rebuild the addon (Rust changed), postmerge, gates, Rust-arm sweep
   (`run-sweep.sh`). Fill fix SHAs into `ASTRA63-P8-VERIFY.md`.
4. Fix G5-40 (harness.ts) test-first after all cut merges; READY explains each tally pin it moves.
5. Push the checkpoint (check-master-preserved 0, fast-forward) and report its SHA to Ember (ruling G). Part 9
   takes the init fixes from it.
6. At the 7b checkpoint: take G2-1, G3-2, G3-15, G4-3, G4-7, G4-10 and the deferred 7b members
   (countLiveFileBackedPages, listLegacyOriginPairs, listOriginTwinGroups). Then `git diff origin/master -- src/core/engine-sql/facts-purge.ts`
   must be empty or show only part 8 changes (G2-1 COLLATE "C"); if not, raise it again.
7. Must-fix 6, B1 size DECISION, then the READY list.

## READY list (carry into the READY report)

- SHAs: part 8 head, every must-fix's green/red/revert-red commits and logs.
- Page-body-reader rows: 3 earlier (hasBodylessPageVersion META, readFactRestorePage field, store-members
  listInlineVersionTexts field) plus 2 moves (`expireDeletedPageFacts` -> `part7b-71b.ts readDeletedPageBody`;
  `readFactsReconcileBacklog` -> `listFactsReconcileBacklog`).
- Text order (RUST_ENGINE_INTERFACES.md "Text order"): sibling candidates sort by `COLLATE "C"` (ruling K).
  8.4: listLiveSlugOrigins, listPathTwinSlugs, readFirstLiveSlugAtPath keep master's order; listSymbolChunkIds byte-order
  sort; listWalkChunkRows re-sorted in JS; readSourceJobCounts, readEmbedBackfillBySource, countJobsByStatus get ORDER BY;
  `inSlugByteOrder` in full sync and rename reconcile; the listFiles id tie-break difference from `0f53c9e099` stays.
- Part 9 dropped donor tests (`/var/tmp/p8/handoff-p89/evidence/part9-dropped-donor-tests.txt`): list each with what it waits on.
- 7b refusal-test flip: `belief-tombstones-direct.test.ts` is now served.
- The 3 verify reds owned by 7b: check:engine-sql-brands (`part7b-71a-facade.ts:17`, `part7b-74-a2-facade.ts:24`),
  check:test-isolation (`part7-seeded-embedding-withdrawal.test.ts`), check:newlines (`test/fixtures/part7b-71b-closure-master-sql.json`).
- Take-proposals isolated pass (ruling J: one Postgres database per parallel job); take-proposals Rust tally pin 3/7 -> 4/6.
- Must-fix 2 needs Garry's same-day review; its Rust arm waits on markNeedsRederive (7.3). Do not squash its commits.
- Must-fix 7 scope and the doctor sites left.
- `scripts/check-schema-error-predicates.ts`: the stale `src/core/sources-load.ts` allowlist line was removed (stricter).
- canonical-writers.tsv: `write-guards.ts` 1 -> 2 for detachPageOrigin (the one increase).
- chunk-visibility row moved source-health.ts -> engine-sql/health.ts (`cb3216f8e9`), total unchanged.
- 8.4 behaviour notes: readDatabaseClock() takes no signal (syncStartedAt loses the in-flight abort); listPathTwinSlugs pinned
  only with an empty answer; the seeded-jobs case runs on the SQL arms only; readEmbedBacklogRows `oldest` revived to a Date.
- 8.4 decision C: `page-row-deleters-guard-6712` is already red on part 8 (expects 3 deletions in engine-sql/pages.ts, finds 4);
  its owning cut applies the donor's count of 4 and the failback-copy.ts row.
- Failures already on part 8 before 8.4: remote-read-floor, mcp-backup-nag.serial (2 cases), engine-surface-coverage.
- Workers' deferred lists (8.4: the 3 7b members above; 8.5: listWithdrawalSlugs and other 7.3-dependent callers).
- Astra decisions: G1-3 and G2-6 out of part 8 (Ember opens a master PR); G5-38, G5-39 have no part 8 call site.
- Should-fix list: INIT-ERRORS, NO-EMBED-HINT, and the should-fix rows in `ASTRA63-P8-VERIFY.md`.
- Export goldens diffed against the 48-entry list; master and 7b checkpoint merged; verify 0 except 7b's items;
  cargo fmt, clippy, affected cargo tests, Rust-arm parity sweep green; byte-identical output on PGLite, Postgres and Rust.

## Machine

- Postgres container `pg5441` (`postgresql://postgres:postgres@127.0.0.1:5441/<db>`, en_US.utf8).
- Addon `/var/tmp/p8/addon-base.node` (from `277a485413`) matches the Rust at `cb3216f8e9`.
- Scripts `/var/tmp/p8/scripts/`: `gates.sh`, `postmerge.sh`, `pt.sh`, `run-sweep.sh`. Cut lists `/var/tmp/p8/cuts/`.
- Rules: `/var/tmp/p8/handoff-p89/data/CONTEXT.md`, `/var/tmp/p8/worker-brief.md`,
  `/memory/knowledge/garry-tan/when-working-for-garry-tan.md`, `/memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md`.

## Wind-down (ruling EMBER-p8-handoff-1, 2026-12-11 22:45 PST)

All worker branches are pushed (plain pushes; `check-master-preserved` 0 on each). Nothing was merged into
`vorflux/part8` after `cb3216f8e9`. Every branch is based on `2ec10be9e7` (w82 on `1f952969e2`, w85 on its cut base).
The pg5441 container is removed; the worktrees stay on the old machine only.

| Branch | Pushed head | Done IDs | Stopped on |
|---|---|---|---|
| `vorflux/part8-w82` | `26f599ddb1d12fee2df2eab7e4822889e9b1ea14` | Cut 8.2 src/tests (`c413fda598`, `86b1f2d5aa`, `c535ab228d`); the 7 members 8.5 needs in `ff1eea7c27`; P8-G3-3 (red `498dff1b1b`, green `6ff3ffbc3c`); vector-score-order (red `c0df6898dd`, green `eaebe45f21`); `26f599ddb1` regen coverage.tsv only. | Not run: `postmerge.sh` (ratchets unchecked), cut parity sweep, goldens/`regen:all` (3 expected sql-text fails from the `COLLATE "C"` config read). Must-fix 1 status: see `results/result-w82.md`. |
| `vorflux/part8-w85` | `e532d8b916931e9d843ba6582dc8ffd96687a5c9` | Must-fix 2 (red `ff40b6675a`, green `ff25de79b7` + `a84af1e73a`, TS pin `cb9d5f09fe`); belief ledger group; trust member batch `54c99e7ad3` (28 members, typecheck + guards only, no parity cases). Head is a regen commit; later work adds a new final regen. | Not started: write gate/withdrawals, questions, edge proposals/contradictions, wake crons/access tokens/carried 5/6, P8-G4-5, P8-G4-6. Has NOT merged part 8 / the 8.2 members. |
| `vorflux/part8-fxa` | `7f74a344b0cc38aac5203de3be126bd789b6523a` | P8-G1-1, P8-G1-2 (red `c92cbe7ba2`, green `7f74a344b0`); P8-G5-11, -12, -13, -18 (red `2c138af72a`, green `9b645cd752`); P8-G5-22 `535535bb13`; P8-G5-47 `490269a45d`. | None. Note: G1-2 cross-engine value is now the page set, not the order. |
| `vorflux/part8-fxb` | `48f04b769d966e80891832f03f6a1783f878c7d3` | P8-G1-4 (`db071e1b96`/`26428482da`), P8-G1-5 (`3eab002ce8`/`a0e956b6d3` + fixture `66539fa0b4`), P8-G2-5 (master test red / `2553847be0`), P8-G3-1 (`bffb4aa0b2`/`bde68b962e`), P8-G5-1 (`caafaf0636`/`ef0c98877d`), P8-G5-2 (`caafaf0636`/`0704561d10` + `9e80950ac2`), P8-G5-3 (`a775ee907f`/`9ea5c4fa26`), P8-G1-6 (`ee71a94d22`/`48f04b769d`, new `findLiveTakeId` on all engines). | P8-G2-4 not started. Generated files not committed (run `regen:all` and `coverage.ts --write`). |
| `vorflux/part8-fxc` | `9758e3153ec1505679264918a3ae2eb562771468` | P8-G3-4 `dcf468b7c2`, P8-G3-5 `1707e0a26f`, P8-G3-6 `8e6b99d063`, P8-G4-1 `b6d0670ea9`, P8-G4-4 `20d638e7ff`, P8-G4-8 `501c6dd088`, P8-G4-9 `9cf18b08f0` + `9758e3153e`, P8-G4-11 `a7b7ff7ef8` (test-oracle fixes: red = green commit). | None. |
| `vorflux/part8-fxd` | `04a27c56ab27890a98fd0f7a3cc74dd65a65aadf` | INIT-ROUTING, INIT-OPTIONS, INIT-CONFIG, INIT-ERRORS, INIT-EMBED-UPGRADE, INIT-NO-EMBED-HINT (red `5335c401d8`, `cd4a23b25a`, `b3a25aace3`; greens `a5b3977bf0`, `04789a7462`, `a5a07a6118`, `0229623d0b`, `04a27c56ab`); lint follow-up `a63e94d8e9` (init.ts ceiling 1885 -> 1833, readiness-advice allowlist entry moved). | None. Gap: `doctor/checks/embedding-plane.ts` still calls `enableArgv` directly (PGLite-style command for a Rust brain). No cli-flag-registry regen needed. |
| `vorflux/part8-handoff-1` | this commit | This note, `ASTRA63-P8-VERIFY.md`, `handoff-p8/`. | n/a |

Merge order for the successor: w82 into part 8 (then postmerge + gates + sweep), w85 merges part 8 and resumes,
then fxa, fxb, fxc, fxd (plain merges), rebuild the addon, postmerge, gates, Rust-arm sweep, then G5-40 and G2-4.
P8-G4-5 and P8-G4-6 are still assigned to the 8.5 work.

### Files in `handoff-p8/`

- `scripts/` gates.sh, postmerge.sh, pt.sh, run-sweep.sh (paths assume `/var/tmp/p8` and pg5441; adjust on the new machine).
- `cuts/` cut file and hub lists for 8.2, 8.4, 8.5.
- `worker-brief.md`; `results/` fix-fxa..fxd.md, result-w82.md, result-w85.md; `a1-SUMMARY.md`;
  `part9-dropped-donor-tests.txt`.
- `log-tails/` last 40 lines of each red/green/revert-red log: `astra/` (audit and init IDs), `a1/` (five earlier
  must-fixes), `mf2/` (must-fix 2), `mf7/` (must-fix 7), `w82/` (G3-3 and vector-score-order). Full logs stayed on the old machine.
