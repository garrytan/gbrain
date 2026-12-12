# Part 8 handoff 6 (round 9, stub fixes)

Written 2026-12-12 (PST) by part 8 owner session 32b52fa7-9df8-47c2-ba5c-044f4fb69043 after its 4th compaction.

TL;DR: `vorflux/part8` = `vorflux/part8-links` = `vorflux/part8-stubfix` = `83b5cbb9da` is accepted (ruling
EMBER-p8r9-stubfix-1, DECISION A + C). Work in progress is the A half: fix the 26 part-8 test files that fail on part 8
but pass on master. 4 of 26 are fixed and committed on `vorflux/part8-stubfix2-wip` = `9f1616697f` (4 linear test-only
commits on 83b5cbb9da). 22 files remain. Then ONE CHECKPOINT for all 26.
We learned that most of the 26 are stale engine stubs: master's raw SQL moved into typed engine members
(`listSourceRecords`, `getSource`, `readEmbedBackfillBySource`, `readExtractionLagCounts`, ...), and the old
`executeRaw` stubs do not serve the new member. You should give each stub the member, returning exactly what the old SQL
stub fed it (or throwing the same error), and change no assertion.

Earlier notes still hold: HANDOFF-p8-5.md (`vorflux/part8-handoff-5` = f89584dc3c) and the ones it names.

## 1. Branch heads (origin, verified 2026-12-12)

| Branch | Head | State |
|---|---|---|
| vorflux/part8 | 83b5cbb9da | Accepted (EMBER-p8r9-stubfix-1). Fast-forwarded from d99c4150b9 by Ember's word. |
| vorflux/part8-links | 83b5cbb9da | Same as part8. |
| vorflux/part8-stubfix | 83b5cbb9da | The 7-file stub CHECKPOINT (accepted). |
| vorflux/part8-stubfix2-wip | 9f1616697f | 4 commits on 83b5cbb9da, see section 2. NOT checkpointed. Continue linearly here (or on a `vorflux/part8-stubfix2` work branch from it). |
| vorflux/part8-evidence-10 | bd06a8a9d2 | Evidence for the accepted stub CHECKPOINT. Next evidence goes to `vorflux/part8-evidence-11`. Never merge. |
| vorflux/part8-p11466-wip | d0cb80746d | Parked 11466 owner port (queue item 1, section 5). |
| vorflux/part8-handoff-6 | this note | 83b5cbb9da + this note and `handoff-p8-6/` only. Never merge. |
| origin/master | 6d413dd17d | PR 11518 on top of 618c4a5766 (PR 11489). The master merge waits (section 5). |

Rules unchanged: report only READY/BLOCKED/DECISION/CHECKPOINT/HANDOFF to Ember (session
c4b7c015-a748-406a-89a1-292a3dbc69b9). Test-first (red, green, revert-red). Plain 2-parent merges. No rebase,
force-push, amend, reset, stash, `git add -A`, `commit -a`. Never edit check scripts, never raise a baseline, never add a
baseline/allow-list/classification row (moved rows only where Ember ruled). Never use rust-engine/main 31dafce26a or
vorflux/p9-init-red 1e51f6e0ba. No PR, no master merge. Move part8/part8-links only on Ember's word.
Postgres: pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f (glibc 2.36), one parity sweep
per server, 2-3 workers. Runs use PART5_RULE409_REACHABLE_PRODUCT=1.

## 2. Done on vorflux/part8-stubfix2-wip (green under PGLite only so far)

