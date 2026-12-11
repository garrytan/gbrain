/**
 * Part 7b (7.4, group a1): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as sql from './part7b-74-a1.ts';

export class Part7b74A1SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74a1Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** The executor as master's `db.executeRaw`; bound through a wrapper so the generic `<R>` survives. */
  private get part7b74a1Raw(): EngineRawRead {
    const exec = this._part7b74a1Sql;
    return (<R = Record<string, unknown>>(text: string, params?: unknown[]) => exec.executeRaw<R>(text, params)) as EngineRawRead;
  }
  listSessionFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null) { return sql.listSessionFactsForClassification(this.part7b74a1Raw, sourceIds, lanes, ids); }
  listSessionFactTwins(ids: number[], lanes: string[]) { return sql.listSessionFactTwins(this.part7b74a1Raw, ids, lanes); }
  listAgentSessionTakeCandidates(sourceIds: string[], ids: number[] | null, noteMark: string) { return sql.listAgentSessionTakeCandidates(this.part7b74a1Raw, sourceIds, ids, noteMark); }
  listSettledSessionFacts(sourceId: string, ids: number[]) { return sql.listSettledSessionFacts(this.part7b74a1Raw, sourceId, ids); }
  listFenceRewriteRows(sourceId: string, ids: number[]) { return sql.listFenceRewriteRows(this.part7b74a1Raw, sourceId, ids); }
  listOtherAttributedFactIds(sourceId: string, ids: number[]) { return sql.listOtherAttributedFactIds(this.part7b74a1Raw, sourceId, ids); }
  listInactiveTakeIds(ids: number[]) { return sql.listInactiveTakeIds(this.part7b74a1Raw, ids); }
  listExpiredFactIds(sourceId: string, ids: number[]) { return sql.listExpiredFactIds(this.part7b74a1Raw, sourceId, ids); }
  listCapturedFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null) { return sql.listCapturedFactsForClassification(this.part7b74a1Raw, sourceIds, lanes, ids); }
  listPagelessEntityFacts(sourceIds: string[]) { return sql.listPagelessEntityFacts(this.part7b74a1Raw, sourceIds); }
  readEntityRehomeState(sourceId: string, from: string, to: string) { return sql.readEntityRehomeState(this.part7b74a1Raw, sourceId, from, to); }
  readRepairBrainId() { return sql.readRepairBrainId(this.part7b74a1Raw); }
}
