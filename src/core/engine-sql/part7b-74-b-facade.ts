/**
 * Part 7b (7.4, group b): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import * as repair from './part7b-74-b.ts';
import type { FactTextRestore, LabelFactArgs, LabelFactCountArgs } from '../engine-members/part7b-74-b.ts';

export class Part7b74BSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  countLabelFacts(sourceIds: string[], cap: number, args: LabelFactCountArgs) { return deadlineRead(this, () => this._part7b74bSql, exec => repair.countLabelFacts(exec, sourceIds, cap, args)); }
  listLabelFactCandidates(sourceIds: string[], slug: string | null, args: LabelFactArgs) { return repair.listLabelFactCandidates(this._part7b74bSql, sourceIds, slug, args); }
  listSegmentedLabelPages(sourceIds: string[], args: Omit<LabelFactArgs, 'labelLine'>) { return repair.listSegmentedLabelPages(this._part7b74bSql, sourceIds, args); }
  hasActiveAuditMarker(sourceId: string, slug: string, sources: readonly string[]) { return repair.hasActiveAuditMarker(this._part7b74bSql, sourceId, slug, sources); }
  listRedactedFactCandidates(sourceIds: readonly string[], ids: readonly number[] | null) { return repair.listRedactedFactCandidates(this._part7b74bSql, sourceIds, ids); }
  restoreRedactedFactTexts(sourceId: string, restores: readonly FactTextRestore[], marker: string) { return repair.restoreRedactedFactTexts(this._part7b74bSql, sourceId, restores, marker); }
  listProjectedFenceRows(sourceId: string, slug: string, rowNums: readonly number[], texts: readonly string[]) { return repair.listProjectedFenceRows(this._part7b74bSql, sourceId, slug, rowNums, texts); }
  listUnexpiredFactIds(ids: readonly number[]) { return repair.listUnexpiredFactIds(this._part7b74bSql, ids); }
  lockFactRows(sourceId: string, ids: readonly number[]) { return repair.lockFactRows(this._part7b74bSql, sourceId, ids); }
  expireFactWithNote(sourceId: string, id: number, note: string) { return repair.expireFactWithNote(this._part7b74bSql, sourceId, id, note); }
  expirePageFactsBySource(sourceId: string, slug: string, sources: readonly string[]) { return repair.expirePageFactsBySource(this._part7b74bSql, sourceId, slug, sources); }
  readMaxFactRowNum(sourceId: string, slug: string) { return repair.readMaxFactRowNum(this._part7b74bSql, sourceId, slug); }
}
