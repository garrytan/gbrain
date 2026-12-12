/**
 * Part 5/6 members the 8.5 wake, token and job callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts
 * installs them on both SQL engines). Each member runs the statement its caller ran on master, through the engine's
 * executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { BrainEngine } from '../engine.ts';
import * as accessTokens from './access-tokens.ts';
import * as jobs from './jobs.ts';
import * as jobsWake from './jobs-wake.ts';

export class Part56Carried85bSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c85bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** The engine's `executeRaw`, for the SQL functions that take an engine; it runs on the engine's executor, in the caller's transaction. */
  private get _part56c85bEngine(): Pick<BrainEngine, 'executeRaw'> { const exec = this._part56c85bSql; return { executeRaw: ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as BrainEngine['executeRaw'] }; }
  addWakeCron(name: string) { return jobsWake.addWakeCron(this._part56c85bEngine, name); }
  countWakeWatches() { return jobsWake.countWakeWatches(this._part56c85bEngine); }
  findActiveAccessTokens(target: string) { return accessTokens.findActiveAccessTokens(this._part56c85bEngine, target); }
  getJob(id: number) { return jobs.getJob(this._part56c85bEngine, id); }
  hasWakeCron(name: string) { return jobsWake.hasWakeCron(this._part56c85bEngine, name); }
  listWakeCrons() { return jobsWake.listWakeCrons(this._part56c85bEngine); }
  recordWakeCronRun(run: { name: string; status: string; finishedAt: string | null }) { return jobsWake.recordWakeCronRun(this._part56c85bEngine, run); }
  removeWakeCron(name: string) { return jobsWake.removeWakeCron(this._part56c85bEngine, name); }
  setAccessTokenMinTrust(id: string, tier: string | null) { return accessTokens.setAccessTokenMinTrust(this._part56c85bEngine, id, tier); }
}
