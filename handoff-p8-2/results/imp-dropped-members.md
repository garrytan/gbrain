# Part 8 import slice: the 99 members the backup served and part 8 does not

Source: STORE_MEMBERS of the backup (914f9cfd1b) minus STORE_MEMBERS of part 8 head, restricted to members whose cut is 5.1a to 8.3 (`member-cut.tsv`). Every one is a BrainEngine member with PGLite and Postgres SQL on part 8; on the Rust arm each refuses with its capability class today.

## Counts

| bucket | members | meaning |
|---|---|---|
| (a1) carry, parity case exists | 44 | an engine-parity case already names it (its Rust-arm answer is a tolerated typed refusal today) and the Rust store/napi code is on part 8: the carry is a TypeScript adapter only |
| (a2) carry, new parity case needed | 35 | Rust store/napi code is on part 8, but no engine-parity case runs it: carry needs a new 3-arm case plus the adapter |
| (b) served another way | 1 | `initSchema`: the Rust store creates the schema when it opens |
| (c) planned after part 9 | 19 | no Rust store/napi code on part 8 (needs new Rust), and no part 8 or part 9 caller reaches it |

Reachability finding: with the six import adapters and these three call-site fixes, markdown import, modified re-import and folder-source import on the stand-in observe run reach none of the 99. The only refused members the import path reaches are `executeRaw` at three call sites (`wantedReadAt`, `loadLinkPageMetadata`, the stored-timeline read in `retractRemovedTimelineEntries`). So the import READY proof does not depend on carrying any (a) member.

Adapter size in the backup (`store-members/*.ts`, lines): all 99 = 605; (a1) = 265; (a2) = 232; (c) = 95 (plus new Rust store and napi code for each of those, not yet sized).

## (a1) carry with the parity case that exists

| member | cut | capability class | engine-parity case | adapter lines (backup) |
|---|---|---|---|---|
| listCoveredSources | 5.1a | persistence_journal | extract-takes.test.ts | 3 |
| readSegmentedPageHead | 5.1a | pages | cli-reads-export.test.ts | 3 |
| normalizeFenceLines | 5.1d | raw_sql | cli-reads-export.test.ts | 3 |
| deleteTimelineRows | 5.1f | timeline | timeline-reads.test.ts | 12 |
| listForcedCutSeqs | 5.1f | raw_sql | cli-reads-export.test.ts | 3 |
| listStoredTimelineRowsOrdered | 5.1f | timeline | part7-repair33.test.ts, timeline-reads.test.ts | 6 |
| readSegmentedVersionBodyBytes | 5.1f | raw_sql | cli-reads-export.test.ts | 4 |
| readSourceState (carried on part8-flagreg 7751dc1005, test 4dbeb2daad; not carried here) | 5.1h | pages | checkpoint-validation-direct.test.ts, claim-lifecycle-direct.test.ts | 3 |
| countOnboardSignal | 5.1i | health | search-reads.test.ts | 8 |
| countSegmentedTimelinePages | 5.1i | raw_sql | timeline-reads.test.ts | 8 |
| countTimelineCommentMarkupRows | 5.1i | raw_sql | timeline-reads.test.ts | 3 |
| listTimelineOrphanPages | 5.1i | raw_sql | timeline-reads.test.ts | 9 |
| readMaxTimelineEntryId | 5.1i | raw_sql | timeline-reads.test.ts | 3 |
| readPageAliasRows | 5.1i | raw_sql | alias-fanout-reads.test.ts, purge-slug-stores.test.ts | 6 |
| readPageTitle | 5.1i | raw_sql | alias-fanout-reads.test.ts | 3 |
| removeTimelineRows | 5.1i | timeline | timeline.test.ts | 3 |
| replaceWantedLinkRows | 5.1i | links | snapshot-record-privacy.test.ts, wanted-links.test.ts | 8 |
| resolveCaseSensitiveAliases | 5.1i | raw_sql | alias-fanout-reads.test.ts | 6 |
| sampleEffectiveDateSources | 5.1i | raw_sql | timeline-reads.test.ts | 6 |
| sampleEffectiveDates | 5.1i | raw_sql | timeline-reads.test.ts | 5 |
| storedTimelineRowsByPageIds | 5.1i | raw_sql | timeline-reads.test.ts | 8 |
| updateTimelineDetails | 5.1i | timeline | timeline.test.ts | 4 |
| listAccessPolicySourceIds | 5.3 | raw_sql | cli-reads-export.test.ts | 3 |
| listExportPageKeys | 5.3 | raw_sql | cli-reads-export.test.ts | 3 |
| readBodyManifestMeta | 5.3 | raw_sql | cli-reads-export.test.ts | 3 |
| readBodyManifestRows | 5.3 | raw_sql | cli-reads-export.test.ts | 6 |
| readExportPageRows | 5.3 | raw_sql | cli-reads-export.test.ts | 5 |
| readPageBodySizes | 5.3 | raw_sql | large-page.test.ts | 7 |
| readStoredBodyBytes | 5.3 | raw_sql | large-page.test.ts | 5 |
| sweepSegments | 5.3 | page_body | segmented-body.test.ts | 6 |
| clearCodeTraversalCache | 5.4 | code_edges | traversal-cache.test.ts | 7 |
| getCodeTraversalCache | 5.4 | code_edges | traversal-cache.test.ts | 8 |
| putCodeTraversalCache | 5.4 | code_edges | traversal-cache.test.ts | 25 |
| readPageIndexingState | 5.6 | pages | take-proposals.test.ts | 2 |
| applyIdentityDecisions | 6.1 | pages | pages.test.ts | 19 |
| listEntityKeyRows | 6.1 | pages | pages.test.ts | 9 |
| listIdentityDecisions | 6.1 | pages | pages.test.ts | 5 |
| listRestrictedIdentityMembers | 6.1 | pages | pages.test.ts | 6 |
| lockRegisteredSourceIds | 6.2 | links | wanted-links.test.ts | 3 |
| deleteCycleLockIfStale | 6.3 | minion_queue | cycle-locks.test.ts | 6 |
| readCycleLocks | 6.3 | minion_queue | cycle-locks.test.ts | 9 |
| listGuestSourceIds | 6.7 | pages | cli-reads-import.test.ts | 3 |
| readPageTrustRows | 8.3 | pages | cli-reads-import.test.ts | 5 |
| readRowTrustRows | 8.3 | timeline | cli-reads-import.test.ts, extract-takes.test.ts | 3 |

