# Part 7a handoff 10 (rotation 13, compaction #2)

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`.
Head: 9da36ef221 (pushed ff). Base of this handoff branch: handoff-9 (a55b7202b6).
Do not copy handoff/ files into the PR.

## Contract (unchanged)

Finish the PR to READY. Report only READY, BLOCKED, DECISION or HANDOFF.
The brief, ruling EMBER-p7-r13, ruling EMBER-p7-r13-ABCD and all earlier rulings
(EMBER-p7-r10-A, EMBER-p7-r10-B, EMBER-p7-r11-ov1 A, EMBER-p7-r12-5,
EMBER-p7-r12-2-4, EMBER-p7-capy-0x14) apply in full, with the standing gates and
the Agent-notes contents list.

Gates: ff only (no rebase, no force-push, no master merge; do not chase master
44449de19f). Commit and push after each tested step. No loosened tests, no raw-sql
ratchet raise, no FORMAT_VERSION change. 0 of part 6b's 11 members in the diff.
Byte-identical output except the one advice line ruling B changes on purpose.
Build with `CARGO_PROFILE_DEV_DEBUG=line-tables-only`. No full test.yml locally.
No labels, no PR comments, no messages to other sessions. Edit only the Agent
notes with gh REST PATCH, then read them back. No names, Slack IDs or timestamps
in PR text. Never print the environment. Never merge.

## Ruling EMBER-p7-r13-ABCD

- A: A2, scoped. Fix #1 for installFactEmbeddings only (direct Rust call runs in
  its own transaction, checks the signal after the store call, rolls back, throws
  the same AbortError bytes). Test-first, revert-red. The same gap in master Rust
  write adapters is a pre-existing named gap and a master follow-up: list them in
  the Agent notes and mention A3 (native cancel token) as a later idea.
- B: B1. Fix #3 test-first; bytes identical on PGLite, Postgres and Rust. Name the
  changed advice line in the Agent notes (it changes TS output from master on purpose).
- C: C1. #4 is a master bug kept at parity; note cites the repro on master 44449de19f.
- D: D1. #6 and #7 stay notes.

## Commits this rotation (all pushed ff)

1. c1d14ec770 "fix: a cancelled fact embedding backfill no longer keeps the last
   row it installed" (`Review-Finding: p7/outside-voice#2 reader=outside-voice`).
   `src/core/facts/embedding-stale-members.ts` adds `q.signal?.throwIfAborted()`
   after the loop. New parity case in test/engine-parity/part7-facts21.test.ts.
   Red on PGLite before ({installed:1}, stale 0), 27/27 green on 3 arms,
   revert-red on PGLite and Postgres. coverage.tsv installFactEmbeddings 4->5.
2. 9df5e6841b "fix: cancelling a direct fact embedding install on a Rust brain no
   longer keeps the row" (`p7/outside-voice#1`). Rust adapter
   `src/core/rust-engine/store-members/part7-facts.ts` installFactEmbeddings: when
   not in a tx scope, it runs `transaction.call(this, brain, tx => tx.installFactEmbeddings(install))`;
   inside a scope it checks the signal before and after storeCall. Pattern copies
   readWriteWatermarkRow in persistence.ts. New parity case (direct call, abort at
   dispatch). Red on Rust, 28/28 green on 3 arms, revert-red on Rust.
   coverage.tsv 5->6; adapter digest regenerated.
3. 9da36ef221 "fix: a timed-out read held behind a people-promotion write no
   longer calls its next answer final" (`p7/outside-voice#3`).
   `src/core/rust-engine/owner-ipc/routes.ts` ownerEarlierCallRunning: for
   OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED writes the suggestion now says "Do not
   rerun ${earlier}, and do not take ${member}'s answer as final for it: no public
   confirming-read member verifies every affected row and the lost response for
   that call. Wait until the earlier owner call has ended before an operator
   inspects the durable store state to decide what to do next. If it never ends,
   check the owner process log." THIS IS THE NAMED CHANGED ADVICE LINE (affects
   insertPeoplePromotionReceipt, patchPeoplePromotionReceipt,
   acquirePeoplePromotionLease, releasePeoplePromotionLease,
   settleNoopEmbeddingRows). Test in test/rust-owner-ipc-orphans.test.ts covers
   pglite/postgres/rust owner kinds x 5 pairs, exact bytes. Red 14/1, green 15/15,
   revert-red.

After 2 and 3: coverage.test, regen:all, check:regen-all, typecheck,
check:module-size, check:function-size all rc=0. Related suites all green (see
handoff summary in the session for counts: part7-facts-rust-adapter 49,
member-isolation 22, caller-output-capture 17, e2e fact-embedding-backfill-parity
44, owner-ipc suites all green).

## Parity notes for the Agent notes

- #1 residual: inside a caller's transaction the Rust member throws AbortError
  after the write without a savepoint; a caller that catches and commits keeps the
  row. The only production caller (embed-facts) lets the error propagate.
- Master Rust adapters that check the signal only before the store write (named
  pre-existing gap; SQL arms after-write checks NOT verified): addTimelineEntriesBatch
  (timeline.ts), upsertChunks (chunks.ts), addTakesBatch (takes.ts), addLinksBatch
  (links.ts), expireStaleWriteClaims and stampWorktreeHeartbeats (persistence.ts),
  updateTakeEmbeddings (embeddings.ts). Follow-up idea A3: native cancel token.
- #4: master bug at parity. repros/ov4-master44449.txt shows it fails on master
  44449de19f (answered null rather than ['w1']); ov34-head-final.txt shows #3
  passes and #4 still fails at the head.

