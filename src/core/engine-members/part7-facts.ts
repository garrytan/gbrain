/** Track 2's first facts/conversation slice. */
import type { UnfencedFactRow } from '../facts/unfenced-facts.ts';

export interface ConversationSourceWindow {
  occurrence_id: number;
  window_ordinal: number;
  window_text_sha: string;
}
export interface ClearConversationWindows { keys: readonly string[]; keep: boolean; unanchored: boolean }
export interface FenceFactCells {
  kind: string;
  visibility: string;
  notability: string;
  context: string | null;
  validFrom: string | null;
  setValidUntil: boolean;
  validUntil: string | null;
  expiredAt: string | null;
  source: string;
  confidence: number;
  claimMetric: string | null;
  claimValue: number | null;
  claimUnit: string | null;
  claimPeriod: string | null;
}
export type RelinkPlacement =
  | { factId: number; action: 'link'; slug: string; rowNum: number; context: string }
  | { factId: number; action: 'retire'; slug: string; context: string };
export interface ConversationFactLink {
  factId: number;
  pageSlug: string;
  fact: string;
  entitySlug: string;
  context: string;
  from: string | null;
}
export interface EmbeddingBatchQuery {
  sourceId: string;
  model: string;
  dims: number;
  afterId: string;
  lastId: string;
  limit: number;
}
export interface FactEmbeddingInstall {
  sourceId: string;
  incarnation: string;
  model: string;
  dims: number;
  columnType: 'halfvec' | 'vector';
  expect: { model: string; dims: string };
  rows: readonly { id: string; version: string; embedding: string }[];
}
export type RowTrustTable = 'facts' | 'takes' | 'pages';
export type UnfencedFactScanRow = UnfencedFactRow & { dimension: string | null; page_deleted: boolean };

export interface Part7FactsMembers {
  clearConversationPageFacts(sourceId: string, slug: string, windows?: ClearConversationWindows): Promise<number>;
  deleteConversationOutcomeRows(sourceId: string, slug: string): Promise<Array<{ id: number }>>;
  expireAndDetachFact(sourceId: string, id: number | string): Promise<void>;
  expireFactInPlace(sourceId: string, id: number | string): Promise<void>;
  expireFactsByIds(sourceId: string, ids: readonly number[]): Promise<Array<{ id: number }>>;
  factsOrAliasesMayMatch(sourceId: string, slugTokens: readonly string[], aliasNorms: readonly string[]): Promise<boolean>;
  readStaleFactEmbeddingCensus(query: EmbeddingBatchQuery): Promise<{ count: number; lastId: string }>;
  listStaleFactEmbeddingBatch(query: EmbeddingBatchQuery): Promise<Array<{ id: string; fact: string; version: string }>>;
  installFactEmbeddings(query: FactEmbeddingInstall): Promise<{ installed: number }>;
  linkConversationFact(sourceId: string, link: ConversationFactLink): Promise<boolean>;
  lockPageById(pageId: number): Promise<void>;
  maxConversationRowNum(sourceId: string, slug: string): Promise<number | string | null>;
  moveConversationSourceWindows(sourceId: string, slug: string, moves: readonly { from: string; to: ConversationSourceWindow }[]): Promise<void>;
  narrowConversationExpiredCopies(sourceId: string, slug: string, facts: readonly string[]): Promise<void>;
  placeRelinkedFact(sourceId: string, placement: RelinkPlacement): Promise<boolean>;
  scanUnfencedFactRows(sourceId: string): Promise<UnfencedFactScanRow[]>;
  setFactSupersededBy(sourceId: string, id: number | string, supersededBy: number | null): Promise<void>;
  stampConversationSourceWindows(pairs: readonly { id: number; w: ConversationSourceWindow | null }[]): Promise<void>;
  updateFenceFactCells(sourceId: string, id: number | string, cells: FenceFactCells): Promise<void>;
  adoptFactIntoFence(sourceId: string, id: string, rowNum: number, slug: string, fact: string): Promise<void>;
  clearFenceHoldRows(key: { sourceId: string; kind: string; ownerKey: string }): Promise<void>;
  moveKeptFactRows(sourceId: string, slug: string, ids: readonly number[], claimed: readonly number[]): Promise<void>;
  setRowTrustTier(table: RowTrustTable, id: number, tier: string, decision: string): Promise<number[]>;
}
