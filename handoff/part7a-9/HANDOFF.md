# Part 7a handoff 9 (rotation 12, after compaction #2)

Throwaway branch. Never merge. Never copy handoff/ into the PR.

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`.
PR head at handoff: **629d9ad61b** (tree e46978d942). Pushed, working tree clean.
Master base unchanged: 1cb27ce01f. Do not chase master.

All standing gates, rulings and the report contract from handoff-8 still apply
(A1 test-first with revert-red, A2 no full test.yml locally, no test loosening,
no raw-sql baseline raise, byte-identical output, fast-forward only, no
FORMAT_VERSION change, no labels, no PR comments, edit only Agent notes,
no names, never print an environment, never merge).

## What this rotation did

1. Rebuilt the Rust addon. Owner-IPC suites: 177 pass, 6 skip, 0 fail.
2. Pinned gstack at aa6e98214 (1.110.2.0) in ~/.claude/skills/gstack and
   certified it (`gstack-capy-install --for ship`). Launch file path in
   state/gstack-ship-launch-file.
3. p6 judged and verified (token fe524335-46f3-4c72-962f-9d1a7e979106).
   p6 review-log row logged with --finish. REVIEW_LOOP open=0 after p6.
   The row is stamped at 890cc81bf7 with review_binding uncaptured (disclose).
4. Commits: d388daee3a (adapter digests), 890cc81bf7 (p6/outside-voice#7,
   OWNER_IPC_OPERATOR_HELD_READS), **629d9ad61b** (p7/specialist-batched#1:
   regenerated test/engine-parity/coverage.tsv; red 10/1, green 11/0;
   check:regen-all fresh; 16 related test files 296 pass 0 fail with the
   Rust arm and Postgres env).
5. p7 final round, token **9fea017b-0fc1-423c-b35f-d9473c514031**.
   Scope implemented as standalone renders at range base 508b421c5c (disclose).
   Targeted brief came from the p7t manifest; p7t's other briefs were never sent
   (disclose).
   All five readers are dispatched, sent and COLLECTED:

   | Reader | Ledger | Findings |
   |---|---|---|
   | specialist-batched | p7 | #1 CRITICAL (FIXED 629d9ad61b), #2 INFORMATIONAL |
   | adversarial-native | p7 | 0 |
   | red-team | p7 | 0 (read tree e46978d942) |
   | outside-voice (gpt-6.2-astra, native claude-opus-4) | p7 | 7, 6 declared blocking |
   | targeted | p7t | 0 |

   Replies: $RUN/p7/*.reply.md, $RUN/p7/outside-voice.out, $RUN/p7t/targeted.reply.md.
   Merged: $RUN/p7/merged.jsonl (9 ids). p7 is NOT judged yet.

## Open p7 findings (reproduce on every arm per EMBER-p7-r10-B)

- **outside-voice#1 (High, blocks)**: Rust `installFactEmbeddings` adapter
  (src/core/rust-engine/store-members/part7-facts.ts:32) checks the signal once,
  then the native batch has no cancel token, so a cancel after dispatch can
  still install every row. Claims the 29d9aa8e0b test fires the abort from a JS
  getter before native dispatch. Check against master Rust: if master Rust has
  the same gap it is parity (named loss); if the head's fix only covers the
  pre-dispatch case, decide fix vs DECISION to parent.
- **outside-voice#2 (Medium, blocks)**: SQL install loop
  (src/core/facts/embedding-stale-members.ts:70) does not re-check the signal
  after the last UPDATE; reviewer saw `{installed:1}` with an aborted signal on
  a one-row batch. embedStaleFacts has an outer check. Compare with master.
- **outside-voice#3 (Medium, blocks)**: confirming-reads.ts:800. When
  readPeoplePromotionReceipt hits its deadline behind acquirePeoplePromotionLease,
  ownerEarlierCallRunning advice says the receipt read confirms the write, but
  the receipt omits lease_holder/lease_until. Likely a real gap introduced by
  890cc81bf7's OPERATOR_HELD_READS: operator-confirmation members should keep
  operator-inspection advice. Test-first.
- **outside-voice#4 (Medium, blocks)**: confirming-reads.ts:838. Held read is
  compared with all running writes by member name, so later overlapping writes
  can starve it. Compare with how master's held-read lookup worked before the
  regression commits (afd497ef49, cb37bb53ba, 2b4e44a729, 634ba52df4).
- **outside-voice#5**: same as specialist-batched#1. Fixed in 629d9ad61b.
- **outside-voice#6 / specialist-batched#2 (Low)**: orphan tests rely on the
  owner starting the write within 80 ms. Same pattern as the 3 pre-existing
  tests at lines 113/132/143 on the base; a late start fails loudly
  (not_started is not outcome_unknown), it cannot pass falsely. Proposed: note,
  no change. 296/296 green locally.
- **outside-voice#7 (Low, no block)**: the Rust backfill test proxy at
  test/engine-parity/part7-seeded-embedding-withdrawal.test.ts:165 counts only
  root-engine installs, not tx installs. Proposed: tighten the test (wrap the tx
  handle or assert the seeded rows stay stale) if cheap; it only strengthens.

## Next steps

1. Restore: `tar xzf state/run-p6-p7.tgz -C /code/.generated_artifacts/part7a-ship-d728b0`,
   `tar xzf state/gstack-home.tgz -C ~/.gstack`, copy scripts/gs.sh to /var/tmp/gs.sh
   and scripts/part7a-lane.sh to /var/tmp/. Re-pin gstack at aa6e98214 and rerun
   the capy install if this is a new machine. Rebuild the addon with
   CARGO_PROFILE_DEV_DEBUG=line-tables-only.
2. Reproduce p7 outside-voice #1-#4 on head and master, every arm. Fix real
   ones test-first with revert-red and trailer
   `Review-Finding: p7/outside-voice#N reader=outside-voice`. Send any true
   DECISION (for example #1 if master Rust shares the gap) to the parent.
3. Judge p7 (and p7t). `verify --targeted-out` on p7t, `verify --outside-voice-out` on p7.
4. Log the p7 row with `--finish 9fea017b-...`, range_base 508b421c5c, and all
   prior ledger ids with dispositions. Any new fix after p7 means the round cap
   is hit: record it honestly (fix commits reviewed by tests, not a new pass).
5. Receipt, pregate, budget close, `gstack-ship-receipt result --pr 11384`,
   Agent notes PATCH and read-back, CI green on the exact head, free disk,
   READY with SHIP_RECEIPT. Full list in the handoff-8 summary steps 7-11.

## Disclosures to carry into the Agent notes

p4 token cb66dd46 abandoned; p5 reader d712dc59 blocking=0; ~5 s detached HEAD
then 10/10 rerun; budget ledger rebuilt (earlier spend unmetered); gstack pinned
aa6e98214; p1 trailers lack reader=; PR body line 47 claim corrected (#8);
3 cli-contract D5 JSON cases fail locally on clean master 43182fdf53 while
master run 48650407862 is green; p6 row stamped 890cc81bf7 with binding
uncaptured; p7 scope as standalone renders at 508b421c5c; targeted from p7t
with unsent briefs; red-team read tree e46978d942 (after 629d9ad61b) while the
other p7 readers read e3a9f7afd6; check:regen-all does not cover
test/engine-parity/coverage.tsv, which is how p6 fixes left it stale.
