# PR 11321 handoff (session rotation, 2026-12-09 12:15 PM PST)

Clean pushed head (main branch): 8ea00676ee — contains all 5 Capy findings fixed
(44ea3fd389, revert checks green), the ad47a64a50 revert merge carrying master's
revert of #11305 (#11337), and the OpenClaw bundle regenerated with its generator
under bun 1.4.4 (stale on master bb0f99b1c7).

OPEN (fresh review at f1a1785a8e, ledger /var/tmp/ship-11321-final2/p1b on the
prior machine; findings verified REAL by the review, fixes drafted but unproven):
1. persistence.ts:226 CRITICAL — receipt diff blanks a '+' line on text match
   (guess-confirmation oracle); fix drafted in fix-round.patch.
2. persistence.ts:190 CRITICAL — redactHiddenCitationDiff fails open (empty
   hidden set) when the page snapshot is missing/soft-deleted (narrower than
   reported: the public get_write_request path already withholds).
3. tail-digest.ts:40 CRITICAL (red-team) — get_page body:'none' serves
   tail_sha256 for a tail citing a page the caller cannot read (inline and
   segmented); the append channel is guarded, the read channel is not.
4. page-edit.ts:1578 HIGH (adversarial) — the segmented citation scan drops a
   cut line's source when the 4096-char carry head lands exactly after the pipe.

Apply .handoff/fix-round.patch onto 8ea00676ee (likely fuzz on the changelog),
prove each of the 4 red-first (logs /var/tmp/fix11321-*.log on the prior
machine; 4 of 5 drafted tests were proven red then green), then finish the
review log row, gstack-ship-release finish, and write the SHIP_RECEIPT
(review-log token 03adfc44, review-since 2026-12-09T19:41:26Z; commit trailers
Review-Finding: ... reader=specialist-batched/red-team/adversarial-native with
ledger_ids p1/specialist-batched#1, p1/specialist-batched#2, p1/red-team#1,
p1/adversarial-native#1).

Already verified at 8ea00676ee: no-undo PASS 0/13, typecheck 0 errors,
check:openclaw-plugin OK, regen:all fresh, targeted tests green (71 pass, the
3 remaining failures were the unproven drafted tests, now unapplied), privacy
suites 43 PGLite / 85 with Postgres arms at the prior head, wire replay 108
cases byte-identical at 3bf68e92 and earlier heads. The salience-enrich-parity
failure is master's own (PR 11330 fixes it); do not touch it. CI: Test run
48388511762 dispatched on f1a1785a8e (before the merge; dispatch again on the
final head). #11305 revert proof: `git diff ad47a64a50 HEAD -- $(git diff
--name-only bb0f99b1c7^ bb0f99b1c7)` shows only this PR's docs edit; the three
named files match master.
