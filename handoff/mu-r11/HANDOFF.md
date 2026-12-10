# HANDOFF mu-r11 (TAG EMBER-mu-r11) — 2026-12-10 22:45 UTC

Throwaway branch. Never merge it. Its base is 5744e7486f only for convenience.

## TL;DR
Step 1c review fixes (rulings EMBER-mu-1c-neon-fix + EMBER-mu-1c-carbon-fix) are in progress on
`vorflux/mu-slug-exact`. N2 + CARBON-5 are done and pushed (5744e7486f). N1, N3, N4, N5, N6, N7 and
CARBON-1, -3, -4, -6, -7, -8 are not started. Unit B is paused at `vorflux/mu-unitB` = 9461f3a3c7.

## Branches (verified with ls-remote)
| Branch | SHA | Note |
|---|---|---|
| rust-engine/multiuser | 39bb3153b0 | trunk; do not push until both Gemini reviewers pass |
| vorflux/multiuser-trunk7-backup | 5cafa46b5b | never move |
| vorflux/mu-slug-exact | 5744e7486f | f1c7ce9be9 + N2 fix; continue ff-only here |
| vorflux/mu-unitB | 9461f3a3c7 | f1c7ce9be9 + N3-5; plain-merge mu-slug-exact in after READY |
| vorflux/mu-r10-handoff / mu-r8-handoff | 0d5756ec65 / b953cb4813 | older handoffs; never merge |

## Done this round
- N3-5 (Unit B) at 9461f3a3c7: red 4/1, green 5/0, revert-red 4/1 on all arms and Postgres-only.
- N2 + CARBON-5 at 5744e7486f (seed.rs `own_open_time_write`, `log_meta_proves_fresh`):
  - red (stub) 4 FAILED / 368; green 373/0; revert-red 5 FAILED / 368 (seed:: filter).
  - `cargo test -p gbrain-store --lib` 1966/0 (6 ignored); clippy -D warnings rc=0.
  - addon rebuilt, md5 f4301216798a6edcbb6f7facd81af327; slug-normalize 18/0 on sql, embedded,
    served, config, and Postgres-only.
  - Fence: `CommitMeta::fence` is not written to the log record (commit_log.rs ~127), so the
    "fence None" clause of CARBON-5 cannot be read or tested without a storage-format change.
    Name this in READY (possible DECISION).
- cargo fmt --check drift in 5 files (relevance_mentions.rs, generations/chronicle_events.rs,
  link_temporal.rs, writer_status.rs, belief_purge_ledger.rs). None of them changed in
  39bb3153b0..5744e7486f, so it is trunk drift. Left alone.

## Next (in order)
1. N4 + CARBON-4 (Rust): pages.rs `resolve_stored_slug` callers (addTag, removeTag,
   pruneFrontmatterTags, createVersion, deleteChunks) match slug verbatim; upsert_chunks
   (chunks.rs ~1452) and link_queries::publish (~693) take a scope-gated `exact_slug` option from TS
   (normal form otherwise). Remove `resolve_stored_slug`. Check what SQL does in publish.
2. N5 + CARBON-6: gbrain-store unit test (hold_page_keys Notes/Cap then unscoped put_page writes
   notes/cap); TS test tx(withStoredSlug lockPageKeys) + unscoped putPage on all arms; rewrite or
   remove the two dead tests in test/rust-served-stored-slug-claim.serial.test.ts.
3. CARBON-3 + N3: get_tags, get_tags_query, get_versions verbatim on every arm; tags.ts/versions.ts
   always `exactSlug: true`; pages.ts:125 currentRevision uses the exact slug (CARBON-7). Tests:
   parity on capital page, sensitivity filter (entities/evidence/people.ts:295), slug-normalize asserts.
4. N1 + CARBON-1: claim only for a closed allowlist of write members, exact options slot
   (putPage args[2], plain record), inside MemberClaim + write grant; reads never consult the claim;
   unlisted members fail closed. Oracle test on served env + config arms.
5. N6 + N7 + CARBON-8: fake.storedSlug only when claimed; per path honor (with replayHash) or refuse
   (engine_capability_missing); lockPageKeys verifies every key or refuses; remove owner-ipc emission
   if server never reads it.
6. Gates, tallies (rust-tally.ts on final addon), size vs 39bb3153b0, READY with finding->SHA map.
7. Plain-merge mu-slug-exact into mu-unitB; resume Unit B with `n3-6-tests-wip.patch`.

## Files here
- `1c-progress.md` — running notes, both rulings' terms, every result.
- `neon-report.md` — the neon review (sections d, f: byte diffs and revert matrix). Carbon's full
  report is in session eebd7d7c-4f37-468f-b74f-4b87d9635da1.
- `n3-6-tests-wip.patch` — Unit B N3-6 red tests (apply on mu-unitB).
- `arms.sh` — 4-arm runner (`arms.sh <tag> <file> [sql embedded served config]`).

## Environment notes
- Worktree /var/tmp/wt-mu15 (local mu-slug-exact clean at 5744e7486f). Build with
  `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu15 CARGO_PROFILE_DEV_DEBUG=line-tables-only bun run rust:build`.
- Postgres 17 at 127.0.0.1:5432 db gbrain_test; set `GBRAIN_TEST_ALLOW_DATABASE_URL=1`;
  Postgres-only arm: `GBRAIN_TEST_BACKEND=postgres`.
- Size now vs 39bb3153b0: 27 files, +846/-195; non-test +264/-106.
