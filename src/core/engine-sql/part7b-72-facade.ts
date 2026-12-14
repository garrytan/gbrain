/**
 * Part 7b (7.2 fences, trust tiers and fact text): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as sql72 from './part7b-72.ts';
import * as factsPurge from './facts-purge.ts';
import * as factsTrust from './facts-trust.ts';
import * as fenceCensus from './fence-census.ts';
import * as fenceHolds from './fence-holds.ts';
import type { GenerationRowKey } from './derived-generations.ts';
import type { RowTrustTable } from '../engine-members/part7-facts.ts';

/** The executor as master's `db.executeRaw`; a wrapper keeps the generic `<R>` that a plain `.bind` erases. */
const rawOf72 = (exec: SqlExecutor): EngineRawRead => (<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead;

export class Part7b72SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _raw72(): EngineRawRead { return rawOf72(refuseAborted(this.autocommitSql ?? this.engineSql)); }
  countRelinkCandidates(sourceId: string) { return factsPurge.countRelinkCandidates(this._raw72, sourceId); }
  countSegmentedFencePages(sourceIds: readonly string[], walkedSourceIds: readonly string[]) { return fenceCensus.countSegmentedFencePages(this._raw72, sourceIds, walkedSourceIds); }
  countSegmentedVersionsOfPage(sourceId: string, slug: string) { return sql72.countSegmentedVersionsOfPage(this._raw72, sourceId, slug); }
  countUnfencedFactGroups(opts: { sourceId?: string }) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => factsPurge.countUnfencedFactGroups(rawOf72(exec), opts)); }
  hasActiveFactText(sourceId: string, slug: string, fact: string, visibility: string) { return sql72.hasActiveFactText(this._raw72, sourceId, slug, fact, visibility); }
  hasBodylessPageVersion(sourceId: string, slug: string) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.hasBodylessPageVersion(rawOf72(exec), sourceId, slug)); }
  hasTakeClaim(pageId: number, claim: string) { return sql72.hasTakeClaim(this._raw72, pageId, claim); }
  listCaptureDuplicateCandidates(opts: Parameters<typeof factsTrust.listCaptureDuplicateCandidates>[1]) { return factsTrust.listCaptureDuplicateCandidates(this._raw72, opts); }
  listFactsFromQuotedPages(opts: Parameters<typeof factsTrust.listFactsFromQuotedPages>[1]) { return factsTrust.listFactsFromQuotedPages(this._raw72, opts); }
  listFenceFactRowNums(sourceId: string, slug: string) { return sql72.listFenceFactRowNums(this._raw72, sourceId, slug); }
  listFenceRowClaims(sourceId: string, slug: string) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listFenceRowClaims(rawOf72(exec), sourceId, slug)); }
  listFenceVersionBodies(sourceId: string, slug: string, before: number | null, limit: number) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listFenceVersionBodies(rawOf72(exec), sourceId, slug, before, limit)); }
  listHeldFenceFactRows(sourceId: string, slug: string) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => factsPurge.listHeldFenceFactRows(rawOf72(exec), sourceId, slug)); }
  listHeldHomeRows(sourceId: string, days: number) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listHeldHomeRows(rawOf72(exec), sourceId, days)); }
  listInlineVersionTexts(pageId: number) { return sql72.listInlineVersionTexts(this._raw72, pageId); }
  listLiveEntityPages(sourceId: string, slugs: readonly string[]) { return sql72.listLiveEntityPages(this._raw72, sourceId, slugs); }
  listLivePersonTitles(sourceId: string, slugs: string[]) { return factsTrust.listLivePersonTitles(this._raw72, sourceId, slugs); }
  listOrphanedFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], filter: fenceHolds.OrphanedFenceHoldFilter = {}) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => fenceHolds.listOrphanedFenceHoldRows(rawOf72(exec), sourceIds, kinds, filter)); }
  listOrphanedFenceRows(sourceId: string) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listOrphanedFenceRows(rawOf72(exec), sourceId)); }
  listPageAliasNames(sourceId: string, slugs: string[]) { return factsTrust.listPageAliasNames(this._raw72, sourceId, slugs); }
  listPageStates(sourceId: string, slug: string) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listPageStates(rawOf72(exec), sourceId, slug)); }
  listRecordedFenceItemKeys(key: GenerationRowKey, itemKeys: readonly string[]) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.listRecordedFenceItemKeys(rawOf72(exec), key, itemKeys)); }
  listRelinkCandidateRows(opts: { sourceId: string; afterId: number; since: Date | null; limit: number }) { return factsPurge.listRelinkCandidateRows(this._raw72, opts); }
  listRetiredFenceItems(sourceIds: readonly string[], only: { source_id: string; slug: string } | null) { return sql72.listRetiredFenceItems(this._raw72, sourceIds, only); }
  listTakeRowNums(pageId: number) { return sql72.listTakeRowNums(this._raw72, pageId); }
  listUnfencedFactRows(opts: { fenceableSourceIds: string[] }) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => factsPurge.listUnfencedFactRows(rawOf72(exec), opts)); }
  readPageKind(pageId: number) { return sql72.readPageKind(this._raw72, pageId); }
  readFactEntitySlugById(id: number) { return factsTrust.readFactEntitySlugById(this._raw72, id); }
  readPageVersion(versionId: number, pageId: number) { return sql72.readPageVersion(this._raw72, versionId, pageId); }
  readProposalTargetRevision(proposalId: number) { return sql72.readProposalTargetRevision(this._raw72, proposalId); }
  readFactCacheWatermark(sourceId: string) { return sql72.readFactCacheWatermark(this._raw72, sourceId); }
  readFactTrustTier(id: number) { return sql72.readFactTrustTier(this._raw72, id); }
  readFenceHoldFiles(sourceIds: readonly string[], slugs: readonly string[]) { return deadlineRead(this, () => refuseAborted(this.autocommitSql ?? this.engineSql), exec => sql72.readFenceHoldFiles(rawOf72(exec), sourceIds, slugs)); }
  readFenceOriginGone(sourceId: string, slug: string) { return sql72.readFenceOriginGone(this._raw72, sourceId, slug); }
  readLiveFactRowTier(sourceId: string, slug: string, rowNum: number, fact: string) { return sql72.readLiveFactRowTier(this._raw72, sourceId, slug, rowNum, fact); }
  readReviewAcceptedMark(id: number, sourceId: string, mark: string) { return factsTrust.readReviewAcceptedMark(this._raw72, id, sourceId, mark); }
  readRowTrustTier(table: RowTrustTable, id: number) { return sql72.readRowTrustTier(this._raw72, table, id); }
  readSupersessionReplacement(newId: number, oldId: number) { return factsTrust.readSupersessionReplacement(this._raw72, newId, oldId); }
  readTakeRowTierByClaim(pageId: number, rowNum: number, claim: string) { return sql72.readTakeRowTierByClaim(this._raw72, pageId, rowNum, claim); }
  readTrustGeneration() { return sql72.readTrustGeneration(this._raw72); }
  readWithdrawalAnchor(factId: number, sourceId: string) { return factsTrust.readWithdrawalAnchor(this._raw72, factId, sourceId); }
}
