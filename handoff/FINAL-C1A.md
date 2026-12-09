# C1a combined neon/carbon delta verification

TL;DR: READY at 5f2adaadc5d56e6bf96fe80e34ac20629dc1804b. The reopened-brain catalog and addon-free stress fixes pass the required gates. We learned that a five-file subset missed setup-identity. Use the full-directory result before READY.

## Scope and integration

- Product branch: vorflux/part5b-c1a. Current local head: 5f2adaadc5. Both delta reviews completed. Exactly one product push contains both halves: 0b97a8795a → 5f2adaadc5.
- Merged master 1d364dbf61f2e97264fcf9e8b31e473fa84b3888 exactly once with plain --no-ff at e361111167. The only conflict was the generated OpenClaw bundle; regenerated it from merged source.
- No PR, CI dispatch, GitHub comments, bot contact, rebase, amend, stash, force push, or configured/production GBrain call.
- Prior N1–N8 and C-a/C-c–C-g remain accepted by both delta reviews. Their original evidence remains in Test Report history and Git history, not duplicated as superseded READY drafts here.

## Neon delta changes

The embedding catalog is empty only when info.created === true and initSchema has not run on that handle. Existing/reopened brains return the full list. A fresh never-initialized brain still returns []. The reopened test creates and initializes the brain, writes a vector, disconnects/reconnects without initSchema, then asserts the full list and doctor disagreement warning.

The parity harness's shared Rust arm now initializes its newly created reset store, like both SQL arms. Fresh-database tests still use unconnectedEngine. This does not disguise reopen behavior: reverting only the production catalog still fails the new reopened case.

Updated spelling comments to the five native parameters, including optional indexed keys. Removed the double storeCall mapping around coverageScope for projectionRebuildProgress and readProjectionReadiness. The redundant coverage negative-control SHOULD is note-only and remains unchanged by ruling.

## Carbon delta changes

Both legacy refusal test files execute one real capability-boundary assertion without the addon; neither becomes an all-skip file. Actual addon mode still exercises the stored Rust engine. Both GBRAIN_TEST_REQUIRE_RUST_ADDON=1 and GBRAIN_TEST_RUST_ADDON_REQUIRED=1 require a present addon even when GBRAIN_TEST_RUST_ARM is unset. Missing required addon fails.

The rust-engine legacy-refusals lane now uses run-with-receipt.sh rust-store legacy-refusals with the receipt directory. require-executed-tests verifies both tests ran. Both files have explicit all:1 lanes in rust-addon-required.yml.

## Red / green / revert evidence

| Fix | Before | Fixed | Isolated revert | Restored |
|---|---|---|---|---|
| Neon setup identity | Original 9-case Rust-arm file: 6 pass / 3 fail | Setup 10 + fresh catalog unit: 11 pass / 0 fail | Catalog-only revert: 9 pass / 1 fail; reopened case fails | 11 pass / 0 fail |
| Reopened brain | Persistent PGLite reference passes; Rust fails: 0 pass / 1 fail | Full store list and doctor warn | Same catalog-only revert above | Same restored group above |
| Carbon stress | Both files fail zero-executed guard | 2 files × 2 iterations; 4 executed, 0 skipped | Restore only old two test files: both fail zero-executed | All 4 iterations pass |
| Required addon missing | Old guard ignores required-only mode | Each required flag with ARM unset: 0 pass / 2 fail / 2 errors, as required | Old guard covered by stress revert; new required-only controls explicitly fail | Real addon receipt lane: 2 pass / 0 fail |

The initial full directory run passed 256 files and failed setup-identity because its fresh fixture inherited the PGLite snapshot. Disabled GBRAIN_PGLITE_SNAPSHOT only during that never-initialized connection, then the failed file passed 10/0 with the same full-run snapshot environment. The other 256 files remain verified without wasteful reruns. An initial attempt using GBRAIN_NO_SNAPSHOT did not disable the actual connect input and failed; corrected it to the actual snapshot variable. Fresh tests explicitly assert [] before setup and the full list afterward.

