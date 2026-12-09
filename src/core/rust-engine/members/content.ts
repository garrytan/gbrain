/** The config, page version, page body, tag, chunk, embedding, search, link, timeline and graph members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const CONTENT_MEMBERS = {
  installSegmentedVectors: 'page_body',
  setMaterializingRevision: 'page_body',
  setSegmentedVersionHash: 'page_body',
  splitManifestGeneration: 'page_body',
  restorePageDeletedAt: 'page_body',
  restorePageUpdatedAt: 'page_body',
  listSegmentChunkRows: 'page_body',
  listLiveEmbedSegments: 'page_body',
  readSegmentChunkInputHashes: 'page_body',
  lockBodyStagingState: 'page_body',
  readSegmentedProjectionPage: 'page_body',
  retireStaleSegmentChunks: 'page_body',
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
  readExactSnippetChunks: 'keyword_search',
  listExactRescanChunks: 'keyword_search',
  countPendingProjectionPages: 'health',
  projectionRebuildProgress: 'health',
  readProjectionReadinessGeneration: 'health',
  readProjectionReadiness: 'health',
  readWindowChunk: 'chunks',
  countPageChunks: 'chunks',
  readRequestIndexStates: 'persistence_journal',
  hasSegmentStorage: 'page_body',
  readLatestVersionId: 'page_versions',
  stampVersionChangeReason: 'page_versions',
  readStoredConfigValue: 'pages', // held: no Rust store member yet; served later as 'config'
  readSegmentedEmbedPage: 'page_body',
  deleteRewrittenSegmentDerivations: 'page_body',
  hasUnsealedPages: 'chunks',
  hasStoredVectors: 'embeddings',
  listEmbeddingStores: 'embeddings',
  readChunkVectorColumn: 'embeddings',
  readEmbeddingIdentity: 'embeddings',
  resolveFrozenHits: 'chunks',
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
