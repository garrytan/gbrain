/**
 * Part 5/6 members the 8.5 callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts installs them on
 * both SQL engines). Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { BrainEngine } from '../engine.ts';
import * as beliefLedger from './belief-ledger.ts';
import * as cycleReads from './cycle-reads.ts';

export class Part56Carried85SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c85Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part56c85Raw(): EngineRawRead { const exec = this._part56c85Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  /** The engine's `executeRaw`, for the carried SQL functions that take an engine; it runs on the engine's executor, in the caller's transaction. */
  private get _part56c85Engine(): Pick<BrainEngine, 'executeRaw'> { const exec = this._part56c85Sql; return { executeRaw: ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as BrainEngine['executeRaw'] }; }
  listOrphanLifetimes(sourceId: string, limit: number, deep: boolean) { return cycleReads.listOrphanLifetimes(this._part56c85Raw, sourceId, limit, deep); }
  readBeliefCoverageEvents(sourceId: string) { return beliefLedger.readBeliefCoverageEvents(this._part56c85Sql, sourceId); }
}
