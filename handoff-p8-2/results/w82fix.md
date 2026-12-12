# w82fix result

Pushed head: ac76ed1dc3 on vorflux/part8-w82m (plain fast-forward from e9846c748c). No force-push and no PR.

## Item 1: vector-embedding-parity
| ID | Red | Green | Revert-red | Logs (/var/tmp/p8/logs/w82fix/) |
|---|---|---|---|---|
| 1b marker-read trust block | test commit 3f32d79ac9 | n/a (test-only restore) | n/a | VEC-TRUST-red2.log |
| VEC-TRUST | e9846c748c: 33 pass / 2 fail; at 3f32d79ac9: 29 / 2 | 1fe2ec6036: 30 / 1 (filters passes; the remaining failure is ALIAS) | 30 / 1 (filters) | VEC-TRUST-red.log, VEC-TRUST-red2.log, VEC-TRUST-green.log, VEC-TRUST-revert-red.log |
| ALIAS | 1fe2ec6036: 30 / 1 (hybridSearch ranking stages) | fad8bc0e4f: 49 / 0 across 5 files | 30 / 1 (hybridSearch) | ALIAS-red.log, ALIAS-red-detail.log, ALIAS-green.log, ALIAS-revert-red.log |

- 3f32d79ac9: restores cb3216's marker-read assertions. On Rust, getContentFlagsByPageIds({minTrust}) (cut 5.3) and getUnverifiedExtractionPageIds({suppressFlagged}) (cut 5.1i) still refuse with engine_capability_missing. It also removes the recorded markerTrust block.
- 1fe2ec6036 (vectors.ts): searchVector serves minTrust and suppressFlagged (VectorSearchOptions in vectors.rs already took them). A non-string minTrust throws TrustFloorError.
- fad8bc0e4f (alias-fanout.ts): resolveCaseSensitiveAliases, readPageTitle and readPageAliasRows go back to master's swallow (cuts 5.1h and 5.1i serve them). The served reads still rethrow capability refusals.
- The brief said Rust "used to answer". That premise was wrong: cut 8.2 changed the test itself (donors c61a4f0072 and 19603c0b62). It was never a regression in the Rust engine.

## Item 2: tests removed or held back (all fail identically on the cut 8.2 worker head 26f599ddb1, so the merge did not cause them; logs in w82head/)
| Test | Change | Blocking member and owner |
|---|---|---|
| test/rust-embedding-effect.test.ts | removed (bb2e6302b3) | hasRearmableTargets needs raw_sql (cut 5.1h) |
| test/rust-init-embedding-config.test.ts | removed (bb2e6302b3) | initSchema seeding embedding_model/dimensions (member 5.1i; store-members/init-schema.ts cut 5.2) |
| test/rust-embedding-install-column.test.ts | 3 cases dropped (halfvec refusal, fresh-brain width 1536, mixed-length batch); 7 kept (81e6381689) | same initSchema seeding (5.1i / 5.2) |
| test/rust-init-embedding-width.serial.test.ts | Rust arm of cases 2 and 3 filtered out; case 4 deleted; case 1 kept on all arms (81e6381689) | case 2: replaceDerivedAliases (import slice), then upsertChunks embeddingColumn (5.1i); case 3: keyless Rust init width (5.1i init.ts and initSchema); case 4: 5.1i init.ts first-run notices |
| test/rust-vector-search-cli.serial.test.ts | removed (89c421adc2) | replaceDerivedAliases (import slice), then upsertChunks embeddingColumn (5.1i). Probe with all six slice members stubbed still refuses on embeddingColumn (probe-import.log). |

Waits on the import slice only: none. No failing case is blocked by the six slice members alone. rust-vector-search-cli (the owner's example) still needs 5.1i's upsertChunks embeddingColumn after the slice, so it was removed rather than left red. Restore it from e9846c748c once 5.1i lands.
test/engine-parity/embedding-install.test.ts: its header pointed at the removed effect test, so that pointer was dropped.

## Item 3: engine-surface-coverage
Before (cb3216) and after (w82m) are identical: 21 pass / 1 fail. The unclassified list is ["listCatalogRelations","readCatalogSchemaVersion"] in both, so cut 8.2 added no unclassified member.

## Gates
- Typecheck: 0 errors.
- Sweep of 41 files (the 44-file list minus the 3 removed files), Rust addon-w82m, gbrain_test_w4: 655 pass / 1 fail. The one failure is engine-surface-coverage, which was already failing (item 3). Logs: logs/w82fix/sweep/.
- postmerge (w82fix-pm): every row is 0. adapter-digests regenerated, giving ac76ed1dc3 "Regenerate generated files".
- check-master-preserved: PASS (0/11).

## Left out
- vectors.ts serving of where/afterDate/beforeDate, and search-filters.ts. Both are in files-8.2 but were not ported; Rust still refuses those filters.

## Not run
- The full test suite (only the 41-file sweep plus the targeted files ran). No Rust changed, so cargo, fmt, clippy and an addon rebuild were not run.