Initial reopened fixture used in-memory PGLite and failed its own reference on reconnect. Corrected the fixture to persistent storage before accepting the fail-first proof; no product change hid that error.

## Completed gates

| Gate | Result |
|---|---|
| Full cargo test -p gbrain-store, debug info 0 | 3393 passed, 0 failed, 24 ignored, 268 target result rows |
| cargo fmt --check | PASS |
| Owner IPC | 10 passed / 0 failed |
| Store boundaries | 281 passed / 0 failed |
| Stress without addon | 2 files, 4 passing iterations, one executed test per iteration, no skips |
| Real addon receipt lane | 2 passed / 0 failed; require-executed-tests passed |
| Final typecheck / verify | PASS; verify 111 passed / 0 failed / 1 self-skip, 65 seconds; last fixture-only typecheck also passed |
| Full Rust-arm engine-parity directory | All 257 files exercised; final aggregate 1109 passed / 0 failed / 1 skipped; Rust 864 equal / 185 typed refusals / 0 expected divergences |
| No-undo after the single push | PASS 0/35 vs fetched origin/master 1d364dbf61; remote product head verified |

## Disk and cleanup

Before build /code 21%, root 22%. Unused test-tmp/tmp/unit-tmp output removed before the build. Previous obsolete 87 GB cache was already removed. Needed debug target (6.6 GB) and final addon retained; no cargo clean. Final /code 21%, root 22% (unchanged). PostgreSQL remains stopped.

## Storage, gaps, and owner follow-ups

Storage: new receipt key family, prefix 0x34 (ASCII 4); existing layouts unchanged. Native source deletion cleanup is atomic; page-purge receipt cleanup is deferred. TS purge lifecycle stays untouched.

Original five gap rows stay byte-for-byte unchanged. The company receipt row now also names hasCompanyBrainReceipt. All rows keep three tab-separated fields.

fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

census reader: augmentation support can be removed when the receipt members fold back into the doctor map

readStoredPageHead and readSyncDispatchRow remain multiple reads, not atomic snapshot APIs. Historical full doctor JSON was not byte-identical; no new normalizer or byte-identity claim.

## Exact gaps

```text
# Named C1a gaps. Columns: member, owner, reason.
probeLiveConsumerRows	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an invented empty registry.
renewConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded renewal.
deleteConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded deletion.
countEmbeddingHeldPages	embedding-held pages: later 5b slice, not C1a	Rust has no page_embedding_budget storage; refuse rather than report an invented empty held-page count.
listEffectRecoveries	effect recovery worktree: later 5b slice, not C1a	Rust has no recovery-worktree records; refuse rather than report an invented empty recovery scan.
people-promotion receipts	part 7 purge cut or parts 8/9 purge-path members	deletePages and purgeDeletedPages receipt cleanup not wired; lands with the part that owns the purge lifecycle.
readSyncDispatchRow.company_receipt, hasCompanyBrainReceipt	source-ingestion receipt owner	source_ingestion_receipts is not stored; false is retained for served sync/company-profile callers.
hasStoredVectors(query_cache)	query-cache storage owner	query_cache is not stored; false is retained for served embedding init and doctor callers.
```

## Stop rule

This fold is C1a. C1b remains a separate session. Both fixes, all required gates, one product push, and post-push no-undo are complete. Stop after this corrected READY.

## Current source accounting

Source proxy: src/rust/scripts; exclude /tests/, /test/, /fixtures/, test_support, generated, schema-embedded. Inline Rust tests remain conservatively included. Own +3365/-1268 in 181 files; inherited +15865/-887 in 328 files. Baseline merges exact current master 1d364dbf61 with integrated part-5 2757db49f99e7bc319d099c4373258f296ef3db4. The only baseline merge-tree conflict is the generated plugin binary, outside this source proxy. New delta source only +15/-8 in 4 files.
