/**
 * Part 8 (8.5): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as beliefLedger from './belief-ledger.ts';

export class Part885SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part885Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  mintBeliefLifetime(mint: beliefLedger.BeliefLifetimeMint) { return beliefLedger.mintBeliefLifetime(this._part885Sql, mint); }
}
