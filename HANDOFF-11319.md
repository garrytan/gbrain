# Handoff: PR 11319, "Hide unreadable pages from history, chunk, search and recall reads"

TL;DR: The PR head is f58387eb99. Every ruled fix (R1, R3, C, A#3, A#6, A#7 and the segmented room check) is pushed, test-first, with a revert-red. The last /ship run is not finished. A fresh session must record the ruled notes, run the one-round /ship to a SHIP_RECEIPT at the exact head, and get a clean cheap tier.

We learned that the ruled work fits in the PR, but the /ship bookkeeping does not fit in one 12-hour session. You should start the fresh session at step 1 of "Remaining /ship steps" below.

Names: this branch is in a public repository. The owner, merge-bot and review-bot names in the ruling texts are replaced with roles ("the lane owner", "the merge owner", "the review bot", "the repo owner"). Ruling codes, finding IDs and message numbers are unchanged. The unredacted texts are in the session history of the session that wrote this note.

PR: https://github.com/garrytan/gbrain/pull/11319 (branch `vorflux/master-privacy-reads`).

## Open items

1. Segmented room check (ruling EMBER-11319-capy-0577-1, finding 01M9K5MX7KGSBXT41NTTJZNGM5): fixed test-first in f58387eb99 (red, green, revert-red, green on PGLite and Postgres). The PR body names the extra segmented-body read as a speed loss. Nothing is open for this ruling except the /ship items below.
2. Ruled notes for the noted CRITICAL findings are not recorded. `gstack-review-plan` gives `next=voices` ("a blocking finding is open after 2 rounds: name it for the owner") until each noted CRITICAL has a ruled note. See "Remaining /ship steps", step 1.
3. The last /ship run (one round, the LAST) is not finished: no verify at the final head, no changelog.d fragment check, no Step 14.5 docs audit, no pregate at the final tree, no SHIP_RECEIPT, no `gstack-post pr-body`, no `gstack-ship-receipt result`.
4. PR body: the page-body-readers baseline line says "+1 (3bf19ab8ba)". A#7 (05776a4992) added one more row and the segmented room check added no row (the guard passed with no baseline change); the body r12 now says "two rows" (3bf19ab8ba and 05776a4992). Fix the count. Agent notes line 73 in body r12 ("This PR was opened by an agent...") is where the SHIP_RECEIPT goes (the rulings call it line 51).
5. CI at the final head is not checked. A clean cheap tier (0 fail, 0 pending) with rust-addon-required green is owed.
6. origin/master moved to eb94da3e1cb0. It is NOT merged. Do not merge master unless the merge owner calls a later master green. A plain merge of a green master is still needed before the full-ci ask.
7. Disclosures owed in READY: the Step 8 plan audit was skipped; Step 9.2.1 exploratory QA is owed; the p1 review-log row has no REVIEW_START token (none was captured).

## Commit chain on the PR branch (linear, all pushed, no rebase)

98f2f26555 (plain merge of 0393a130c9 + master 3278f93095) -> 59ef7dc9d6 R1 -> c054fcb07e R3 -> 1d844806e3 C -> 3bf19ab8ba baseline rows -> a6ae392978 A#3 -> fde8944312 A#6 -> 0c917376b8 prepare size limit -> 05776a4992 A#7 (inline pages) -> f58387eb99 segmented room check (01M9K5MX7KGSBXT41NTTJZNGM5)

## Finding -> SHA map

- CI verify guards -> 236b6bbf10
- Third test-isolation defect (add_link race stubs) -> a864dec766
- C1 chronicle event mapping -> 39ca05d440
- Soft-delete fix 01M9JTWEY4QS2FRX4ZG4QFYBDP -> 0393a130c9 (slashed-slug cases cannot go red on revert; disclosed)
- Master merge 3278f93095 -> 98f2f26555
- p1: 335f80507a, f8ba459297, 0bd8fead4b, af02701c51, d83609be5f, d557096ffd (A1), aa3cc8c4fa (R4 p1), 66d73255a0 (R1 p1), 23212a7ccc (B1), 92b0dc76a1 (C1), bf2d7cd3b5 (test-isolation #1), e24db009d3 (test-isolation #2 + Rust shadow rows; an assertion change, disclosed)
- p2 R1 (red-team#1/2#1, targeted#1/2#1) -> 59ef7dc9d6
- p2 R3 (red-team#1/2#3, outside-voice#5, targeted#1/2#2, adversarial-native#1/2#1) -> c054fcb07e
- p2 C (outside-voice#2) -> 1d844806e3, with 3bf19ab8ba (baseline rows) and 0c917376b8 (size limit)
- p2 A#3 (outside-voice#3) -> a6ae392978
- p2 A#6 (outside-voice#6) -> fde8944312
- p2 A#7 (outside-voice#7) -> 05776a4992 (inline pages only)
- 01M9K5MX7KGSBXT41NTTJZNGM5 (segmented room check) -> f58387eb99

## Repro tests and state (all green at the head; each went red before its fix and on revert)

| Fix | Test | Green counts |
|---|---|---|
| R1 | see 59ef7dc9d6 | green PGL and PG |
| R3 | see c054fcb07e | green PGL and PG |
| C | test/edit-page-hidden-citations.test.ts | PGL 24/0, PG 48/0 |
| A#3 | citation scan code-fence test (a6ae392978) | green |
| A#6 | test/hidden-citation-review-voices.test.ts "search's alias fan-out takes no name from a hidden citation"; test/hidden-citation-alias-vector.serial.test.ts | green |
| A#7 | voices "a room is not marked able to read a quotation its members cannot read" | PGL 4/0, PG 7/0 at 05776a4992; revert-red PGL 0/1, PG 0/2 |
| 01M9K5MX7KGSBXT41NTTJZNGM5 | voices "a segmented page is not marked able to read a quotation its members cannot read, and a late check is never readable" (includes the ROOM_DEADLINE_MS path: unknown/deadline) | red PGL 0/1 (readable: true); green PGL 5/0, PG 9/0; revert-red PGL 0/1, PG 0/2; green again PGL 5/0, PG 9/0 |

Not reproduced: none. Every A-class item named in ruling ship2-2 (#3, #6, #7) reproduced.

## Per-file sweep

Against e24db009d3 (base vs head, ruling c1-scope-2): 352 PGLite files, 193 Postgres files (filtered to files with a Postgres arm) and 17 Rust-arm files. No regression. Failures that are the same on base and head (environment): e2e mechanical doctor #4939 (78/1), e2e title-arm-postgres on PGLite, and e2e shadow-write-compare stdio burst and close on Postgres (`engine shadow seed` fails on base 98f2f26555 too). Summaries: /var/tmp/r5/fin/{finpgl,finpg,finrust,basepg2,basepg-part1,baserust}.summary on the old machine.

Check for C (1d844806e3, job f1c9cef2): 102 files green; PG shadow-write-compare burst and close 0/1 (environment, same on base); 24 PG files had empty output (the job ended early) and were rerun at the head: all 24 green (23 files under test/, plus test/skillopt/score.test.ts 22/0), on Postgres at the f58387eb99 tree.

Check for the segmented room check at the head: typecheck 0; check:module-size, check:function-size, check:engine-raw-sql-ratchet, check:silent-read-catches, check:page-body-readers, check:engine-sql-ratchet and check:engine-dynamic-import all rc=0. PGLite and Postgres, all 0 fail:

```text
test/access-owner-protected-sections-gst3058.test.ts pgl=0  17 pass  0 fail  | pg=0  34 pass  0 fail 
test/access-room.test.ts pgl=0  23 pass  0 fail  | pg=0  46 pass  0 fail 
test/access-room-cli.serial.test.ts pgl=0  12 pass  0 fail  | pg=0  12 pass  0 fail 
test/thin-client-room.test.ts pgl=0  1 pass  0 fail  | pg=0  1 pass  0 fail 
test/owner-widening-census-gst3058.test.ts pgl=0  1 pass  0 fail  | pg=0  1 pass  0 fail 
test/get-page-slices.test.ts pgl=0  24 pass  0 fail  | pg=0  46 pass  0 fail 
test/hidden-citation-segmented-read.test.ts pgl=0  6 pass  0 fail  | pg=0  12 pass  0 fail 
test/hidden-citation-segmented-inline.test.ts pgl=0  5 pass  0 fail  | pg=0  10 pass  0 fail 
test/hidden-citation-read-surfaces.test.ts pgl=0  15 pass  0 fail  | pg=0  30 pass  0 fail 
test/edit-page-hidden-citations.test.ts pgl=0  24 pass  0 fail  | pg=0  48 pass  0 fail 
test/segmented-read-concurrent-publish.test.ts pgl=0  4 pass  0 fail  | pg=0  4 pass  0 fail 
test/segmented-regions-query-contract.test.ts pgl=0  2 pass  0 fail  | pg=0  2 pass  0 fail 
test/household-remote.test.ts pgl=0  41 pass  0 fail  | pg=0  41 pass  0 fail 
test/mcp-recall-inline-budget.test.ts pgl=0  17 pass  0 fail  | pg=0  17 pass  0 fail 
test/hidden-citation-review-voices.test.ts pgl=0  5 pass  0 fail  | pg=0  9 pass  0 fail 
test/large-pages/append-concurrency.test.ts pgl=0  10 pass  0 fail  | pg=0  20 pass  0 fail 
test/large-pages/append-cost.test.ts pgl=0  3 pass  0 fail  | pg=0  6 pass  0 fail 
test/large-pages/append-mention-links.test.ts pgl=0  7 pass  0 fail  | pg=0  14 pass  0 fail 
test/large-pages/append-precondition-cost.test.ts pgl=0  5 pass  0 fail  | pg=0  10 pass  0 fail 
test/large-pages/body-scan-linear.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail 
test/large-pages/body-scan-memory.test.ts pgl=0  4 pass  0 fail  | pg=0  4 pass  0 fail 
test/large-pages/body-scan.test.ts pgl=0  22 pass  0 fail  | pg=0  22 pass  0 fail 
test/large-pages/chunk-retirement-plan.test.ts pgl=0  1 pass  0 fail  | pg=0  2 pass  0 fail 
test/large-pages/chunk-visibility.test.ts pgl=0  7 pass  0 fail  | pg=0  14 pass  0 fail 
test/large-pages/content-hash-stream.test.ts pgl=0  7 pass  0 fail  | pg=0  7 pass  0 fail 
test/large-pages/contextual-reembed-segmented.test.ts pgl=0  1 pass  0 fail  | pg=0  1 pass  0 fail 
test/large-pages/conversation-facts-incremental-core.test.ts pgl=0  18 pass  0 fail  | pg=0  18 pass  0 fail 
test/large-pages/conversation-facts-incremental-deletion.test.ts pgl=0  5 pass  0 fail  | pg=0  5 pass  0 fail 
test/large-pages/conversation-facts-incremental-grammar-choice.test.ts pgl=0  2 pass  0 fail  | pg=0  2 pass  0 fail 
test/large-pages/conversation-facts-incremental-grammar-flag.test.ts pgl=0  2 pass  0 fail  | pg=0  2 pass  0 fail 
test/large-pages/conversation-facts-incremental-grammar.test.ts pgl=0  6 pass  0 fail  | pg=0  6 pass  0 fail 
test/large-pages/conversation-facts-incremental-held.test.ts pgl=0  4 pass  0 fail  | pg=0  4 pass  0 fail 
test/large-pages/conversation-facts-incremental-page-change.test.ts pgl=0  4 pass  0 fail  | pg=0  4 pass  0 fail 
test/large-pages/conversation-facts-incremental-recovery.test.ts pgl=0  6 pass  0 fail  | pg=0  6 pass  0 fail 
test/large-pages/conversation-facts-property-seeds-01-02.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail 
test/large-pages/conversation-facts-property-seeds-03-04.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail 
test/large-pages/conversation-facts-property-seeds-05-06.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail 
test/large-pages/conversation-facts-property-seeds-07-08.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail 
test/large-pages/conversation-facts-property-seeds-09-10.test.ts pgl=0  3 pass  0 fail  | pg=0  3 pass  0 fail
```

test/large-pages has 186 test files. 24 of them ran above (all green) before the run was stopped at the handoff time. The other 162 did not run against f58387eb99; run them at the head before READY. CI at f58387eb99 was not checked.

## p2 review logging state

Run dir /var/tmp/r5/ship/run3/p2 (old machine). Env `. /var/tmp/r5/gs.sh`, then cd to the PR-branch worktree.
- judged.jsonl written; `judge` printed `JUDGMENT: ok added=0 promoted=0 folded=0`.
- .gstack/tmp/review-findings-p2.json: 35 findings, ledger_id `p2/<id>`.
- `classify --base master --pass 2 --range-base 7d154b2ac8`: findings=35 fix=31 defer=1 note=3 blocking=32.
- Review row logged (commit 98f2f26555, pass 2, cycles 2, range_base 7d154b2ac8) with `--finish adad4509-998d-4c44-b68d-8d13cf2c27cc`. Action `fixed` for the p2 rows in the map above; `noted` for the rest.
- Finding classes: S1 = specialist-batched#1/2#1 + outside-voice#14; S2 = specialist#1/2#2 + outside-voice#9 + adversarial #3, #4; S3 = specialist#1/2#3 + adversarial #5; S4 = specialist#1/2#4 + outside-voice#10; R2 = red-team#1/2#2 + outside-voice#1; R4 = red-team#1/2#4 + outside-voice#4, #8 + adversarial #2; B = outside-voice#11, #12; D = outside-voice#13, #15, #16, #17; targeted#1/2#3 = disclosed follow-up; informational = specialist-batched#2/2#1, red-team#2/2#1.

## Remaining /ship steps

Pitfalls: /memory/knowledge/gstack/when-running-gstack-ship-on-vorflux.md.

1. Record a ruled note for each noted CRITICAL: `gstack-approvals rule --finding <fingerprint> --head <head> --reason <one line> --words "<the lane owner's exact words>" --by lane-owner --owner-ref <CODE-N:msgid>`. The owner-ref must match `[A-Z][A-Z0-9]*-[1-9]...`, for example `EMBER-11319:ship2-1-11035094`; disclose that normalization. An all-digit SHA is flagged as a phone number.
2. Run `gstack-review-plan --base master --pass 2 --last full --fixed-blocking --critical-found --range-base 7d154b2ac8` again (add `--adversarial-ran`; voices ran). Expect `next=stop`. Otherwise start the new one-round /ship run at the head.
3. Verify at the head; check the changelog.d fragment; run the Step 14.5 docs audit.
4. `gstack-pregate --allow-repo-commands --base master --policy-from base`, then finish and push (fast-forward only).
5. `gstack-ship-receipt write`, then `gstack-ship-receipt read --check-prose`.
6. Put the receipt in PR body Agent notes (line 73 in body r12), `gstack-post pr-body`, then `gstack-ship-receipt result --pr 11319`.
7. Watch CI to a clean cheap tier with rust-addon-required green. Do not rerun CI jobs.
8. Report READY with: the final head; the SHIP_RECEIPT at that head; the finding -> SHA map above; the per-file results; the c1-scope-2 body items.

## Push rules

Fast-forward only, never rebase or force-push. Run `git ls-remote origin refs/heads/vorflux/master-privacy-reads` before a push; push with `git push origin HEAD:vorflux/master-privacy-reads`. Fixes are test-first (red, green, revert-red with `git diff f > patch && git checkout f`, green). PR body changes go through the REST API and are read back.

## Rulings

### EMBER-11319-capy-0577-1

```text
RULING EMBER-11319-capy-0577-1 (the lane owner's, not the repo owner's). It covers a new review bot finding at your head 05776a4992. It adds to EMBER-11319-ship2-1 and ship2-2 and replaces nothing in them.

I checked your 8 commits on 98f2f26555 at the source. All 8 are fast-forward commits, with no merge:
- 59ef7dc9d6 fixes R1.
- c054fcb07e fixes R3.
- 1d844806e3 fixes C. 3bf19ab8ba (baseline rows) and 0c917376b8 (prepare size limit) go with it.
- a6ae392978 fixes A#3.
- fde8944312 fixes A#6.
- 05776a4992 fixes A#7 for inline pages only.

REVIEW BOT FINDING 01M9K5MX7KGSBXT41NTTJZNGM5 (medium, privacy, src/core/ops/pages.ts:248). Segmented-page partial reads skip the room citation check, so the room mark can read "readable".
- In auto mode, a segmented page never takes the whole-body branch, because pages.ts:235-236 requires !segmented.
- So every get_page read of a segmented page goes through the partial branch. That branch passes `segmented ? undefined : bodyCitesHiddenFor(...)`.
- bodyPageSlot then has no citesHidden. bodyStrips is undefined for non-markdown views, so the slot falls through to readable:true.
- Path: an owner-bound caller declares room R and reads a segmented page. The page's window quotes a page that R's members cannot read.
- segmentedWindows (get-page-body.ts ~575) checks only the caller's own access, so the window is delivered and the room is marked readable.
- Your 05776a4992 commit message says that segmented pages are not covered. This finding is that gap. It is an incomplete extension, not a regression from master.
- the review bot's fix: for segmented pages, judge the whole body under the room access with segmentedDocHidden (timeline-quote.ts:122), wrapped in withCallerAccess, as bodyCitesHiddenFor does for inline pages. Do not pass undefined.
- the review bot's open question: does the openSegmentedBody read cost fit within ROOM_DEADLINE_MS?

RULING: option A.
1. Fix this test-first. Write a failing test: an owner-bound caller declares a room, reads a segmented page whose window quotes a page hidden from the room, and today gets readable:true. Then fix it, and show that the test goes red when you revert the fix.
   - A segmented page must never be marked readable without this check.
   - If the check does not finish within ROOM_DEADLINE_MS, or fails, mark the room unknown or refused (fail closed). Never mark it readable. A test covers the deadline path.
2. Add one plain line to the PR body that names the extra segmented-body read for room reads as a speed loss.
3. Order: do this after the R1/R3/C/A work you have pushed. If the 11:38 AM PST HANDOFF comes first, list this ruling and the open item in the handoff branch vorflux/11319-handoff.
4. The final head still owes everything from before:
   - the c1-scope-2 PR body items (probe loss, Rust speed loss, write-time follow-up);
   - the ship2-1 notes S1-S4, R2 and R4;
   - the ship2-2 B/D one-line follow-ups and the A-class Agent notes;
   - the last /ship run, with the SHIP_RECEIPT at the exact head (body line 51);
   - a clean cheap tier with rust-addon-required green;
   - the full finding->SHA map, with this finding included.

A plain merge of current master is still needed before the full-ci ask. Merge only a master that the merge owner has called green. origin/master is now eb94da3e1c, and nobody has called it green yet, so do not merge it.

Report only READY, HANDOFF, a DECISION or BLOCKED.
```

### EMBER-11319-ship2-1

```text
Ruling EMBER-11319-ship2-1. This is the lane owner's ruling, not the repo owner's. It answers your /ship round 2 DECISION (msg 11034957): take B.

I checked the merge at source: 98f2f26555 is a plain 2-parent merge of 0393a130c9 and 3278f93095, and its tree equals git merge-tree.

Why B: R1 and R3 are holes in this PR's own new code, and R1 can make a hidden block readable. Under the must-fix rule, they cannot be deferred.

1. Fix R1 (page-edit.ts:420, integrity-count confirmation oracle), test-first.
   - First, a failing test that shows the guessed-copy edit succeeds today.
   - Then the fix, then a revert-red.
   - The integrity check must never confirm a guess. Prefer to refuse any edit that changes the parse of a hidden citation span, with the same refusal code whether or not the guess matches.
2. Fix R3 (page-visibility.ts:378, queued-write rebuild drops the trust floor), test-first.
   - A queued-write access rebuild keeps the connection trust floor for legacy tokens and attested actors.
   - Add a revert-red.
3. S1, S2, S3, S4, R2 and R4 become named notes in the PR body.
   - Each note is one plain line and says whether it is pre-existing or a disclosed follow-up.
   - The S2 note says that master had no filter there.
   - The S3 loss line says that an edit across a hidden block reveals that a block sits there, but never its content.
4. Voice findings in these same classes follow this ruling. A new class gets one DECISION.
5. Then finish the new /ship run. It has one round, and it is the LAST.
   - Get a clean cheap tier.
   - Report READY with the final head, the SHIP_RECEIPT at that exact head (PR body line 51 updated) and the finding->SHA map. The map includes R1, R3, 39ca05d440, 0393a130c9, 98f2f26555 and the third test-isolation defect.
   - The c1-scope-2 body items must be in too: the probe loss, the Rust two-read speed loss, and the write-time follow-up in Agent notes.
6. If the work is not done before the 11:38 AM PST handoff:
   - Push only green commits, fast-forward on 98f2f26555.
   - Write a handoff note on branch vorflux/11319-handoff with the open /ship state, the remaining steps and this ruling.
   - Report it as HANDOFF, so the lane owner can rotate to a fresh session.
7. Do not merge master again unless the merge owner calls a later master green. origin/master is now c8c73aa13f, and that is not a reason to merge.

[Internal note: This message was sent by an unresolved user | user_id: c4b7c015-a748-406a-89a1-292a3dbc69b9]
```

### EMBER-11319-ship2-2

```text
Ruling EMBER-11319-ship2-2. This is the lane owner's ruling, not the repo owner's. It answers your second DECISION (about 9:45 AM PST) on the new classes A-D from the round 2 voices. The 12 voice findings that fall under EMBER-11319-ship2-1 follow that ruling.

A (voice #3 code-fence scanner reset, #6 alias fan-out from hidden text, #7 room check): take your recommendation.
- Reproduce each one with a failing test.
- Fix each one that reproduces, test-first, with a revert-red.
- Name each one that does not reproduce in Agent notes, together with its test.

C (a whole-page put_page after a partial get_page view drops hidden citations): this is data loss that this PR's partial view creates. Under the must-fix rule, it cannot be deferred.
- Reproduce it with a failing test.
- Fix it with whichever of these two is smaller:
  - refuse, with a typed refusal, a whole-page replace whose body would drop hidden blocks the caller cannot read; or
  - preserve those blocks.
- Add a revert-red.
- If the fix needs a product choice beyond those two, send one DECISION.

B (tokens_delivered, empty-window total_chunks) and D (#13 refill cursor, #15 Rust keyword paging refusal, #16 full scan for limit 1, #17 segmented append reads): name each one in the PR body as a follow-up, one plain line each.
- The B lines say that they show size, never content.
- #15 is a typed Rust refusal. Name it as a loss.

Order:
1. Commit R1 now.
2. Then R3.
3. Then C.
4. Then the A repros.
Push only green fast-forward commits on 98f2f26555. Do not loosen any assert, add no skip, only or todo, and do not raise any timeout. Do not merge master again unless the merge owner calls a later master green.

HANDOFF: a HANDOFF at 11:38 AM PST is expected and fine.
- Write branch vorflux/11319-handoff with:
  - the open items;
  - all rulings: ship2-1 (msg 11035094), ship2-2 (this message) and c1-scope-2 (msg 11025801);
  - the per-file sweep results;
  - the repro tests and their state.
- That lets a fresh session finish the last /ship run.
- Report HANDOFF with the pushed head and the branch.

If you finish before the handoff, report READY as in ship2-1: the final head, the SHIP_RECEIPT at that exact head (PR body line 51 updated), a clean cheap tier and the full finding->SHA map, including R1, R3, C and the A items.

[Internal note: This message was sent by an unresolved user | user_id: c4b7c015-a748-406a-89a1-292a3dbc69b9]
```

### EMBER-11319-c1-scope-2

```text
Ruling EMBER-11319-c1-scope-2. This is the lane owner's ruling, not the repo owner's. It replaces EMBER-11319-c1-scope-1. Take A.

Why: the B ruling assumed sources are mostly page slugs. Your evidence shows they are mostly free text (manual, meeting, fixture, life-chronicle:event:<slug>). Under B, remote agents lose their timelines, which is worse than master. A is strictly tighter than master, and its residual is narrow. Do not commit the saved B patch.

A in full:
1. Judge `life-chronicle:event:<slug>` by its event page. This must fix chronicle-ops-scope, retrieval-op-redaction and search-operator-meeting-quote with no assertion change.
2. Take the review bot's soft-delete fix (01M9JTWEY4QS2FRX4ZG4QFYBDP).
   - Read with getPage(slug, { sourceId, includeDeleted: true }), then readPageHiddenFromCaller. A soft-deleted private page then hides under any slug shape.
   - Add a bare-slug test and a slashed-slug test on PGLite, Postgres and Rust. Each test must go red when the fix is reverted.
   - Map 01M9JTWEY4QS2FRX4ZG4QFYBDP to its commit.
3. A missing source with "/" that is not a chronicle label still hides.
4. Pin a local/owner case that keeps free-text labels byte for byte.
5. Name this loss in the PR body: "A remote reader can tell a live or soft-deleted private root-level page from a missing bare-word source label. A remote caller that can write timeline entries can use this to probe whether a private root-level page name exists."
   - Name the follow-up "record at write time whether a source names a page" in Agent notes.
6. Name the Rust speed loss (two shadow reads per timeline entry) in the PR body, as before.
7. Fix the doc comment on citationSourceHidden so it matches the code.

Before /ship:
- Run every test file that touches timeline, chronicle, transcript-quote, get_page, search-operator, retrieval-op-redaction or private-reads on PGLite and Postgres, plus the Rust-arm files.
- That means at least the 17 files you listed, not only the 55-file set.
- Report pass/fail for each file, compared with e24db009d3. Every file must pass with no assertion changed.

Then:
- Make one plain merge of master 3278f93095, with no rebase. Merge a later master head only if the merge owner called it green.
- Run /ship round 2. It is the last round.
- Get a clean cheap tier (0 fail, 0 pending).
- Report READY with:
  - the final head;
  - the SHIP_RECEIPT at that exact head, with PR body line 51 updated;
  - the full finding->SHA map, including 236b6bbf10, a864dec766 and the third test-isolation defect (the last check could not map it);
  - the per-file results above.
- On READY, the lane owner asks the merge owner for full-ci plus the 3-family re-audit. Full-ci runs the unit shards that the cheap tier skips.

STOP and send a DECISION if A plus the chronicle mapping changes any existing assertion.

[Internal note: This message was sent by an unresolved user | user_id: c4b7c015-a748-406a-89a1-292a3dbc69b9]
```
