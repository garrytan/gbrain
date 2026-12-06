/** The config, page version, page body, tag, chunk, embedding, search, link, timeline and graph members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const CONTENT_MEMBERS = {
  // config
  getConfigValues: 'config',
  readStoredConfigValue: 'pages',
  readLatestVersionId: 'page_versions',
  stampVersionChangeReason: 'page_versions',
  readSegmentedEmbedPage: 'page_body',
  hasSegmentStorage: 'page_body',
  deleteRewrittenSegmentDerivations: 'page_body',
  hasUnsealedPages: 'chunks',
  readPageEmbeddingBudget: 'pages',
  recordPageEmbeddingHold: 'pages',
  openPageEmbeddingHold: 'pages',
  reservePageEmbedding: 'pages',
  settlePageEmbeddingReservation: 'pages',
  readEmbeddingCompletion: 'pages',
  lockEffectClaimRow: 'pages',
  lockEmbeddingSwitch: 'pages',
  installChunkEmbeddings: 'pages',
  scanExactBatch: 'keyword_search',
  readLinkContextMatches: 'links',
  readLinkContextOriginPages: 'links',
  // reindex-search-vector's steps (engine-sql/search-vector.ts): no-ops under the store's one language
  countSearchVectorRows: 'pages',
  listWantedPages: 'links',
  readRowTrustRows: 'timeline',
  listStoredTimelineRowsOrdered: 'timeline',
  deleteTimelineRows: 'timeline',
  listCapacityCounters: 'persistence_journal',
  readRequestIndexStates: 'persistence_journal',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
