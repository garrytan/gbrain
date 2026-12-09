/** The config, page version, page body, tag, chunk, embedding, search, link, timeline and graph members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const CONTENT_MEMBERS = {
  renameSource: 'sources',
writeManualLinkTransitions: 'links',
writeLinkRelationshipState: 'links',
advanceSourceCommit: 'sources',
recordHeldGenerationRow: 'persistence_journal',
readDoctorSources: 'sources',
backfillSearchVectors: 'keyword_search',
countDefaultSourceFiles: 'sources',
countOffGridTakeWeights: 'takes',
countZeroWeightWithTakes: 'salience',
deleteVolunteerEventsOlderThan: 'telemetry',
edgeValidityCounts: 'links',
ensureFactsKeywordIndex: 'keyword_search',
hasOAuthBoundSourceColumn: 'access_control',
insertVolunteerEvents: 'telemetry',
linkRelationshipKeysForPages: 'links',
listAdoptedSkillPackSourceIds: 'sources',
listAttendedOriginSlugs: 'links',
listCatalogForeignKeys: 'raw_sql',
listCheckoutRoots: 'sources',
listDanglingOAuthClients: 'access_control',
listGuestSourceRows: 'sources',
listHeldFenceTakeRows: 'takes',
listMalformedReaderPages: 'access_control',
listPageAccessKeys: 'access_control',
listPageStatusByRef: 'links',
listPendingRoster: 'sources',
listRecentReaderNarrowings: 'access_control',
listStaleSyncSourceIds: 'sources',
listTakeRowsForPage: 'takes',
listTrustClaimTargets: 'sources',
listUnknownReaders: 'access_control',
lockAllSourceRows: 'sources',
logChatUsage: 'telemetry',
moveTwinRelationships: 'links',
probePageTypes: 'links',
readLongPageSizes: 'links',
readPageReferenceDate: 'links',
readSoleSourceId: 'sources',
readSourceChunkerVersion: 'sources',
readTakeRowTrust: 'takes',
readVolunteerUsage: 'telemetry',
removeManualLinkTransitions: 'links',
replaceSearchVectorTriggerFunction: 'keyword_search',
setSourceChunkerVersion: 'sources',
staleLinkRelationshipKeys: 'links',
writeSourceUpstreamObservation: 'sources',
  installSegmentedVectors: 'page_body',
  setMaterializingRevision: 'page_body',
  setSegmentedVersionHash: 'page_body',
  splitManifestGeneration: 'page_body',
  restorePageDeletedAt: 'page_body',
  restorePageUpdatedAt: 'page_body',
  listSegmentChunkRows: 'page_body',
  listLiveEmbedSegments: 'page_body',
  readSegmentChunkInputHashes: 'page_body',
  listSegmentedStaleRows: 'page_body',
  countSegmentedEmbedRows: 'page_body',
  hasLiveSegmentedPage: 'page_body',
  readSegmentedRewritePage: 'page_body',
  readSegmentedRechunkPage: 'page_body',
  readSegmentedLivePage: 'page_body',
  insertCanonicalTimelineRows: 'timeline',
  listStoredTimelineRows: 'timeline',
  readTimelineVersionBody: 'timeline',
  listTimelineVersionWitnesses: 'timeline',
  readLinkRelationshipEvidence: 'links',
  listVectorlessChunkIndexes: 'page_body',
  listTimelineHistoryPages: 'timeline',
  wordLexemes: 'links',
  listWantedPages: 'links',
  scanExactBatch: 'keyword_search',
  readRequestIndexStates: 'persistence_journal',
  hasSegmentStorage: 'page_body',
  readLatestVersionId: 'page_versions',
  stampVersionChangeReason: 'page_versions',
  readStoredConfigValue: 'pages', // held: no Rust store member yet; served later as 'config'
  readSegmentedEmbedPage: 'page_body',
  deleteRewrittenSegmentDerivations: 'page_body',
  hasUnsealedPages: 'chunks',
  readPageEmbeddingBudget: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  recordPageEmbeddingHold: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  openPageEmbeddingHold: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  reservePageEmbedding: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  settlePageEmbeddingReservation: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  readEmbeddingCompletion: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  lockEffectClaimRow: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  lockEmbeddingSwitch: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  installChunkEmbeddings: 'pages', // held: no Rust store member yet; served later as 'embeddings'
  readLinkContextMatches: 'links',
  readLinkContextOriginPages: 'links',
  // reindex-search-vector's steps (engine-sql/search-vector.ts): no-ops under the store's one language
  countSearchVectorRows: 'pages', // held: no Rust store member yet; served later as 'keyword_search'
  readRowTrustRows: 'timeline',
  listStoredTimelineRowsOrdered: 'timeline',
  deleteTimelineRows: 'timeline',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;


