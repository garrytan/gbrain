# HANDOFF: EMBER-journal-12 to its successor (Rust journal write lane 13)

TL;DR: branch `vorflux/c1-journal` is at `1859a4584909eda2c06869d70af7daf8f7afb847`, pushed fast-forward from `a99aa59212`, no force.
Census item 7 (topology-recovery.ts:224, the owner's topology recovery scan) is done and gated; its CHECKPOINT is not yet
accepted. Next is forget-prepare.ts:111 (lead order EMBER-journal-4-31), then effect-facts.ts:118, listHostConsumers,
and placing session-state.ts:389 and backup/coverage.ts:158.

We learned that take-proposals cases 1 and 2 on Rust now catch raw_sql only at page-body/projection.ts:235 (carry); case 1
still ends at the pinned takes-prepare.ts:102 heldTakeRows. You should take forget-prepare.ts:111 next: the typed members
already exist and the SQL is byte-identical, so it is a caller change plus a test.

## Commits in this lane (all fast-forward on vorflux/c1-journal, no force)

| Commit | Parent | What | Ruling |
|---|---|---|---|
| babac191b6 | b9441de0f6 | Step 1a: the Rust lock-fact-rows test expects the write-path round trip it was given on purpose. 1 file +3/-1. | EMBER-journal-4-27 |
| 4352731b77 | babac191b6 | A1: a refused write names the step and capability it needs. 6 files +152/-1. | (part of A1) |
| e64122033a | 4352731b77 | A1: the refusal label lives with its brain's engine, not a process-wide table. 5 files +30/-16. | EMBER-journal-4-28 |
| 9b62f2766d | e64122033a | Census item 6 part 1 (journal.ts:1224 segment sweep): hasSegmentStorage + listOwnedBoundSources. 5 files +111/-7. | EMBER-journal-4-30 |
| a99aa59212 | 9b62f2766d | Census item 6 part 2 (worktree-refresh.ts:1243): new member listResumableRefreshes; hostRoot via cloneHostBindingPath. 24 files +175/-21. | EMBER-journal-4-31 |
| 1859a45849 | a99aa59212 | Census item 7 (topology-recovery.ts:224): scan via existing member listTopologyRecoveries. 5 files +104/-5. | pending |

Rulings with no build: RENEW-SWALLOW-2 -> A (defer, named limit; EMBER-journal-4-29). Item 4 SKIP accepted (carry
c488c5bc34 has no embed --stale reads). Sync-import refusal site sent to carry (4-30).

## Gate at 1859a45849 (exact tree 11471487813499cd60efe63b7ddee025b988c712)

- Tree hash same at gate start, gate end and commit (`git write-tree` after commit = 1147148781).
- Gate: 189 files (the 184-file lane-11 list + part7b-74-b-callers, c1-refusal-label, c1-segment-sweep,
  c1-resumable-refreshes, c1-topology-recoveries): 2887 pass, 0 fail, 6 skip, 1 todo, no nonzero file.
- Guards: 624 pass, 0 fail. `bun run verify`: 111 pass, 0 fail, 1 skip (moved-skills self-skip only).
- typecheck, check:silent-read-catches, check:regen-all, check:engine-raw-sql-ratchet, check:module-size,
  check:function-size, check:engine-sql-ratchet: all rc 0. Evidence: `evidence/c7/`.
- Targeted (3 arms): c1-topology-recoveries 2/0; with persistence-topology-recovery(-fairness),
  worktree-refresh-recovery-row-gbra130, journal-receipt-reads-direct, c1-resumable-refreshes: 15/0.

## Item 7 detail

- Caller: `const scan=(after)=>engine.listTopologyRecoveries(host,after,limit)`. The removed text equals
  engine-sql/persistence-claims.ts TOPOLOGY_RECOVERIES_SQL byte for byte (sha256 prefix 8f74ce2393b3ecf4, pinned in the
  test); same params [host, after, limit]. No member, crate, golden, coverage or digest change.
- PR review note: on Postgres the scan moves from engine.executeRaw to the facade's preparationRead (same SQL text), as in
  item 6 part 1.
- Ratchet: topology-recovery.ts execute_raw 17 -> 16.
- Test `test/engine-parity/c1-topology-recoveries.test.ts` (added to postgres-unit-arms.txt): sha pin; every arm runs
  recoverSourceTopologies with spyOn on the member: empty, foreign-host change (limit 40 clamped to 16), owned change twice
  (cursor pass then restart). Expected asks are pinned exactly.
- Mutants (each restored by cp + cmp): M1 caller reverted to b9441de0f6 1/1 (Rust raw_sql); M2 hostIdFor() 1/1;
  M3 no 16 clamp 1/1; M4 no cursor 1/1. All KILLED. sha256: test b97994cd, topology-recovery.ts f6b275ab.
- Digest b5a852a8 unchanged.

## take-proposals on Rust (lead asked to confirm after item 7)

Still 10 pass, 3 fail. Traced with a temporary file-append hook in rust-engine/errors.ts capabilityMissing (reverted, cmp
verified), per case with `-t`:
1. accept-promotes: raw_sql at takes-prepare.ts:102 heldTakeRows (pinned terminal), raw_sql at page-body/projection.ts:235
   x2 (carry), plus one `pages` readPageIndexingState refusal from page-state/projections.ts indexingContext.
2. accept-whose-take-cannot-be-written: raw_sql at projection.ts:235 x2 only.
3. Tally (expects refused 6, got 4) follows from 1 and 2.
topology-recovery.ts:224 no longer appears. The readPageIndexingState refusal also appears in the two passing cases (1 and
3 times), so it is caught; it was not in the lane-12 earlier trace only because that trace filtered to executeRaw.
Summary in `evidence/c7/take-proposals-refusals.txt` (whole file run).

## Next: forget-prepare.ts:111 (prepared, not built)

- readForgetTarget (forget-prepare.ts:110) and ownerReachesFact (:99) have typed members: engine-sql/memory-mutation-reads.ts
  readForgetTarget and ownerReachesFact, facade part8-82-facade.ts, Rust store-members/memory-mutation-reads.ts, pins in
  test/memory-mutation-reads-sql-pin.test.ts.
- Byte identity: memberReadsSql(alias,{owner:true}) returns ownerReadPolicyFragment(...), so ownerReachesFact is
  identical. readForgetTarget with ownPage binds the slug as $3 and $4 where the raw text reused $3 (already pinned and
  documented in the pin test); the reader param `member:<slug tail>` matches.
- Callers that pass `tx` (forget-prepare.ts:194/196) must keep the transaction's executor; check _part882Exec on a tx engine.
- Rust: readForgetTarget refuses remoteFloor without ownPage; ownerReachesFact refuses an owner bound to a member.
- Other raw sites in the file (:54, :57, :71 refuseForgetReachingOtherCopies) map to isFactEntityUnbacked,
  readLinkedFactCopies, hasHiddenFactCopy (the linked-copies join text matches at a glance; pin it byte for byte before
  moving it, and note the raw forms run on `tx`).
- Baseline forget-prepare.ts execute_raw 7. correct.ts and memory-mutations.ts call these wrappers too.

## Digests and addon

- Adapter digest 539ea527 -> b5a852a8 (item 6 part 2, PRIVACY FLAG, accepted inside the one evidence-epoch reset);
  unchanged by item 7. Addon d938fc48 (no crate change in lane 12).

## Lane state

Compaction count at rotation: 4. No subagents used. Model: Claude Opus.

## Machine notes

Runners in `evidence/runners/` (ROOT /code/garrytan/gbrain, addon /var/tmp/addons/gbrain_engine.d938fc48.node, docker
Postgres `pg17j12` at 127.0.0.1:55432). `full-j12.sh` runs gate, guards, the seven checks, verify and the tree hashes;
change its output dir with sed first. `arm.sh <tests>` runs pglite, postgres and rust arms. Extras in extras.txt.
Typecheck with `bun run typecheck` (plain bunx tsc runs out of memory). Mutants revert to b9441de0f6, never HEAD.

## Named limits (carry forward)

Everything in `../c1-journal11-20261213/HANDOFF.md`, plus:
- Writer status with a host id stops at listHostConsumers; diagnostics swallow refusals.
- R7 remember (carry); memory-proposals fixed answers; `gbrain tag` refuses at canonical-projections.ts:708 until #11727.
- RENEW-SWALLOW-2 (ruled A), PUT-WARNING-1, HARNESS-PROXY-1.
- Privacy flags: readWriterSlugFence, trueUpReservations, brainServes, memory-proposals, writer status (34cbe9f1 ->
  539ea527), listResumableRefreshes (539ea527 -> b5a852a8).
- SHADOW CENSUS CHANGES: renewWriteClaim. MERGE NOTE: keep rethrowInterruptedLinkRead and rethrowEngineRefusal.
- Part 7b commits c44b191bbe, 4d50c4df79, 4ec672c6b9 are not in journal.
- A1: a cross-process refusal, or one through another writeResponse caller, stays unlabelled; review question on the
  shared error object carrying why/fix annotations.
- `sources add --path` refuses at sources-ops.ts:559 (carry), swallowed refusal at mcp-usage.ts:138.
- Segment sweep on Rust: sweepSegments refuses (page_body not exported); listOwnedBoundSources refuses managed_persistence.
- Resumable refreshes on Rust: hostRoot refuses managed_persistence (unreachable without managed mode); worktree-refresh
  `SELECT last_commit FROM sources WHERE id=ANY` stays raw (listSourceLastCommits orders by COLLATE "C"). Rust breaks
  equal created_at ties by store order; Postgres leaves it unspecified.
- Topology recovery on Rust: with a listed change, withTopologyLocks (topology-locks.ts:46,
  `SELECT brain_id FROM persistence_brain WHERE singleton=1`) refuses raw_sql (unreachable without managed mode).
- take-proposals red on Rust: heldTakeRows (pinned) and projection.ts:235 (carry).
