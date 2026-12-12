/**
 * Part 8 (8.2): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as contradictionsCycle from './contradictions-cycle.ts';
import * as memoryMutationReads from './memory-mutation-reads.ts';
import type { ForgetTargetSpec, LinkedFactCopiesSpec, OwnerReachSpec } from '../engine.ts';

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
}
