// Test-only future-addition gate: exact set equality permits only these implemented Part 6 additions;
// every other historical name stays absent. A later part extends the exact list in its own master merge.
// Each name has a three-engine implementation and a parity test:
// readChatUsage: test/engine-parity/part6-telemetry-proof.test.ts (priced/unpriced calls and window exclusion).
// renameSource: test/engine-parity/part6-sources-proof.test.ts (display name changes, identity/pages preserved).
// C1a adds 39 historical names under an exact allow-list; every other name stays absent; a later part that adds one extends the list in its own PR.
import { expect, test } from 'bun:test';
import fixture from './fixtures/rule409-historical-surface.json';
import { interfaceMethods } from './engine-parity/coverage.ts';

const historicalNames = fixture.names;
const PART6_ALLOWED = ['readChatUsage', 'renameSource'];
// Part 7a's Chronicle typed members, exposed on BrainEngine with the retirement mirrors: the judge
// slot reservation and its counters, the pending-auto row read, the activation stamp insert, the
// backfill page batch, and the truth-lead read (each served on all three engines).
const PART7A_CHRONICLE_ALLOWED = [
  'countRecentChronicleReservations',
  'hasPendingAutoChronicleRow',
  'insertConfigIfAbsent',
  'readChronicleBackfillBatch',
  'readPageTruthLead',
  'reserveChronicleJudgeSlot',
];
// Part 8.1's synthesize page reads, each served on all three engines:
// listDreamAtomPages, listSynthesisPageBodies: test/engine-parity/dream-cycle-reads.test.ts (atoms with their privacy and revision, page bodies by slug).
// scrubGenerationPageRows, scrubGenerationTextRows: test/engine-parity/generation-ledger-members.test.ts (the purge scrubs of the generation ledger).
// listAttendanceMatches: test/engine-parity/attendance-pages.test.ts (a meeting's attendees resolve to one live person page).
const PART8_81_ALLOWED = [
  'listAttendanceMatches',
  'listDreamAtomPages',
  'listSynthesisPageBodies',
  'scrubGenerationPageRows',
  'scrubGenerationTextRows',
];
// Part 8.7 carries these historical names back, each with a three-engine implementation, for the shared-skill join,
// sync and restore callers (membership-authority.ts, restore.ts, catalog.ts); each is reached on PGLite, Postgres and
// Rust by test/engine-parity/shared-skill-members.test.ts and shared-skill-member-grants-direct.test.ts.
const PART8_87_ALLOWED = [
  'readLocalWriterMemberGrant',
  'readOAuthClientMemberGrant',
  'readSharedSkillRevision',
];
// Part 8 must-fix 7 carries the graduation catalog's relation read: the graduation inventory check reads the relation
// set through listCatalogRelations on all three engines (a Rust store answers its keyspaces and the check refuses by
// name), checked by test/engine-parity/doctor-callers-typed.test.ts.
const PART8_MF7_CARRIED_ALLOWED = [
  'listCatalogRelations',
];
// Part 8.4 carries part-5 members its sync, repair and source-status callers call (the source status counts, the page
// origin reads, the rename identity read and the origin detach), each served on all three engines and checked by
// test/engine-parity/part8-84-served.test.ts.
const PART8_84_CARRIED_ALLOWED = [
  'countChunksBySource',
  'countLivePagesBySource',
  'detachPageOrigin',
  'listLiveSlugOrigins',
  'listPathTwinSlugs',
  'listRepairScanPages',
  'readFirstLiveSlugAtPath',
  'readRenameIdentityRows',
];
// Part 8.2 carries three part-5 relational page reads (the admitted page refs, the page synopses and the seed title
// slugs) that its search and enrichment callers call, each implemented on all three engines and checked by
// test/engine-parity/relational-reads.test.ts.
const PART8_82_CARRIED_ALLOWED = [
  'readAdmittedPageRefs',
  'readPageSynopses',
  'readSeedTitleSlugs',
];
// Part 7b carries four part-5 reads (forecast predictions, the prediction ledger events, the latest
// take grades and the dream deferral receipt), each served on all three engines and checked by
// test/engine-parity/part7b-76.test.ts, and the source incarnations read, checked by
// test/engine-parity/part7b-7375-s.test.ts.
const PART7B_CARRIED_ALLOWED = [
  'listSourceIncarnations',
  'readDreamDeferralReceipt',
  'readForecastPredictions',
  'readLatestTakeGrades',
  'readPredictionLedgerEvents',
];
// The C1 journal lane carries the persistence journal members the effect pass of a remember or put_pages write calls
// (they ran through executeRaw), each served on all three engines and checked by
// test/engine-parity/c1-journal-effects.test.ts (hasRearmableTargets) and c1-journal-notifier.test.ts (claimNotifierLease, listNotifierHostSourceRows, releaseNotifierLease).
// The reads of `gbrain sources writer status` (diagnostics, bindings and topology, onboarding, blocking effects, active
// refreshes and writer versions) ran through executeRaw too; each is served on all three engines and checked by
// test/engine-parity/c1-writer-status.test.ts.
// The seven session state statements of context_pack, delta and the checkpoint manifest ran through executeRaw too;
// each is served on all three engines and checked by test/engine-parity/session-state.test.ts, session-state-cap.test.ts
// and c1-session-state.test.ts. The backup maturity read (readBrainMaturity) ran through executeRaw in
// backup/coverage.ts; it is served on all three engines and checked by test/engine-parity/c1-brain-maturity.test.ts.
// A fact withdrawal's chunk scan (listWithdrawalChunks) and chunk delete (deleteChunksForPages) ran through executeRaw in
// facts/withdrawal-discovery.ts and facts/withdrawal.ts; each is served on all three engines and checked by
// test/engine-parity/c1-withdrawal-discovery.test.ts and c1-withdrawal-pages.test.ts.
const C1_JOURNAL_ALLOWED = [
  'ageOutSessionState',
  'capSessionStatePerClient',
  'claimNotifierLease',
  'deleteChunksForPages',
  'hasRearmableTargets',
  'listActiveWorktreeRefreshRows',
  'listBlockingEffectRows',
  'listNotifierHostSourceRows',
  'listOnboardingSources',
  'listWithdrawalChunks',
  'listWriterVersions',
  'readBrainMaturity',
  'readCheckpointManifestRow',
  'readDeltaSessionRow',
  'readSessionCursor',
  'readWriterDiagnosticRows',
  'readWriterStatusRows',
  'releaseNotifierLease',
  'upsertSessionState',
  'writeCheckpointManifest',
];
// The identity and ranking reads the whois, rank_entities and owner-identity ops call (they ran through executeRaw), each
// served on all three engines and checked by test/engine-parity/rank-identity-members.test.ts.
const RANK_IDENTITY_ALLOWED = [
  'listExactIdentityCandidates',
  'rankEntities',
  'readRankCoverage',
];
// Part 8 carries these historical names back, each with a three-engine implementation, for the part 8 callers that
// call them (managed sync, sources and topology); each is reached on PGLite, Postgres and Rust by
// test/engine-parity/part8-83-served.test.ts.
const PART8_ALLOWED = [
  'listAliasTargets',
  'listEmailAliasPages',
  'listFactsForPage',
  'listFileRowsForVerify',
  'listQualifiedSymbolNames',
  'readMeetingPage',
  'readPageIdInSource',
  'readRetiredChunkVectors',
  'readTextMentionPages',
  'writeOpCheckpointRecord',
];
// C1 carry serves the newest applied access-policy revision per source (access/caller.ts appliedAccessSummary), which ran
// through executeRaw, on all three engines; checked by test/engine-parity/c1-carry-applied-access.test.ts.
const C1_CARRY_ALLOWED = [
  'listAppliedPolicyRevisions',
  'listFenceRowTrust',
];
const C1A_ALLOWED = [
  'admitJob',
  'advanceEffectRow',
  'bumpPageRetrievals',
  'countPageChunks',
  'countEmbeddingHeldPages',
  'countPendingProjectionPages',
  'findPagesByTitles',
  'hasGuestSource',
  'isSourceClaimed',
  'listEmbeddingStores',
  'listExactRescanChunks',
  'listFactQuotedPageMatches',
  'listFileClaimCandidates',
  'listMentionSourceIds',
  'listQuarantinedSlugs',
  'maxFenceRowNum',
  'parkEffectRow',
  'probeTargetRows',
  'projectionRebuildProgress',
  'pruneSatisfiedWantedMarkers',
  'readContentSetupSource',
  'readExactSnippetChunks',
  'readFreshContentDatabase',
  'readPageDatabaseOnlyReason',
  'readPageFileOrigin',
  'readPageStampTimes',
  'readProjectionReadiness',
  'readProjectionReadinessGeneration',
  'readReasonPurgeTombstones',
  'readRetirementHop',
  'readSourceLocalPath',
  'readSourceMaxPageId',
  'readStoredPageTier',
  'readStoredSlugSpellings',
  'readSyncDispatchRow',
  'readWindowChunk',
  'recordNotifierSyncerHost',
  'requeueEffectRow',
  'retryBusyEffectRow',
  'retryEffectRow',
];

test('Rule409 historical surface fixture is complete, unique, and sorted', () => {
  expect(historicalNames).toHaveLength(409);
  expect(new Set(historicalNames).size).toBe(409);
  expect(historicalNames).toEqual([...historicalNames].sort());
});

test('Rule409 historical additions exactly match the implemented C1a and Part 6 allow-lists', () => {
  const currentMethods = new Set(interfaceMethods());
  const newlyExposed = historicalNames.filter((name) => currentMethods.has(name));

  expect(newlyExposed).toEqual([...new Set([...C1A_ALLOWED, ...C1_CARRY_ALLOWED, ...PART6_ALLOWED, ...PART7A_CHRONICLE_ALLOWED, ...PART8_ALLOWED, ...PART8_81_ALLOWED, ...PART8_87_ALLOWED, ...PART8_MF7_CARRIED_ALLOWED, ...PART8_84_CARRIED_ALLOWED, ...PART8_82_CARRIED_ALLOWED, ...PART7B_CARRIED_ALLOWED, ...RANK_IDENTITY_ALLOWED, ...C1_JOURNAL_ALLOWED])].sort());
});
