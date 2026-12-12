/**
 * Part 7b (7.4, group a1): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as sql from './part7b-74-a1.ts';

/** The executor as master's `db.executeRaw`; bound through a wrapper so the generic `<R>` survives. */
const rawOf = (exec: SqlExecutor): EngineRawRead => (<R = Record<string, unknown>>(text: string, params?: unknown[]) => exec.executeRaw<R>(text, params)) as EngineRawRead;

export class Part7b74A1SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74a1Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  listSessionFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null) { return deadlineRead(this, () => this._part7b74a1Sql, exec => sql.listSessionFactsForClassification(rawOf(exec), sourceIds, lanes, ids)); }
  listSessionFactTwins(ids: number[], lanes: string[]) { return deadlineRead(this, () => this._part7b74a1Sql, exec => sql.listSessionFactTwins(rawOf(exec), ids, lanes)); }
  listAgentSessionTakeCandidates(sourceIds: string[], ids: number[] | null, noteMark: string) { return sql.listAgentSessionTakeCandidates(rawOf(this._part7b74a1Sql), sourceIds, ids, noteMark); }
  listSettledSessionFacts(sourceId: string, ids: number[]) { return sql.listSettledSessionFacts(rawOf(this._part7b74a1Sql), sourceId, ids); }
  listFenceRewriteRows(sourceId: string, ids: number[]) { return sql.listFenceRewriteRows(rawOf(this._part7b74a1Sql), sourceId, ids); }
  listOtherAttributedFactIds(sourceId: string, ids: number[]) { return sql.listOtherAttributedFactIds(rawOf(this._part7b74a1Sql), sourceId, ids); }
  listInactiveTakeIds(ids: number[]) { return sql.listInactiveTakeIds(rawOf(this._part7b74a1Sql), ids); }
  listExpiredFactIds(sourceId: string, ids: number[]) { return sql.listExpiredFactIds(rawOf(this._part7b74a1Sql), sourceId, ids); }
  listCapturedFactsForClassification(sourceIds: string[], lanes: string[], ids: number[] | null) { return deadlineRead(this, () => this._part7b74a1Sql, exec => sql.listCapturedFactsForClassification(rawOf(exec), sourceIds, lanes, ids)); }
  listPagelessEntityFacts(sourceIds: string[]) { return sql.listPagelessEntityFacts(rawOf(this._part7b74a1Sql), sourceIds); }
  readEntityRehomeState(sourceId: string, from: string, to: string) { return sql.readEntityRehomeState(rawOf(this._part7b74a1Sql), sourceId, from, to); }
  readRepairBrainId() { return sql.readRepairBrainId(rawOf(this._part7b74a1Sql)); }
}
