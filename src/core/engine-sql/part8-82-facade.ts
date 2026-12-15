/**
 * Part 8 (8.2): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as contradictionsCycle from './contradictions-cycle.ts';
import * as memoryMutationReads from './memory-mutation-reads.ts';
import { unscopedExecutor } from './brands.ts';
import * as embeddingCatalog from './embedding-catalog.ts';
import * as embedStaleWork from './embed-stale-work.ts';
import * as readinessReads from './embedding-readiness-reads.ts';
import * as embeddingProvenance from './embedding-provenance.ts';
import * as frontmatterIds from './frontmatter-ids.ts';
import * as doctorDerived from './doctor-derived.ts';
import * as relationalReads from './relational-reads.ts';
import * as evalHarnessReads from './eval-harness-reads.ts';
import type { PageReadPolicy } from '../types.ts';
import type { BrainEngine, ForgetTargetSpec, LinkedFactCopiesSpec, OwnerReachSpec } from '../engine.ts';

export class Part882SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part882Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part882Raw(): EngineRawRead { const exec = this._part882Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  private get _part882Exec() { const exec = this._part882Sql; return { executeRaw: <T>(sql: string, params?: unknown[]) => exec.executeRaw<T>(sql, params) }; }
  readRemoteForgetTier(spec: { factId: number; sourceId: string; remoteFloor: boolean }) { return memoryMutationReads.readRemoteForgetTier(this._part882Exec, spec); }
  readForgetTarget(spec: ForgetTargetSpec) { return memoryMutationReads.readForgetTarget(this._part882Exec, spec); }
  isFactEntityUnbacked(id: number, sourceId: string) { return memoryMutationReads.isFactEntityUnbacked(this._part882Exec, id, sourceId); }
  readLinkedFactCopies(spec: LinkedFactCopiesSpec) { return memoryMutationReads.readLinkedFactCopies(this._part882Exec, spec); }
  hasHiddenFactCopy(spec: { id: number; sourceId: string }) { return memoryMutationReads.hasHiddenFactCopy(this._part882Exec, spec); }
  ownerReachesFact(spec: OwnerReachSpec) { return memoryMutationReads.ownerReachesFact(this._part882Exec, spec); }
  listEvalCandidateQueries(limit: number) { return contradictionsCycle.listEvalCandidateQueries(this._part882Raw, limit); }
  readEmbeddingColumnTypmod(table: string) { return embeddingCatalog.readEmbeddingColumnTypmod(this._part882Raw, table); }
  readEmbeddingSignatureCensus() { return embeddingCatalog.readEmbeddingSignatureCensus(this._part882Raw); }
  countUnembeddedLiveFacts(excludedSources: readonly string[]) { return embeddingCatalog.countUnembeddedLiveFacts(this._part882Raw, excludedSources); }
  countSynopsisTierPages() { return embeddingCatalog.countSynopsisTierPages(this._part882Raw); }
  countEmbedSkipNullChunks() { return embeddingCatalog.countEmbedSkipNullChunks(this._part882Raw); }
  readFalseStampedChunkCounts(column: string, signature: string, model: string) { return embeddingCatalog.readFalseStampedChunkCounts(this._part882Raw, column, signature, model); }
  hasChunkImageVectors() { return embeddingCatalog.hasChunkImageVectors(this._part882Raw); }
  filterPageIdsByFrontmatter(ids: number[], where: frontmatterIds.FrontmatterWhere) { return frontmatterIds.filterPageIdsByFrontmatter(this._part882Raw, ids, where); }
  hasEmbeddingSignatureDrift(opts: embedStaleWork.SignatureDriftOpts) { return embedStaleWork.hasEmbeddingSignatureDrift(this._part882Raw, opts); }
  listUnembeddedChunkIndexes(slug: string, sourceId: string, column: string) { return embedStaleWork.listUnembeddedChunkIndexes(this._part882Raw, slug, sourceId, column); }
  sumEmbedBackfillChars(sourceId: string | null, all: boolean) { return embedStaleWork.sumEmbedBackfillChars(this._part882Raw, sourceId, all); }
  countArchivedEmbeddingWork(opts: readinessReads.ArchivedEmbeddingWorkOpts) { return readinessReads.countArchivedEmbeddingWork(this._part882Raw, opts); }
  countEmbedPendingProjections(scope: readinessReads.EmbedPendingScope) { return readinessReads.countEmbedPendingProjections(this._part882Raw, scope); }
  listEmbedPendingProjections(scope: readinessReads.EmbedPendingScope, limit: number) { return readinessReads.listEmbedPendingProjections(this._part882Raw, scope, limit); }
  listEmbedProjectionRepairPages(scope: readinessReads.EmbedPendingScope, afterPageId: number, limit: number) { return readinessReads.listEmbedProjectionRepairPages(this._part882Raw, scope, afterPageId, limit); }
  readPageIsSegmented(pageId: number) { return readinessReads.readPageIsSegmented(this._part882Raw, pageId); }
  readPageProvenanceComplete(slug: string, sourceId: string, model: string, dims: number | null, column: string) { return embeddingProvenance.readPageProvenanceComplete(this._part882Exec, slug, sourceId, model, dims, column); }
  listBudgetLimitedRows(opts: { column: string; sourceId?: string; signature: string | null }) { return doctorDerived.listBudgetLimitedRows(this._part882Raw, opts); }
  readBudgetHoldAge() { return doctorDerived.readBudgetHoldAge(this._part882Raw); }
  readAdmittedPageRefs(refs: readonly relationalReads.PageRefRow[], policy: PageReadPolicy) { return relationalReads.readAdmittedPageRefs(unscopedExecutor(this._part882Sql, 'relational recall: seed admit read ran unscoped through executeRaw'), refs, policy); }
  readPageSynopses(refs: readonly relationalReads.PageRefRow[], policy?: PageReadPolicy) { return relationalReads.readPageSynopses(unscopedExecutor(this._part882Sql, 'relational recall: hydrate read ran unscoped through executeRaw'), refs, policy); }
  readSeedTitleSlugs(sourceId: string, types: readonly string[], title: string, opts?: relationalReads.SeedTitleOptions) { return relationalReads.readSeedTitleSlugs(unscopedExecutor(this._part882Sql, 'relational recall: title seed read ran unscoped through executeRaw'), sourceId, types, title, opts); }
  getFactsByIds(ids: readonly number[]) { return evalHarnessReads.getFactsByIds(this._part882Exec, ids); }
  findLiveFactsByText(sourceId: string, texts: readonly string[]) { return evalHarnessReads.findLiveFactsByText(this._part882Exec, sourceId, texts); }
  listPageIdSlugs() { return evalHarnessReads.listPageIdSlugs(this._part882Exec); }
  hasTable(name: string) { return evalHarnessReads.hasTable(this._part882Exec, name); }
  hasColumn(table: string, column: string) { return evalHarnessReads.hasColumn(this._part882Exec, table, column); }
  listTextBearingColumns() { return evalHarnessReads.listTextBearingColumns(this._part882Exec); }
  scanTextColumns(spec: evalHarnessReads.TextScanSpec) { return evalHarnessReads.scanTextColumns(this._part882Exec, spec); }
  pauseManagedPersistence() { return evalHarnessReads.pauseManagedPersistence(this as unknown as BrainEngine); }
  restoreManagedPersistence(prior: evalHarnessReads.ManagedPausePrior) { return evalHarnessReads.restoreManagedPersistence(this as unknown as BrainEngine, prior); }
  withManagedPersistencePaused<T>(fn: () => Promise<T>) { return evalHarnessReads.withManagedPersistencePaused(this as unknown as BrainEngine, fn); }
}
