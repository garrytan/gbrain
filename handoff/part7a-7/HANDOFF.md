# Part 7a handoff 7 (throwaway branch, never merge)

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`. Based on handoff-6 (f35ba1bfe1); the handoff-6 restore table still applies.

## State at handoff (2026-12-10, about 22:35Z)

- HEAD = origin/vorflux/part7a-wip = 508b421c5c454f512c26c044c9e17d9479c4b18a, tree 7bdea6aa5538. Working tree clean. Previous head 2643e7ee64.
- 508b421c5c is test-only: test/engine-parity/part7-repair33.test.ts afterAll now loops over `selected()` from `parityArms(testBackends())` instead of a hard-coded `'pglite'` arm. Trailer `Review-Finding: p2/outside-voice#9 reader=outside-voice`.
  - Red: GBRAIN_TEST_BACKEND=postgres gave 12 pass, 1 fail (`pglite:replayPagePurges not reached`, p7a/ov9-red.txt). 772699d80b had fixed four sibling files but not this one.
  - Green: 12/12 on Postgres-only, the census lane (no DATABASE_URL) and PGLite+Postgres. typecheck rc=0, check:regen-all rc=0.
- CI on 508b421c5c at 22:33Z: 52 pass, 5 pending, 40 skipping, 0 fail. No labels, not draft, MERGEABLE.

## p6 read-only verification pass (ruling EMBER-p7-r10-A)

- Token fe524335-46f3-4c72-962f-9d1a7e979106 (run/p6-token), head 508b421c5c, route `--pass 0 --last none --prior-rounds 3 --prior-full 3 --pass1-depth full` (READ_ONLY, 5 readers, class gate, depth full). REVIEW_EXCLUDE digest ed2eddff8eb88d22a04d580646d78ca8bc07fee9db68ed5438a3f270f5c34068.
- All 5 readers collected (COLLECT_VERDICT agrees=yes each): specialist-batched 0 blocking (2 testing nits), targeted 0, adversarial-native 0, red-team 0, outside-voice (codex-cli, gpt-6.2-astra, openai) 10 blocking. merged.jsonl has 12 rows.
- NOT done: judge, verify, review-log row, re-plan, summary, receipt, Agent notes PATCH, budget close, receipt result.
- Separate fix-check (p7a/p6-fixcheck.txt and p7a/p6-verify-list.md): of the 34 earlier ids, 30 FIXED with named regression tests; 2 RULED (p2/outside-voice#8, p3/outside-voice#7, ruling EMBER-p7-capy-0x14); 2 Low STILL_PRESENT (p2/outside-voice#10, p3/outside-voice#8, pages.ts:412, four fact UPDATEs on an empty retention purge).

### Outside-voice p6 findings (run/p6/outside-voice.out). All cited files are in the branch diff.

| # | Sev | file:line | Claim | First triage |
|---|---|---|---|---|
| 1 | High | rust/crates/gbrain-store/src/facts/embed_backfill.rs:135; src/core/facts/embedding-stale-members.ts:23 | withdrawn `memory/scope` claim (entity_slug null) checked only under `*`, can reach the embedding provider | Not reproduced. The SQL batch says it composes master #11356 fragments verbatim, so this may be master behavior kept for parity. Needs a repro on master vs head. |
| 2 | High | src/core/facts/embedding-stale-members.ts:38 | xmin version check passes after a second edit in the same transaction; old vector stamped with md5 of new text | Reviewer says a PGLite check confirmed same xmin. Not reproduced here. |
| 3 | High | src/core/engine-sql/part7-facts.ts:81 | any action other than `link` runs the retire UPDATE | Static read confirms the ternary. Reach depends on callers validating RelinkPlacement.action. |
| 4 | Med | src/core/engine-sql/embedding-install.ts:62 | FOR SHARE locks nothing when the embedding_disabled row is absent; disable can commit mid-install | Not reproduced. |
| 5 | Med | src/core/chronicle/backfill.ts:137 (ledger.ts:137, campaign.ts:55) | Rust preview recommends `--yes`; apply hits executeRaw, which Rust refuses | Not reproduced. |
| 6 | High | src/core/rust-engine/store-members/trust-withdrawals.ts:14 | aborted signal not checked after writer-gate admission | Not reproduced. Compare CancelOpts sites. |
| 7 | Med | src/core/rust-engine/owner-ipc/confirming-reads.ts:787 | receipt/lease writes moved to operator-inspection set; receipt read can overtake its write | Not reproduced. |
| 8 | Med | test/engine-parity/part7-seeded-embedding-withdrawal.test.ts:112 | Rust arm accepts a raw_sql refusal before any assertion | Not reproduced. |
| 9 | Med | src/core/embed-facts.ts:200 | composed signal not passed to the install loop | Not reproduced. |
| 10 | Med | rust/crates/gbrain-store/src/facts/part7_repair33.rs:112 | full impact-log decode per job delete | Duplicate of p3/outside-voice#7, already RULED (EMBER-p7-capy-0x14: keep the full 0x12 scan). |

The brief says a new must-fix comes back as a DECISION. Findings 1-9 are new (no earlier pass names these topics; grep in run/p1..p5).

## Next steps after the DECISION

- If fix: each finding test-first in this PR (red, then green), trailer `Review-Finding: p6/outside-voice#N reader=outside-voice`. Then one scoped review of the fix commits (owner to say whether it counts against the cap).
- Then judge (judged.jsonl), verify, review-log row with --finish fe524335-..., re-plan, summary, receipt (no --pregate; disclose), Agent notes PATCH and read-back, budget close (ship-20261210T185409-a3992e), receipt result, CI on final head, free disk.
- Specialist nits for Agent notes: test/engine-surface-coverage.test.ts:508 (readChronicleRow smoke depends on upsertChronicleRow smoke order); test/part7-facts-member-isolation.test.ts:60 (literal compared with identical literal, AUDIT_ROW_SOURCES never read).

## Disclosures

- gstack pinned at aa6e98214 (1.110.2.0); upgrade declined mid-/ship.
- p1 fix-commit trailers lack ` reader=`; the planned close route is p6 review-row action fixed/noted, not trailers.
- Budget spend before the ledger rebuild is not metered.
- 3 cli-contract D5 cases fail locally on clean master 43182fdf53 too; master Test push run 48650407862 on 43182fdf53 is green.