## (a2) carry, new 3-arm case needed

| member | cut | capability class | engine-parity case | adapter lines (backup) |
|---|---|---|---|---|
| deleteOwnedLinks | 5.1h | persistence_journal | none | 7 |
| hasWithdrawnFenceClaim | 5.1h | raw_sql | none | 7 |
| listSlugAliases | 5.1h | pages | none | 3 |
| readLinkTargetPages | 5.1h | persistence_journal | none | 9 |
| readOwnedLinks | 5.1h | persistence_journal | none | 6 |
| rearmLinksEffects | 5.1h | persistence_journal | none | 6 |
| deleteRewrittenSegmentDerivations | 5.3 | page_body | none | 6 |
| hasUnsealedPages | 5.3 | chunks | none | 17 |
| listExportWithdrawals | 5.3 | raw_sql | none | 5 |
| readBodyManifestOutline | 5.3 | raw_sql | none | 3 |
| readExportWithdrawalLedgerBytes | 5.3 | raw_sql | none | 3 |
| readSegmentedEmbedPage | 5.3 | page_body | none | 5 |
| listActiveAccessMembers | 5.5 | raw_sql | none | 12 |
| attachSourcePath | 5.6 | pages | none | 4 |
| getWorktreeBinding | 5.6 | raw_sql | none | 3 |
| hasExtractedEvents | 5.6 | raw_sql | none | 4 |
| listLiveChunksByIds | 5.6 | chunks | none | 15 |
| listLiveTakesByIds | 5.6 | takes | none | 18 |
| readHealthMemoClock | 5.6 | raw_sql | none | 3 |
| readPageOrigin | 5.6 | pages | none | 9 |
| sealImportedPage | 5.6 | pages | none | 7 |
| readWriteVisibilityProbe | 5.8 | pages | none | 8 |
| readLinkContextMatches | 6.1 | links | none | 7 |
| readLinkContextOriginPages | 6.1 | links | none | 8 |
| listAccessTokens | 6.3 | minion_queue | none | 5 |
| releasePageEmbeddingLease | 6.3 | minion_queue | none | 4 |
| renewPageEmbeddingLease | 6.3 | minion_queue | none | 3 |
| takePageEmbeddingLease | 6.3 | minion_queue | none | 3 |
| hasNotifierCoverage | 6.4 | persistence_journal | none | 5 |
| openPageEmbeddingHold | 6.4 | pages | none | 4 |
| readNotifierStatusRows | 6.4 | persistence_journal | none | 3 |
| readPageEmbeddingBudget | 6.4 | pages | none | 5 |
| recordPageEmbeddingHold | 6.4 | pages | none | 4 |
| reservePageEmbedding | 6.4 | pages | none | 14 |
| settlePageEmbeddingReservation | 6.4 | pages | none | 7 |

## (b) served another way

| member | cut | capability class | engine-parity case | adapter lines (backup) |
|---|---|---|---|---|
| initSchema | 5.1i | schema | config-ingest.test.ts, doctor-callers-typed.test.ts | 13 |

`initSchema`: the Rust store opens with its schema created (the store open runs the schema), so the member needs no adapter; a Rust brain never calls a separate schema step.

## (c) planned after part 9 (needs new Rust code)

| member | cut | capability class | engine-parity case | adapter lines (backup) |
|---|---|---|---|---|
| ownerOnlyMarkTriggers | 5.1i | raw_sql | owner-only-marks.test.ts | 8 |
| readEntityAliasRows | 5.1i | raw_sql | alias-fanout-reads.test.ts | 10 |
| readStoredConfigValue | 5.2 | pages | none | 3 |
| expireMemoryProposals | 5.6 | persistence_journal | none | 2 |
| listAwaitingMemoryProposals | 5.6 | raw_sql | none | 2 |
| listMemoryProposalRows | 5.6 | raw_sql | none | 2 |
| listOwnerProposalRows | 5.6 | raw_sql | none | 2 |
| listSharedSkillPackRoots | 5.6 | raw_sql | none | 13 |
| listSynopsisSourceIds | 5.6 | raw_sql | none | 5 |
| purgeMemoryProposals | 5.6 | persistence_journal | none | 2 |
| readAdmissionSource | 5.6 | raw_sql | none | 11 |
| readMemoryProposal | 5.6 | raw_sql | none | 2 |
| readPendingProposalSummary | 5.6 | raw_sql | none | 2 |
| sharedSkillPackTablePresent | 5.6 | raw_sql | none | 2 |
| readWriterSlugFence | 5.8 | persistence_journal | none | 12 |
| deleteCycleLock | 6.3 | minion_queue | cycle-locks.test.ts | 3 |
| lockSourceRow | 8.3 | pages | none | 3 |
| readOwnerOnlySourceConfig | 8.3 | pages | none | 6 |
| readOwnerOnlySourcesPresent | 8.3 | pages | none | 5 |