| Commit | File | Red (clean tree) | Green (PGLite) | Fix |
|---|---|---|---|---|
| f710f6a4be | test/config-set.test.ts | 52/3 | 55/0 | `sourcesEngine` adds `listSourceRecords: async () => registered.map(id => ({ id, name: id }))`; the lookup-failure test's stub throws `connection terminated unexpectedly` from `listSourceRecords`. Part 8's fetchSource is `(await engine.listSourceRecords()).find(...)` (src/core/sources-load.ts); master did `SELECT ... FROM sources WHERE id = $1`. |
| b67e9b8cd2 | test/sync-all-parallel.test.ts | 10/8 | 18/0 | `makeEngine` adds `listSourceRecords: async () => scripts.sourceRows ?? []` and `readEmbedBackfillBySource: async () => []` (the old embed-backfill SQL matched no script and read no rows). The statement-timeout test adds `listSourceRecords` returning row `a`. |
| dd942366de | test/e2e/sync-status-pglite.test.ts | 5/1 | 6/0 | The count-query error proxy passes `listSourceRecords` and `readEmbedBackfillBySource` through to the real engine, as its executeRaw passes the old SQL through. |
| 9f1616697f | test/get-status-snapshot-op.test.ts | 5/2 | 7/0 | Two stubs add `listSourceRecords: async () => []` (their executeRaw fed no rows). |

Still owed for these 4: green with `scripts/pt.sh` (both arms: DATABASE_URL + Rust addon) and revert-red (put the
83b5cbb9da version back in a scratch worktree at the fix head, run, restore; see `handoff-p8-6/scripts/revred.sh`).

## 3. Remaining 22 files (red counts pass/fail; red logs in `handoff-p8-6/red-logs/`)

- backup (.serial): advisor-backup-coverage 11/5, backup-cli 21/6, backup-coverage 19/37,
  backup-pending-continuation 0/3, backup-verification 3/17, doctor-backup-coverage 18/6.
- not-a-function: sources-push-cli.serial 14/3 (`getSource`), extraction-lag-jit-off 1/2 (`readExtractionLagCounts`).
- guards:
  - coordinated-write-census 1/1. Ember ruling: moved row, same write. In docs/architecture/coordinated-writes.tsv change
    the function column of `src/core/bootstrap/verify.ts removeProbes 1 removal` to `removeProbeFacts` (count, kind,
    reason unchanged; row count unchanged). Prove red on 83b5cbb9da, green with the edit, red with it reverted, and show
    `grep -c withCoordinatedWrite src/core/bootstrap/verify.ts` = 1 on master 6d413dd17d and on part 8 (a0e956b6d3 moved
    the write into the exported removeProbeFacts). Name it "moved row, same write" in the CHECKPOINT.
  - guest-derived-registry 5/1 (propose_takes site src/core/cycle/propose-takes.ts called:false) and
    doctor-type-proliferation-plan 0/1 (pageReads.length expected 1, got 0): same rule. If a master row names code part 8
    moved or renamed, move the row in one commit with the same proof. If a NEW row is truly needed, send a DECISION.
- other: doctor-early-stop-golden.serial 3/1, import-capability-refusal 2/1, import-extract-links 12/1,
  large-pages/segment-vector-reuse 1/1, ops-error-fixes-g3 9/1, persistence-contextual-embedding 9/1,
  rust-owner-ipc-remote-mark-tools 7/3 (engine_capability_missing: hasUnsealedPages from a second process),
  shared-skills-catalog 21/1, skillpack-brain-resident-locate 9/7, skillpack-brain-resident-locate-dotdot-folder 0/7
  ("Could not enumerate sources."), sync-rename-reconcile.serial 62/1.

Delegate stubs to the engine-sql functions where a stub wraps a real executeRaw:
`listSourceRecords(exec, attempt?)` (src/core/engine-sql/cli-reads-import.ts:106), `getSource(exec, id)`
(src/core/engine-sql/sources.ts:129), `readExtractionLagCounts(exec, q)` (src/core/engine-sql/entity-reads.ts:170, calls
executeRaw with `{ timeoutMs, jitOff: true }`), `readEmbedBackfillBySource(exec, ids)` (src/core/engine-sql/jobs-status.ts:79).
Send a DECISION for any real behaviour difference from master.

Box ledger (migration-host-work-owed, "remember, recall and config get print nothing about it..."): the CHECKPOINT
must quote master 60489e6678's failing assertion (`handoff-p8-6/master-pt-migration-host-work-owed.log`, 23/1:
`expect(received).toEqual(expected)` for `["config","get","search.mode"]`, exitCode expected 0, received 1, line 304:48)
and one master run with DATABASE_URL alone (totals + failing test name; still owed, run it in a master worktree). On
part 8: DATABASE_URL alone 23/1, Rust arm alone 24/0.

