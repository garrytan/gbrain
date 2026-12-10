# Part 7a handoff 3 (throwaway branch, never merge)

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`.

## State

- Branch head: `d728b0446bdeee4071bd888a85bb3947bce48efa` (tree `b0351a6f34f25f698fe247ac95755dde71f28391`). No code change since handoff 2.
- Base: origin/master `db519b4c18767f7a13cef8d53a1fcde55992f021` (unmoved at 17:15Z). No merge was made.
- Backup: handoff 2 is `0e8390d764`. This branch is a child of it.
- CI on d728b0446b: all green (run ids in handoff/part7a/HANDOFF.md and the PR Agent notes data below).

## Done MUST -> SHA (unchanged)

- carbon r1 MUSTs 1-3, neon r1 MUSTs 1-7 -> afd497ef49 (pre-merge fixes 1d4d07bc15)
- CI coverage failure and embedding batch parity -> 557a5f4f74
- store boundary doc totals -> d728b0446b

## /ship run `part7a-ship-d728b0` (open)

- Run dir: `run/` here (copy of `/code/.generated_artifacts/part7a-ship-d728b0/`, minus the codex events stream and the two diff copies, which `git diff db519b4c18..d728b0446b` rebuilds). `.log` files are renamed `.log.txt`.
- `.git/gstack-ship-run`: `gstack-state/gstack-ship-run.json` (state open, owner is the old machine; a new machine needs the run takeover path).
- Budget run id: `ship-20261210T165110-8c97f2` (still open; close with `gstack-ship-budget close --run`).
- Review log: `gstack-state/vorflux-part7a-wip-reviews.jsonl` goes to `~/.gstack/projects/garrytan-gbrain/`. It holds the pass-1 start and the pass-1 row (finished with token d2d268fe-9529-4fd7-8818-16a965b82a42).
- REVIEW_SINCE `2026-12-10T16:56:13Z`. REVIEW_EXCLUDE digest `26491d19f48f927b883161f03ec472e060b02d0d9f218b368ad5368e60390947`. Targeted record: `gstack-state/targeted.json` goes to `.gstack/tmp/targeted.json`.
- Preflight Steps 1-3 passed. The `--tests-only` preflight was stopped at 17:08Z (it walked the whole bun suite; disk was at 99%). The test lane is owed at `finish --lane "part7a=bash scripts/part7a-lane.sh" --lane "full=bun run test"`. The policy used was head (unreviewed); disclose it.
- Pass 1: 5 readers (specialist-batched, red-team, adversarial-native, outside-voice on codex, targeted), VERIFY clean, 21 findings, 5 folded. The outside voice is recorded as unavailable because collect ran without `--outside-model gpt-6.2-astra --outside-provider openai`; disclose it or re-collect.

## Open items: 14 blocking findings (pass 1, all in this PR's diff)

Ledger ids are `p1/<id>`. Use them in `Review-Finding:` trailers. Full text: `run/p1/*.reply.md` and `run/p1/outside-voice.out`.

1. targeted#1 (dupes adversarial-native#1, outside-voice#3): `private-provenance.ts:188` storeMemberReadPolicy ignores q.owner. SQL uses ownerReadPolicyFragment (owner-only sources exempt, lineage origins). Keep `test/engine-parity/first-day-fact-bindings.test.ts:206-226` green: model the owner policy, do not refuse owner calls.
2. specialist-batched#1 (dupe outside-voice#9): `chronicle-ledger.ts:92` chronicleStore methods call the native executor outside admission. Root reentry inside a transaction deadlocks; clone writes skip runServedCall.
3. specialist-batched#2 (dupe outside-voice#10): `owner-ipc/routes.ts:37` add `chronicleStore` to REFUSE (function-valued result); test the second-process `engine_capability_missing` error.
4. adversarial-native#2: `held-fact-move.ts:254` give heldTargetPageLive and heldEntityPageDeleted the same bounded `engineSql` view as heldMoveDue.
5. outside-voice#1: `chronicle-reads.ts:18` `sourceIds: []` must return empty, not scan every source.
6. outside-voice#2 (dupe red-team#1): `chronicle_reads.rs:72` add the quarantine, needs_rederive and archived-source exclusions.
7. outside-voice#4: `engine-sql/version-prune.ts:22` delete and gap markers are separate autocommits on the root engine.
8. outside-voice#5: `confirming-reads.ts:721` prune lost-response advice ignores the 100-version per-call cap.
9. outside-voice#6: `store-members/part7-facts.ts:16` `Number(id)` accepts `"1e2"`; validate integer strings first.
10. outside-voice#7: `engine-sql/track2-repair-facade.ts:11` root writes skip the read-only-session autocommit retry.
11. outside-voice#8: `embed_backfill.rs:143` member-page facts must match the exact subject, not `*`.
12. outside-voice#11: `shadow/write-map.ts:253` map heldMoveDue, heldTargetPageLive, heldEntityPageDeleted as reads.
13. outside-voice#12: `member-access.ts:530` lockSourceShared is in READ_MEMBERS and WRITE_MEMBERS (line 538 makes write win; the reader's "read wins" is wrong, the double entry is real).
14. outside-voice#13: `chronicle-reads.ts:22` native batch scans all pages per batch.

Noted, not blocking: outside-voice#14 (`part7_repair33.rs:87` impact-log scan per job), #15 (`embed_backfill.rs:272` scan after a full batch).

Not yet triaged against master: some findings can be false positives or master behavior carried over. Check each with a red-first test before fixing. 14 test-first fixes is a large change; a DECISION to Ember on scope (fix all here, or split some to part 7b) is reasonable.

## Rebuild steps (new machine)

1. Clone, `git checkout vorflux/part7a-wip` at d728b0446b. Fetch this branch for the evidence.
2. bun 1.4.5 to ~/.bun/bin; `bun install`.
3. Rust addon: `CARGO_PROFILE_DEV_DEBUG=line-tables-only` for every cargo build (debug profile reached 80 GB). Build the addon into `rust/target/addon/` as in handoff 2.
4. Postgres: `docker run -d --name gbrain-test-pg -p 5434:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test pgvector/pgvector:pg16`. URL `postgresql://postgres:postgres@localhost:5434/gbrain_test`.
5. gstack at `/code/garrytan/gstack` aa6e98214 (1.110.2.0; 3 commits past beea6d41, browse/design only). Fix the paths in `scripts/gs.sh` and `scripts/gstack-ship-launch-file`, then `source scripts/gs.sh`.
6. Copy `run/` to `/code/.generated_artifacts/part7a-ship-d728b0/`, the review log and run file to the places named above.
7. PR body: `scripts/pr11384-body.md.txt`. Add `<!-- gstack:agent-notes -->` to the Agent notes block before `gstack-ship-receipt write --body`. The size line must say +4,416/-906 (plus fix lines), inherited 0.
