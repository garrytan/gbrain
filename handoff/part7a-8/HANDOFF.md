# Part 7a handoff 8 (rotation 11 to rotation 12). Throwaway branch: never merge, never copy handoff/ into the PR.

PR: https://github.com/garrytan/gbrain/pull/11384 (branch `vorflux/part7a-wip`).
Head at handoff: **994a4efe061675b89e7f17e09bd4072fc1ec1877** (pushed, ff from 508b421c5c). origin/master 1cb27ce01f (merge-tree clean; do not chase).
CI at handoff (2:58 PM PST Dec 10): 11 pass, 19 pending, 36 skipping, 0 fail on 994a4efe06.

Read first: handoff/part7a-7/HANDOFF.md and handoff/part7a-6/HANDOFF.md (gstack restore table, receipt-write template, "After the decision" step 1). All standing gates and rulings from the brief EMBER-7a-r11-successor still hold (EMBER-p7-r10-A, EMBER-p7-r10-B, EMBER-p7-r11-ov1 A).

## Rulings in force
- EMBER-p7-r10-B: reproduce p6 outside-voice #1-9 on the exact head (PGLite + Postgres + Rust), fix real ones test-first with revert-red proof, false positives become notes with evidence. #3 match master. #5 match TS reference bytes; if TS on PGLite prints the same line it is parity, note it. Then ONE /ship review limited to the fix commits (5 readers incl. outside voice) = final round. Then real SHIP_RECEIPT, Agent notes PATCH + read-back, CI green on exact head, READY, free disk.
- EMBER-p7-r10-A: close the 32 old findings through the tool's mechanism (never hand-edit ledger); receipt has no hand-written values; full suite runs as full-ci in the merge lane.
- EMBER-p7-r11-ov1 = A: #1 stays at byte parity, no code change. Agent notes record #1 as a master bug with the repro. A separate session builds the master fix; do NOT build it. If that master fix lands first: merge master only on conflict or when the owner asks; then make Rust `embed_backfill.rs` `embedding_withdrawn()` match, test-first, probe on all arms. If this PR lands first, the master fix PR carries the Rust change.

## p6 outside-voice findings: status
| # | Status | Commit / evidence (logs in r11-logs/) |
|---|---|---|
| 1 | Master bug, parity (ov1 A) | 0/2 on master PGLite+PG, head PGLite+PG, head Rust. probe1-*.txt, probe-scope-embed*.{ts,rs}. Parent told (msg 10942843). |
| 2 | NOT STARTED (analysis: master parity) | Master embed-facts used the same `f.xmin::text=$6` install. Write evidence test: another txn edits between scan and install -> installed=0. |
| 3 | FIXED 3c17ffc1d2 | placeRelinkedFact throws on action not link/retire before any write; facts21 case "refuses an action other than link or retire...". f3-*.txt |
| 4 | NOT STARTED (analysis: master parity) | Same FOR SHARE statement on master. Evidence test: conn A FOR SHARE, conn B INSERT embedding_disabled=true does not block; run on master and head. |
| 5 | REPRODUCED; parity per ruling -> note | Preview bytes identical on all 3 arms: `next_command: "gbrain chronicle-backfill --limit 1000 --yes"`. `--yes` on Rust refuses `engine_capability_missing` raw_sql at ledger.ts:137 upsertChronicleRow (from backfill.ts:160). PGLite/PG queue 1. f5-probe.txt, probe-f5.test.ts. Note: on master the Rust arm refused even the dry run, so master never advised `--yes` on Rust. Ruling text says identical bytes = parity note; mention this nuance in the DECISION batch with #2/#4 (option: keep note vs. make the Rust preview stop advising --yes). |
| 6 | FIXED 7e1d2687da | Rust insertFactWithdrawal calls throwIfRequestAborted() before storeCall. f6-*.txt |
| 7 | NOT STARTED | owner-ipc/confirming-reads.ts:787 membersWaitingFor; readPeoplePromotionReceipt overtakes its write (server.ts:194). Repro in test/rust-owner-ipc-confirming-reads.test.ts. |
| 8 | FIXED (test) 994a4efe06 | e2e case renamed "(the Rust arm stops on raw_sql)"; rustBackfillStop asserts code, isCapabilityRefusal raw_sql, frame `at embedStaleFacts (...embed-facts.ts:`, sent=[] installs=[]. Mutation red: f8-mutation-red.txt. PR body line 47 says seeded-embedding-withdrawal "all green" on 3 arms: correct/disclose in Agent notes. `embed --stale --facts` on Rust stops on raw_sql = master parity. |
| 9 | FIXED 29d9aa8e0b | FactEmbeddingInstall gets signal; SQL member + Rust adapter check per row; embed-facts passes signal. Revert-red per arm. f9-*.txt |
| 10 | Duplicate, ruled EMBER-p7-capy-0x14 | |

