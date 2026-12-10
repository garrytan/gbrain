# Part 7a handoff 4 (throwaway branch, never merge)

Branch: vorflux/part7a-wip, head 355188a2ec (pushed fast-forward from 0612247242).
Backup SHA: 355188a2ec (this branch also holds handoff 3 state under handoff/part7a-3/).
origin/master: c55646b7c3 (#11399), 1 commit past db519b4c18. Not merged. `git merge-tree` shows no conflict.

## Ship-1 findings: all 14 fixed, test-first (none recorded as not-a-regression)

Logs are in logs/: red-NN (old code), green-NN (fix), revert-NN (fix reverted from a /var/tmp copy, red again).

| Item | Ledger id | Commit | Red | Green | Revert red |
|---|---|---|---|---|---|
| 1 | targeted#1 | a4678d6390 | red-01 | green-01 | revert-01 (11 pass, 1 fail) |
| 13 | outside-voice#12 | 6f3e7b3e02 | red-12-13 | green-12-13 | revert-13 |
| 12 | outside-voice#11 | b0ea487b4b | red-12-13 | green-12-13 | revert-12 |
| 9 | outside-voice#6 | fe8eef78f1 | red-09 | green-09 | revert-09 |
| 2 | specialist-batched#1 | 26d918c4d9 | red-02 | green-02 | revert-02 |
| 3 | specialist-batched#2 | 0612247242 | red-03 | green-03 | red-03 (factory list) |
| 4 | adversarial-native#2 | d891545a0e | red-04 | green-04 | revert-04 (0 pass, 1 fail, 11360ms) |
| 5 | outside-voice#1 | 91fe5a32a7 | red-05-06 | green-05 | revert-05 |
| 7 | outside-voice#4 | 37bef6875e | red-07 | green-07, green-07b | revert-07 |
| 8 | outside-voice#5 | 1e0efa665b | red-08 | green-08 | revert-08 |
| 6 | outside-voice#2 | 3aac529894 (+ docs 8ca82e15eb) | red-05-06 | green-05-06 | revert-06-rs |
| 14 | outside-voice#13 | 29d30d42eb | red-14 | green-14-rs | revert-14-rs |
| 11 | outside-voice#8 | 5f26d59ab2 | red-11-rs | green-11-rs | revert-11-rs |
| 10 | outside-voice#7 | 355188a2ec | red-10 | green-10 | revert-10 |

Noted only (Medium, not blocking): outside-voice#14 (part7_repair33.rs:87, job deletion scans the impact log), outside-voice#15 (embed_backfill.rs:272).

## Gates checked at 355188a2ec
- The 11 part 6b access_control members: 0 lines in the src diff vs master.
- sweepStaleRelationships: 0 diff lines vs master.
- No .pr-body file in the tree.
- `bun run typecheck`: 0 errors after item 2 (not re-run after items 4-14).
- src diff vs master: 99 files, +2509/-541, inherited 0.

## Open items
1. Full bun suite (redirect to a file, never pipe to tail), typecheck, `bun run check:regen-all`.
2. Generators: adapter digests, coverage.tsv, goldens, exports goldens, module-size and function-size ratchets, `bun run build:llms` (rust/docs/store/chronicle-reads.md changed).
3. `cargo test -p gbrain-store`, clippy, fmt.
4. Restore /ship state from handoff/part7a-3 (steps below). Run review pass 2 with `--outside-model gpt-6.2-astra --outside-provider openai`, then `finish --lane "part7a=bash scripts/part7a-lane.sh" --lane "full=bun run test"` (disclose the head (unreviewed) policy), then a SHIP_RECEIPT on the final head.
5. CI green on the exact final head.
6. PATCH only the Agent notes of PR 11384 (body file outside the tree), read it back, then READY.

## CI at handoff
Runs on 355188a2ec were in progress: Heavy Tests 48609239102, README quick start 48609239207, Rust addon required 48609239049, Full CI dispatch 48609238988, macOS 26 validation 48609239117, harness-check 48609239213. No failure was seen yet. Check with `gh run list --branch vorflux/part7a-wip`.

## Rebuild steps
1. `git fetch origin vorflux/part7a-wip vorflux/part7a-handoff-4 && git checkout vorflux/part7a-wip` (head 355188a2ec).
2. Postgres: `docker run -d --name gbrain-test-pg -p 5434:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test pgvector/pgvector:pg16`.
3. Rust addon: `CARGO_PROFILE_DEV_DEBUG=line-tables-only bun run rust:build` in the background.
4. Test env: `. handoff/part7a-4/scripts/env.sh` from the repo root (GBRAIN_RUST_ENGINE_ADDON, GBRAIN_TEST_RUST_ARM=1, DATABASE_URL on port 5434, GBRAIN_TEST_ALLOW_DATABASE_URL=1).
5. gstack: fetch /code/garrytan/gstack to aa6e98214 or later and install with vorflux/install.sh. Do not upgrade mid-/ship.
6. /ship state: copy handoff/part7a-3/run/ to /code/.generated_artifacts/part7a-ship-d728b0/; gstack-ship-run.json to .git/gstack-ship-run; targeted.json to .gstack/tmp/targeted.json; vorflux-part7a-wip-reviews.jsonl to ~/.gstack/projects/garrytan-gbrain/; fix paths in scripts/gs.sh and gstack-ship-launch-file (takeover path).
7. Open run: budget ship-20261210T165110-8c97f2, REVIEW_SINCE 2026-12-10T16:56:13Z, REVIEW_EXCLUDE digest 26491d19f48f927b883161f03ec472e060b02d0d9f218b368ad5368e60390947, pass-1 token d2d268fe-9529-4fd7-8818-16a965b82a42.
