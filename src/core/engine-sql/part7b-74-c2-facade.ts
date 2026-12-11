/**
 * Part 7b (7.4, group c2): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import * as busy from './repair-busy.ts';
import * as c2 from './part7b-74-c2.ts';

export class Part7b74C2SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  /** Postgres only: runs a typed read under a preparer's read deadline, as the bounded view bounded master's raw statement. */
  declare private readonly preparationRead?: <T>(fn: (exec: SqlExecutor) => Promise<T>) => Promise<T>;
  protected get _part7b74c2Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  readRepairBusyRows(sourceId: string, incarnation: string, opts?: busy.RepairBusyOptions) {
    const run = (exec: SqlExecutor) => busy.readRepairBusyRows(unscopedExecutor(exec, 'persistence: repair busy rows read ran unscoped through executeRaw'), sourceId, incarnation, opts);
    return this.preparationRead ? this.preparationRead(run) : run(this._part7b74c2Sql);
  }
  readReindexSpendInputs(chunkerVersion: number, type: string | null) { return c2.readReindexSpendInputs(this._part7b74c2Sql, chunkerVersion, type); }
  listFactRowsByIds(sourceIds: readonly string[], ids: readonly number[]) { return c2.listFactRowsByIds(this._part7b74c2Sql, sourceIds, ids); }
}
