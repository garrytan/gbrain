/**
 * Part 7b (7.1 cycle, held, recall and other fact reads): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as cycle from './part7b-71b.ts';
import * as purge from './facts-purge.ts';
import * as trust from './facts-trust.ts';
import type { BrainEngine } from '../engine.ts';
import type { PageReadScope } from '../types.ts';

/** master's `engine.executeRaw` over `exec`; the generic survives (a plain `.bind` erases it). */
const rawOf71b = (exec: SqlExecutor): EngineRawRead =>
  (<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }) => exec.executeRaw<R>(sql, params, opts as Parameters<typeof exec.executeRaw>[2])) as EngineRawRead;

/** The engine's own `executeRaw`, which a statement under a `timeoutMs` goes through (it bounds the statement on the server). */
export interface Part7b71bSqlMembers extends Pick<BrainEngine, 'executeRaw'> {}
export class Part7b71bSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** master's `engine.executeRaw`, still guarded for abort refusal. */
  private get _part7b71bRaw(): EngineRawRead { return rawOf71b(this._part7bSql); }
  listFreshExtractionOutcomes(sourceId: string, slugs: string[], sources: string[], preferred: string) { return cycle.listFreshExtractionOutcomes(this._part7b71bRaw, sourceId, slugs, sources, preferred); }
  listFenceRowGroups() { return cycle.listFenceRowGroups(this._part7b71bRaw); }
  countLegacyFactsPending(sourceId: string) { return cycle.countLegacyFactsPending(this._part7b71bRaw, sourceId); }
  findBulkFactDays(sourceIds: string[] | undefined, rule: cycle.BulkDayRule) { return deadlineRead(this, () => this._part7bSql, exec => cycle.findBulkFactDays(rawOf71b(exec), sourceIds, rule)); }
  readFenceRowOccupant(sourceId: string, slug: string, rowNum: number) { return cycle.readFenceRowOccupant(this._part7b71bRaw, sourceId, slug, rowNum); }
  readFenceRowNumHint(sourceId: string, slug: string) { return cycle.readFenceRowNumHint(this._part7b71bRaw, sourceId, slug); }
  listFenceRowSupersession(sourceId: string, slug: string) { return cycle.listFenceRowSupersession(this._part7b71bRaw, sourceId, slug); }
  listHeldWideningFactIds(sourceId: string, ids: number[]) { return cycle.listHeldWideningFactIds(this._part7b71bRaw, sourceId, ids); }
  listExpirableFactIdsOfDeletedPage(sourceId: string, slug: string, pageId: number | null) { return cycle.listExpirableFactIdsOfDeletedPage(this._part7b71bRaw, sourceId, slug, pageId); }
  readDeletedPageBody(sourceId: string, slug: string) { return cycle.readDeletedPageBody(this._part7b71bRaw, sourceId, slug); }
  listOntologyObservationSlugs(sourceId: string) { return cycle.listOntologyObservationSlugs(this._part7b71bRaw, sourceId); }
  listDeletedPageSlugsWithActiveFacts(sourceId: string) { return cycle.listDeletedPageSlugsWithActiveFacts(this._part7b71bRaw, sourceId); }
  listHeldFactRows(sourceId: string, days: string) { return cycle.listHeldFactRows(this._part7b71bRaw, sourceId, days); }
  listFencedFactsOfMissingPages(sourceId: string) { return cycle.listFencedFactsOfMissingPages(this._part7b71bRaw, sourceId); }
  listFactsReconcileBacklog() { return deadlineRead(this, () => this._part7bSql, exec => cycle.listFactsReconcileBacklog(rawOf71b(exec))); }
  readHeldAccessState(sourceId: string, entity: string) { return purge.readHeldAccessState(this._part7b71bRaw, sourceId, entity); }
  listHeldMoveRows(sourceId: string) { return cycle.listHeldMoveRows(this._part7b71bRaw, sourceId); }
  listStruckHeldRows(sourceId: string) { return cycle.listStruckHeldRows(this._part7b71bRaw, sourceId); }
  readHeldRowVisibility(sourceId: string, slug: string) { return purge.readHeldRowVisibility(this._part7b71bRaw, sourceId, slug); }
  readHeldConfigValue(name: string) { return purge.readHeldConfigValue(this._part7b71bRaw, name); }
  readHeldPageLocation(sourceId: string, slug: string, opts?: { timeoutMs?: number }) { return purge.readHeldPageLocation(opts?.timeoutMs === undefined ? this._part7b71bRaw : (<R = Record<string, unknown>>(sql: string, params?: unknown[], o?: { timeoutMs?: number }) => this.executeRaw<R>(sql, params, o)) as EngineRawRead, sourceId, slug, opts); }
  readHeldVersionsEdited(requestId: string) { return purge.readHeldVersionsEdited(this._part7b71bRaw, requestId); }
  listClaimConflictPairs(sourceId: string, auditSources: string[], cap: number) { return trust.listClaimConflictPairs(this._part7b71bRaw, sourceId, auditSources, cap); }
  countClaimConflictPairs(sourceId: string, auditSources: string[]) { return trust.countClaimConflictPairs(this._part7b71bRaw, sourceId, auditSources); }
  listUnarchivedSourceRows() { return cycle.listUnarchivedSourceRows(this._part7b71bRaw); }
  listAllUnarchivedSourceIds() { return cycle.listAllUnarchivedSourceIds(this._part7b71bRaw); }
  readLiveFactEntityPage(sourceId: string, slug: string, excludePrivate?: boolean) { return trust.readLiveFactEntityPage(this._part7b71bRaw, sourceId, slug, excludePrivate); }
  listContestedProposalPairs(ids: number[], policy: trust.ContestedReadPolicy) { return trust.listContestedProposalPairs(this._part7b71bRaw, ids, policy); }
  listFactSourcePages(ids: readonly number[]) { return cycle.listFactSourcePages(this._part7b71bRaw, ids); }
  listTypedClaimFactsAtPages(pageSlugs: readonly string[], entitySlugs: readonly string[]) { return cycle.listTypedClaimFactsAtPages(this._part7b71bRaw, pageSlugs, entitySlugs); }
  listFactHoldingRefs(ids: readonly number[]) { return cycle.listFactHoldingRefs(this._part7b71bRaw, ids); }
  readFactWrittenDates(ids: readonly number[]) { return cycle.readFactWrittenDates(this._part7b71bRaw, ids); }
  listReadablePageSlugs(sourceId: string, slugs: readonly string[], scope: PageReadScope, limit: number) { return cycle.listReadablePageSlugs(this._part7b71bRaw, sourceId, slugs, scope, limit); }
  listExistingPageFacts(sourceId: string, slug: string) { return cycle.listExistingPageFacts(this._part7b71bRaw, sourceId, slug); }
  listSlugHolderSourceIds(slug: string) { return cycle.listSlugHolderSourceIds(this._part7b71bRaw, slug); }
  listPageDateFields(ids: readonly number[]) { return cycle.listPageDateFields(this._part7b71bRaw, ids); }
  listAdmittedPageDateFields(refs: ReadonlyArray<{ source_id: string; slug: string }>, scope: PageReadScope | undefined) { return cycle.listAdmittedPageDateFields(this._part7b71bRaw, refs, scope); }
  listReadableEntityPages(slugs: readonly string[], scope: PageReadScope | undefined) { return cycle.listReadableEntityPages(this._part7b71bRaw, slugs, scope); }
  listOversizedStaleFacts(opts: { sourceId?: string; model: string; dims: number; maxTokens: number }) { return deadlineRead(this, () => this._part7bSql, exec => cycle.listOversizedStaleFacts(rawOf71b(exec), opts)); }
  lockFactEmbeddingConfig() { return cycle.lockFactEmbeddingConfig(this._part7b71bRaw); }
}
