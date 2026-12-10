/** Track 2's first facts/conversation slice. */
import type { UnfencedFactRow } from '../facts/unfenced-facts.ts';
import type { FactsReconcileOutcome, FactsReconcileDrainOpts } from '../facts/reconcile-watermark.ts';
import type { ClaimDateMove } from '../engine-sql/repair-applies.ts';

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
  /** extract_facts' reconcile watermark (facts/reconcile-watermark.ts): records one page's outcome at `revision` (`undefined`: the current revision). */
  settleFactsReconcile(sourceId: string, slug: string, outcome: FactsReconcileOutcome, revision?: string | null): Promise<void>;
  /** extract_facts' commit lock: `FOR SHARE` the live page row and confirm it still holds `revision`; fires no trigger. */
  lockReconcileRevision(sourceId: string, slug: string, revision: string | null): Promise<boolean>;
  /** extract_facts' drain: settles the fenceless due pages in bulk, then returns up to `opts.pageLimit` due retryable slugs, never-attempted first. */
  selectFactsReconcileDrain(sourceId: string, opts: FactsReconcileDrainOpts): Promise<string[]>;
  /** duplicate-facts' retire: expires the named live same-claim copies as superseded by `keptId` while it stays active; the ids it changed. */
  supersedeDuplicateFacts(sourceId: string, factIds: readonly number[], keptId: number, visibility: string, fingerprint: string): Promise<number[]>;
  /** duplicate-facts' fence strike: links the already-expired unlinked copies to `keptId`; the ids it changed. */
  linkStruckDuplicateFacts(sourceId: string, factIds: readonly number[], keptId: number): Promise<number[]>;
  /** extractor-facts' restore: revives the fact at row `rowNum` while its expiry (UTC text with microseconds) is still `expiredAt`; true when it did. */
  restoreExtractorFact(sourceId: string, id: number, rowNum: number, expiredAt: string): Promise<boolean>;
  /** fact-claim-dates' database-only move: each fact still at its previewed `valid_from` moves to UTC midnight of its day; the ids it moved. */
  moveFactClaimDates(sourceId: string, rows: readonly ClaimDateMove[]): Promise<number[]>;
  /** url-clone-fences' keep-rows-database-only: the fact at fence row `rowNum` of `slug` becomes database-only; the ids it changed. */
  detachFenceRowFacts(sourceId: string, slug: string, rowNum: number): Promise<number[]>;
}