## 4. Finish line for the 26-file CHECKPOINT

1. Re-run only the 26 files, the 7 accepted stub files and doctor.test.ts with pt.sh.
2. All gates, tsc (`NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`) and verify, with
   PART5_RULE409_REACHABLE_PRODUCT=1 (`handoff-p8-6/scripts/gates.sh`).
3. Push the work branch and `vorflux/part8-evidence-11`; send ONE CHECKPOINT with per-file red/green/revert-red, head SHA,
   evidence SHA, B1 lines (below), known limits and the glibc statement.

## 5. Queue after the 26-file CHECKPOINT (order unchanged)

1. EMBER-p8-port-11466-owner (EMBER-c1-017) on `vorflux/part8-p11466-wip`: cb8bcd47cb is the red test
   `identity_copy_meta_projects_copy_pointers_and_identity_links`; d0cb80746d is WIP in
   rust/crates/gbrain-store/src/cli_reads/reads.rs. Remaining: `include_copy_meta: false` in the existing
   cli_reads_ops.rs struct literals (~105-116, 248-260, 513-525, 557-565); `includeCopyMeta` in rust-engine
   store-members/cli-reads-ops.ts takeOptions; rust/docs/store/cli-reads-ops.md; napi; port owner.ts onto
   `listExactIdentityCandidates({includeCopyMeta: true, limit: CANDIDATE_CAP + 1})`; 3-engine parity and a
   candidate-order-independence test; regenerate the raw-SQL baseline (rows only shrink); full verify; own CHECKPOINT.
2. Master merge (waits for Ember to relay the released 7b head carrying EMBER-7b-port-11466-conv). One plain 2-parent
   merge with master (now 6d413dd17d). Carries 82ce78ae2b, 81632caf90, 618c4a5766 and EMBER-p8-11489 (see
   `handoff-p8-6/queue-notes.md`). Then regenerate raw-SQL, page-body, silent-read baselines and the bundle with their
   generators (rows only shrink), full verify, B1 lines.
3. w85, w85b (8069d49a3f), MF-RECUT-P8 (PR text names listSharedSkillFollowSources -> listSharedSkillEnrollableSources).
4. Outside lanes audit: Ember relays verified must-fixes.

## 6. B1

- own: stub rounds 0 (test-only); w82m round +56/-41; prior +38/-15; item 7 +409/-177; item 8 +127/-24; G5-40 0;
  shadow-off-cost +21/-21; prepguard +14/-2.
- carried: imp +177/-45; flagreg +66/-18; w82m +1725/-394.
- inherited: 7b earlier +6100/-828; 7b cb7f780e47 +4375/-751.

## 7. Known limits (every report)

- docrows reads the truncated `--edges` items (6 items plus "+N more"); the 59 empty cells are the 7b carry, owned by 7b
  SF6. Never hand-fill a cell.
- The cli-contract red is inherited from master. check:moved-skills self-skips.
- A glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).
- The 9 7b-inherited files (evidence-date-header, extract-facts-fence-failure-health-8758, extract-facts-guard-rollup,
  extract-rollup-halt-reasons-5495, outside-wave-1e-small-fixes, part7-facts-caller-output-capture,
  schema-error-write-paths, sources, write-attribution-legacy) belong to the 7b owner (EMBER-7b-stubs-1). Do not touch.

## 8. Machine notes (this sandbox; a new machine must rebuild)

Docker p8-pg-pin :5442 (gbrain_test_pin, _1.._3), p8-pg-pin2 :5443 (gbrain_test_pin, _1, _2). Addon built at
72bca24b1c: build with `flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0
bun run rust:build`. Scripts are copied in `handoff-p8-6/scripts/` (run with `bash`). Quick PGLite run:
`env -u DATABASE_URL timeout 200 bun test ./test/<file>`.