Each fix commit carries `Review-Finding: p6/outside-voice#N reader=outside-voice`.

## Machine notes
- env: handoff/part7a-8/env7.sh (addon path, GBRAIN_TEST_RUST_ARM=1, local docker PG on 5434, CARGO_PROFILE_DEV_DEBUG=line-tables-only). `GBRAIN_TEST_BACKEND=postgres` = PG only; unset = all arms.
- Postgres: `docker run -d --name gbrain-test-pg -p 5434:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test pgvector/pgvector:pg16`.
- Addon: `CARGO_PROFILE_DEV_DEBUG=line-tables-only bun run rust:build` (about 20+ min cold).
- facts21 file: set `FACTS21_ONLY_MEMBER=<member>` when filtering with `-t`.
- Gates passed on #3/#6/#9/#8 edits: typecheck, check:module-size, check:function-size (0 raises), check:engine-sql-ratchet. No new parity file, so coverage/regen unchanged.
- gstack NOT restored in rotation 11: `~/.claude/skills/gstack` must be aa6e98214 (1.110.2.0); restore launch file, gs.sh, part7a-lane.sh, p7a/, run dir, ~/.gstack project/ship-run/pregate and <repo>/.gstack/tmp from handoff-6/7 copies. p6 token fe524335-46f3-4c72-962f-9d1a7e979106 at 508b421c5c: judge, verify, review-log row (`--finish`), receipt, budget close (ship-20261210T185409-a3992e), receipt result still not done. Mechanics: /memory/knowledge/gstack/when-running-gstack-ship-on-vorflux.md. Outside voice: `bash /memory/scripts/vorflux-gpt-review.sh`.

## Agent notes to carry (PATCH only the "Agent notes" section, then read back)
- Old full finding->SHA map: copy verbatim from handoff-7 HANDOFF.md / the r11 brief.
- New p6 map: table above (#1 master bug with repro numbers incl. Rust 0/2; #5 note; #2/#4 per DECISION result).
- Specialist test notes: test/engine-surface-coverage.test.ts:508 (readChronicleRow smoke depends on upsertChronicleRow smoke order); test/part7-facts-member-isolation.test.ts:60 (literal vs identical literal; AUDIT_ROW_SOURCES never read).
- 2 low notes pages.ts:412 (p2/outside-voice#10, p3/outside-voice#8): four fact UPDATEs on an empty retention purge.
- Head merge history: 2643e7ee64 = master 43182fdf53 (#11416 unit-shard OOM fix).
- 3 cli-contract D5 JSON cases fail locally on clean master; master Test push run 48650407862 is green.
- Disclosures: gstack pinned aa6e98214; p1 trailers lack ` reader=`; budget spend before ledger rebuild unmetered; detached HEAD ~5 s (record.md); p4 token abandoned; p5 fix-check reader blocking=0; receipt has no --pregate.

## Next steps (in order)
1. #7: reproduce on all arms; fix test-first or note with evidence.
2. #2 and #4 evidence tests (master + head). Then ONE DECISION to the parent with lettered options (recommend the ov1 pattern: keep parity, record as master bug); include the #5 nuance.
3. Restore gstack; finish p6 judge/verify/review row; one scoped /ship review of 3c17ffc1d2..HEAD with 5 readers incl. codex outside voice (final round).
4. Receipt, Agent notes PATCH + read-back, budget close, receipt result, CI green on exact final head.
5. Free disk (rust/target/debug, worktrees). READY with head SHA + SHIP_RECEIPT line.
