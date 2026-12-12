/**
 * Part 8 (8.4): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';

export class Part884SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part884Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  hasFactWithdrawalForSubject(sourceId: string, subject: string) { return trustWithdrawals.hasFactWithdrawalForSubject(unscopedExecutor(this._part884Sql, 'trust: the withdrawal ledger read ran through executeRaw unscoped'), sourceId, subject); }
}
