/**
 * Part 5/6 members the 8.4 callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts installs them on
 * both SQL engines). Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as chunkReads from './chunk-reads.ts';
import * as doctorDerived from './doctor-derived.ts';
import * as health from './health.ts';
import * as jobsChecks from './jobs-checks.ts';
import * as jobsStatus from './jobs-status.ts';
import * as listReads from './list-reads.ts';
import * as notifier from './notifier.ts';
import * as repairPageScans from './repair-page-scans.ts';
import * as sources from './sources.ts';
import * as writeGuards from './write-guards.ts';

export class Part56Carried84SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c84Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part56c84Raw(): EngineRawRead { const exec = this._part56c84Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  countChunksBySource(column: string) { return health.countChunksBySource(unscopedExecutor(this._part56c84Sql, 'health: source status read it unscoped through executeRaw'), column); }
  countJobsByStatus(filter?: jobsStatus.JobStatusFilter) { return jobsStatus.countJobsByStatus(this._part56c84Sql, filter); }
  countLivePagesBySource() { return health.countLivePagesBySource(unscopedExecutor(this._part56c84Sql, 'health: source status read it unscoped through executeRaw')); }
  detachPageOrigin(pageId: number, reason: string) { return writeGuards.detachPageOrigin(this._part56c84Sql, pageId, reason); }
  listLiveOriginPages(sourceId: string, paths: readonly string[]) { return repairPageScans.listLiveOriginPages(unscopedExecutor(this._part56c84Sql, 'repair page scans: master engine.executeRaw, unscoped'), sourceId, paths); }
  listLiveSlugOrigins(slugs: readonly string[], sourceId?: string) { return listReads.listLiveSlugOrigins(this._part56c84Raw, slugs, sourceId); }
  listPathTwinSlugs(sourceId: string, paths: readonly string[]) { return listReads.listPathTwinSlugs(this._part56c84Raw, sourceId, paths); }
  listRepairScanPages(sourceId: string, q: repairPageScans.RepairScanQuery) { return repairPageScans.listRepairScanPages(unscopedExecutor(this._part56c84Sql, 'repair page scans: master engine.executeRaw, unscoped'), sourceId, q); }
  listSymbolChunkIds(lookup: 'near_symbol' | 'edge_targets', symbols: readonly string[], sourceId?: string) { return chunkReads.listSymbolChunkIds(unscopedExecutor(this._part56c84Sql, 'chunk reads: master engine.executeRaw, unscoped'), lookup, symbols, sourceId); }
  listWalkChunkRows(chunkIds: readonly number[]) { return chunkReads.listWalkChunkRows(unscopedExecutor(this._part56c84Sql, 'chunk reads: master engine.executeRaw, unscoped'), chunkIds); }
  readEmbedBackfillBySource(sourceIds: readonly string[]) { return jobsStatus.readEmbedBackfillBySource(this._part56c84Sql, sourceIds); }
  readEmbedBacklogRows(column: string, sourceIds: string[]) { return doctorDerived.readEmbedBacklogRows(this._part56c84Raw, column, sourceIds); }
  readFirstDue(sourceIds: string[]) { return notifier.readFirstDue(this._part56c84Sql, sourceIds); }
  readFirstLiveSlugAtPath(path: string) { return listReads.readFirstLiveSlugAtPath(this._part56c84Raw, path); }
  readLastSyncJob(sourceId: string, freshSince: string | null) { return jobsChecks.readLastSyncJob(this._part56c84Sql, sourceId, freshSince); }
  readRenameIdentityRows(sourceId: string, paths: readonly string[], slugs: readonly string[]) { return sources.readRenameIdentityRows(unscopedExecutor(this._part56c84Sql, 'sources: rename identity read it unscoped through executeRaw'), sourceId, paths, slugs); }
  readSourceJobCounts(failedWithinSeconds: number) { return jobsStatus.readSourceJobCounts(this._part56c84Sql, failedWithinSeconds); }
}
