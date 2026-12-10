# HANDOFF: multi-user Rust lane, round 13 (TAG EMBER-mu-r13)

Never merge this branch. Living file: updated after each step.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `rust-engine/multiuser` | 39bb3153b0 | Do not push. |
| `vorflux/multiuser-trunk7-backup` | 5cafa46b5b | Never move. |
| `vorflux/mu-slug-exact` | see log below | ff only. |
| `vorflux/mu-unitB` | 9461f3a3c7 | Unit B paused. |

## Env
Worktree /var/tmp/wt-mu17, CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu17, CARGO_PROFILE_DEV_DEBUG=line-tables-only.
`arms.sh <tag> <file> [pglite pg embedded served config]` (5 arms; pg = GBRAIN_TEST_BACKEND=postgres). Logs /var/tmp/mu17/.
Postgres: `sudo -n pg_ctlcluster 17 main start; sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`.

## Step log
1. sealChunks (ruling 1): KEPT with a test. 775b153c73 adds parity case "sealChunks by a capital spelling ...".
   Red (sealChunks exact read reverted): embedded/served/config 20/1 each, PageRevisionConflictError (twin's revision).
   Green: pglite 21/0, pg 21/0, embedded/served/config 21/0. Addon md5 (41efed9b23 code, this machine) a875b62451589fa8354dd7250d652381.
2. N5 + CARBON-6: DONE, 95cfb6e5e2 (tests only; the fix itself landed in 41efed9b23, which removed the held-key fallback).
   Green: cargo stored_slug_writes 9/0; slug-normalize pglite/pg/embedded/served/config 22/0; served claim test 6/0.
   Red (8d96642879 fallback restored in Store::put_page, addon md5 a5eaea490a33dd228e85595131b81a83): cargo 8/1
   (a_held_capital_page_key_is_not_a_stored_slug_scope_for_a_put); parity embedded 21/1 (lock case).
   NOT red: parity served/config and claim 'locked existing/new key'. Reason: the owner drops the lockPageKeys frame's
   stored_slug claim (args[0] is an array, so storedSlugClaimHolds is false), the lock holds the lowercase key, and the
   fallback never fires. Re-run this revert-red after N1 adds lockPageKeys to the claim allowlist.
3. CARBON-3 + N3 + CARBON-7: DONE.
   - N3/CARBON-3 049d02fe4c: get_tags, get_tags_query, get_versions match the slug verbatim; exactSlug removed from
     TagsQuery/VersionsOptions and the TS gating. Tests: cargo tag_and_version_reads_match_the_slug_as_sent_with_no_scope
     (+ tags() helper now unscoped), parity "getTags and getVersions by a capital spelling ..." and "the Exa company clue
     reads the sensitivity tags ...". Green 24/0 x5 (addon-n3 md5 8243592668ce687762b295fb1e7e2401). Red: old store code
     cargo 8/2; parity with addon-41ef 22/2 on embedded/served/config (the Exa case sends the family-tagged company).
   - N3/CARBON-7 a8f8cc3b9a: putPage catch reads currentRevision at exactSlug ? slug : normalizeSlug(slug), exactSlug read.
     Parity "a rejected revision check ..." green 25/0 x5; red (old pages.ts) 24/1 on the 3 Rust arms.
4. N1 + CARBON-1: in progress (second compaction at this point; no edits yet, head a8f8cc3b9a).
   Design (served/session-calls.ts storedSlugClaimHolds ~l.422, called ~l.246):
   - Closed allowlist of write members whose SQL runs validateSlug: putPage (slug args[0], opts args[2] only, plain
     record, never args[1]), upsertChunks/sealChunks (args[0], args[2]), createSegmentedPageShell (args[0], args[2]),
     lockPageKeys (args[0] key array: each key with slug === storedSlug checked in its key.sourceId). Others fail closed.
   - Probe runs under withMemberClaim(frame claim) + caller access; target source must be in the claim grant
     (grantedSources(), remote-arg-scope.ts) before any read, so an ungranted source is no existence oracle.
   - Tests in test/rust-served-stored-slug-claim.serial.test.ts: hostile args[1].sourceId, oracle-gone (claim grants
     only 'team'), lockPageKeys claim. Then re-run the N5 served revert-red with addon-fallback.
5. N6 + N7 + CARBON-8: not started (fake.storedSlug only when claimed; non-txn stored_slug honor-or-refuse;
   owner-ipc client emits stored_slug that owner-ipc server never reads).
6. Gates, tallies, READY: not started. 7. Unit B merge/resume: not started.

## Resume
1. cd /var/tmp/wt-mu17 (detached at the mu-slug-exact head); rebuild addon with `bun run rust:build` if Rust changed.
2. Continue step 4 from the design above; commit one finding per commit; `git push origin HEAD:vorflux/mu-slug-exact` (ff).
