/**
 * Part 7b (7.4, group c1): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import type { GenerationRepairFilter } from './generation-repair.ts';
import * as c1 from './part7b-74-c1.ts';

export class Part7b74C1SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74c1Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  readGenerationItemsByIds(generationIds: readonly number[]) { return c1.readGenerationItemsByIds(this._part7b74c1Sql, generationIds); }
  listUnmatchedGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter) { return c1.listUnmatchedGenerationRows(this._part7b74c1Sql, sourceIds, kind, filter); }
  listRestorableGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter) { return c1.listRestorableGenerationRows(this._part7b74c1Sql, sourceIds, kind, filter); }
  readHeldGenerationProposal(id: number) { return c1.readHeldGenerationProposal(this._part7b74c1Sql, id); }
  readLastFinishedJobAt(name: typeof c1.MAINTENANCE_JOB) { return deadlineRead(this, () => this._part7b74c1Sql, exec => c1.readLastFinishedJobAt(exec, name)); }
  readOldestSyncHoldAt(code: c1.SyncHoldCode, sourceIds: readonly string[]) { return c1.readOldestSyncHoldAt(this._part7b74c1Sql, code, sourceIds); }
}