## gstack state

- Env: copy scripts/gs.sh to /var/tmp/gs.sh and `. /var/tmp/gs.sh`
  (RUN=/code/.generated_artifacts/part7a-ship-d728b0). Launch file path is in
  state/gstack-ship-launch-file. gstack pinned aa6e98214 (1.110.2.0).
- Restore: `mkdir -p $RUN && tar xzf state/run.tgz -C $RUN`;
  `tar xzf state/gstack-home.tgz -C ~/.gstack` (backups/ excluded, 58 MB).
  Docs audit files `$RUN/docs/docs-p7a-*-{pre,post}.json` are NOT in $RUN now;
  look in handoff-9 state/p7a-selected.tgz, else re-run the docs audit (it may be
  stale after the 3 code fixes anyway).
- p7 judged: all ids at label; ov#5 duplicate_of specialist-batched#1; #7 Low.
  `JUDGMENT: ok added=0 promoted=0 folded=1`. p7t: nothing to judge.
- verify p7t: `VERIFY: dirty briefs=4 outputs=1` (3 unsent briefs, disclosed);
  TARGETED_RECORD classes=money,gate,auth status=done findings=0 read=890cc81bf725
  -> $RUN/p7t/targeted-record.json.
- verify p7: `VERIFY: clean briefs=4 outputs=4`; OUTSIDE_VOICE_RECORD completed
  -> $RUN/p7/outside-voice-record.json. REVIEW_EXCLUDE digest ed2eddff... is for
  the OLD head; re-render at the final head.
- p7 row logged with `--finish 9fea017b-0fc1-423c-b35f-d9473c514031`, rc=0
  ($RUN/p7-row.json). pass 7, range_base 508b421c5c, 53 findings. Dispositions:
  sb#1 fixed 629d9ad61b; sb#2 noted D1; ov#1 fixed 9df5e6841b; ov#2 fixed
  c1d14ec770; ov#3 fixed 9da36ef221; ov#4 noted C1; ov#5 fixed 629d9ad61b
  (duplicate); ov#6 noted D1; ov#7 noted D1. Stamped 9da36ef221 tree 14e41ad285e6.
  review_binding state 'changed' (start_wtree e3a9f7afd6 -> end 14e41ad285): DISCLOSE.
- Review loop summary (this rotation, $RUN/review-loop.out):
  `REVIEW_LOOP: passes=6 blocking_found=40 deferred=0 noted=15 fixed=40 scope=frozen unbound=38 ledgers_read=3`.
  blocking found = fixed, so nothing open. unbound=38 are p2/p3 ledger ids whose
  dispatch ledgers this run did not keep, plus 2 trailers (ci/rust-engine-store-boundaries,
  capy 01M9GKF71QCCZZH3E622TQCPXF). Disclose; check whether the receipt accepts it.

## Next steps

1. Re-render the pass at the final head (`gstack-review-dispatch pass --base master
   --out <new dir> --pass 1`, then verify) for a head-correct review_exclude digest.
2. `gstack-pregate --allow-repo-commands --base master --policy-from base` at the
   final tree -> .gstack/tmp/pregate.json.
3. `gstack-ship-receipt write --pr 11384 --run part7a-ship-d728b0 --base master
   --gate @.gstack/tmp/ship-gate.json --pregate .gstack/tmp/pregate.json --issues
   @.gstack/tmp/issues.json --review-loop @$RUN/review-loop.out --docs
   @.gstack/tmp/docs-audit.json --docs-post <post> --docs-pre <pre>
   --budget-record $RUN/record.md --review-exclude <d> --outside-voice
   @$RUN/p7/outside-voice-record.json --review-targeted @$RUN/p7t/targeted-record.json
   --body <body>`. Keep stdout (receipt block) and stderr (`SHIP_RECEIPT:`).
4. `gstack-ship-budget close`, then `gstack-ship-receipt result --pr 11384`.
5. PATCH the Agent notes (PR body copy: state/pr-body.md) and read back. Contents:
   full finding->SHA map; parity notes above; the named changed advice line; p6 #2
   false positive (xmin 742 vs 743 PGLite, 1637 vs 1638 Postgres); coverage.tsv
   lesson (check:regen-all does not cover it); specialist and low test notes;
   merge history and line counts; all disclosures (below plus p7t dirty, p7 binding
   changed, review-loop unbound=38); cli-contract D5 note.
6. CI green on the exact head. Free disk: `git worktree remove /var/tmp/master-wt`,
   `/var/tmp/master44`, `/var/tmp/h10wt`, rust/target debug. Send READY with head
   SHA and the receipt line.

## Disclosures carried from handoff-9

p4 token cb66dd46 abandoned; p5 reader d712dc59 blocking=0; ~5 s detached HEAD
then 10/10 rerun; budget ledger rebuilt (earlier spend unmetered); gstack pinned
aa6e98214; p1 trailers lack reader=; PR body line 47 claim corrected (#8);
3 cli-contract D5 JSON cases fail locally on clean master 43182fdf53 while master
run 48650407862 is green; p6 row stamped 890cc81bf7 with binding uncaptured; p7
scope as standalone renders at 508b421c5c; targeted from p7t with unsent briefs;
red-team read tree e46978d942 (after 629d9ad61b) while the other p7 readers read
e3a9f7afd6; check:regen-all does not cover test/engine-parity/coverage.tsv.
New this rotation: 3 fixes after the final review pass (covered by tests, not a
new pass); p7 review_binding 'changed'; review-loop unbound=38.
