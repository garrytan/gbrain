/** Part 7b (7.2 fences, trust tiers and fact text): the BrainEngine members this area adds. */
import type { PageKind } from '../types.ts';
import type * as FactsPurgeSql from '../engine-sql/facts-purge.ts';
import type * as FactsTrustSql from '../engine-sql/facts-trust.ts';
import type * as CrossEntitySql from '../engine-sql/cross-entity-duplicate.ts';
import type * as Sql72 from '../engine-sql/part7b-72.ts';
import type { OrphanedFenceHoldFilter, OrphanedFenceHoldRow } from '../engine-sql/fence-holds.ts';
import type { GenerationRowKey } from '../engine-sql/derived-generations.ts';
import type { RowTrustTable } from './part7-facts.ts';

export interface Part7b72Members {
  countRelinkCandidates(sourceId: string): Promise<number>;
  countSegmentedFencePages(sourceIds: readonly string[], walkedSourceIds: readonly string[]): Promise<number>;
  countSegmentedVersionsOfPage(sourceId: string, slug: string): Promise<number>;
  countUnfencedFactGroups(opts: { sourceId?: string }): Promise<FactsPurgeSql.UnfencedFactGroup[]>;
  hasActiveFactText(sourceId: string, slug: string, fact: string, visibility: string): Promise<boolean>;
  hasBodylessPageVersion(sourceId: string, slug: string): Promise<boolean>;
  hasTakeClaim(pageId: number, claim: string): Promise<boolean>;
  listCaptureDuplicateCandidates(opts: { sourceId: string; visibilities: string[]; fact: string; attributedTo: string | null; replacingPage: string | null; scanLimit: number }): Promise<FactsTrustSql.CaptureDuplicateCandidateRow[]>;
  /** The exact candidates of remember's cross-entity duplicate notice: active same-fingerprint facts of another entity, newest id first, at most 50 (facts/cross-entity-duplicate.ts). */
  findCrossEntityExactCandidates(q: CrossEntitySql.CrossEntityExactQuery): Promise<CrossEntitySql.CrossEntityCandidateRow[]>;
  /** The saved row's stored embedding and model for the notice's semantic stage, while it is active and not superseded; null otherwise. */
  readFactEmbeddingForDuplicate(sourceId: string, savedId: number): Promise<CrossEntitySql.FactEmbeddingForDuplicateRow | null>;
  /** The near-identical candidates of the notice: the exact lookup's filters over comparable stored embeddings, nearest first, at most 20, with their embedding. */
  findCrossEntitySemanticCandidates(q: CrossEntitySql.CrossEntitySemanticQuery): Promise<CrossEntitySql.CrossEntityCandidateRow[]>;
  listFactsFromQuotedPages(opts: Parameters<typeof FactsTrustSql.listFactsFromQuotedPages>[1]): Promise<number[]>;
  listFenceFactRowNums(sourceId: string, slug: string): Promise<number[]>;
  listFenceRowClaims(sourceId: string, slug: string): Promise<Sql72.FenceRowClaim[]>;
  listFenceVersionBodies(sourceId: string, slug: string, before: number | null, limit: number): Promise<Sql72.FenceVersionBodyRow[]>;
  listHeldFenceFactRows(sourceId: string, slug: string): Promise<FactsPurgeSql.HeldFenceFactRow[]>;
  listHeldHomeRows(sourceId: string, days: number): Promise<Sql72.HeldHomeRow[]>;
  listInlineVersionTexts(pageId: number): Promise<Sql72.FenceVersionBodyRow[]>;
  listLiveEntityPages(sourceId: string, slugs: readonly string[]): Promise<Sql72.LiveEntityPageRow[]>;
  listLivePersonTitles(sourceId: string, slugs: string[]): Promise<Array<{ slug: string; title: string | null }>>;
  listOrphanedFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], filter?: OrphanedFenceHoldFilter): Promise<OrphanedFenceHoldRow[]>;
  listOrphanedFenceRows(sourceId: string): Promise<Array<{ id: number | string; slug: string }>>;
  listPageAliasNames(sourceId: string, slugs: string[]): Promise<Array<{ slug: string; alias_norm: string }>>;
  listPageStates(sourceId: string, slug: string): Promise<Sql72.PageStateRow[]>;
  listRecordedFenceItemKeys(key: GenerationRowKey, itemKeys: readonly string[]): Promise<Array<{ item_key: string }>>;
  listRelinkCandidateRows(opts: { sourceId: string; afterId: number; since: Date | null; limit: number }): Promise<FactsPurgeSql.RelinkCandidateRow[]>;
  listRetiredFenceItems(sourceIds: readonly string[], only: { source_id: string; slug: string } | null): Promise<Sql72.RetiredFenceItem[]>;
  listTakeRowNums(pageId: number): Promise<number[]>;
  listUnfencedFactRows(opts: { fenceableSourceIds: string[] }): Promise<FactsPurgeSql.UnfencedFactRow[]>;
  readFactCacheWatermark(sourceId: string): Promise<Sql72.FactCacheWatermarkRow>;
  readFactEntitySlugById(id: number): Promise<string | null>;
  readPageKind(pageId: number): Promise<PageKind | null>;
  readPageVersion(versionId: number, pageId: number): Promise<Sql72.PageVersionRow | null>;
  readProposalTargetRevision(proposalId: number): Promise<string | null>;
  readFactTrustTier(id: number): Promise<string | null>;
  readFenceHoldFiles(sourceIds: readonly string[], slugs: readonly string[]): Promise<Sql72.FenceHoldFileRow[]>;
  readFenceOriginGone(sourceId: string, slug: string): Promise<boolean>;
  readLiveFactRowTier(sourceId: string, slug: string, rowNum: number, fact: string): Promise<Sql72.TierRow | null>;
  readReviewAcceptedMark(id: number, sourceId: string, mark: string): Promise<{ id: number } | null>;
  readRowTrustTier(table: RowTrustTable, id: number): Promise<{ trust_tier: string } | null>;
  readSupersessionReplacement(newId: number, oldId: number): Promise<FactsTrustSql.SupersessionReplacementRow | null>;
  readTakeRowTierByClaim(pageId: number, rowNum: number, claim: string): Promise<Sql72.TierRow | null>;
  readTrustGeneration(): Promise<string>;
  readWithdrawalAnchor(factId: number, sourceId: string): Promise<{ withdrawn: boolean } | null>;
}
