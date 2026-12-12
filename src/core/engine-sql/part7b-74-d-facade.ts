/**
 * Part 7b (7.4, group d): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { refuseAborted } from './abort-aware.ts';
import { deadlineRead } from './deadline-read.ts';
import { deleteOrphanedFenceHoldRow } from './fence-holds.ts';
import * as repair from './part7b-74-d.ts';
import type { OrphanedFenceHoldKey, UnwithdrawnFactRestore } from '../engine-members/part7b-74-d.ts';

export class Part7b74DSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74dSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  listSegmentedPageSlugs(pages: ReadonlyArray<readonly [string, string]>) { return repair.listSegmentedPageSlugs(this._part7b74dSql, pages); }
  listLivePageIdsBySlugs(sourceIds: readonly string[], slugs: readonly string[]) { return repair.listLivePageIdsBySlugs(this._part7b74dSql, sourceIds, slugs); }
  listLiveSlugSources(slug: string, sourceIds: readonly string[]) { return repair.listLiveSlugSources(this._part7b74dSql, slug, sourceIds); }
  listRetainedVersionBodies(pageId: number, limit: number) { return repair.listRetainedVersionBodies(this._part7b74dSql, pageId, limit); }
  readPageSourcePath(sourceId: string, slug: string) { return repair.readPageSourcePath(this._part7b74dSql, sourceId, slug); }
  readPageInlineBody(pageId: number) { return deadlineRead(this, () => this._part7b74dSql, exec => repair.readPageInlineBody(exec, pageId)); }
  restoreUnwithdrawnFact(restore: UnwithdrawnFactRestore) { return repair.restoreUnwithdrawnFact(this._part7b74dSql, restore); }
  deleteOrphanedFenceHoldRow(row: OrphanedFenceHoldKey) {
    const sql = this._part7b74dSql;
    return deleteOrphanedFenceHoldRow(((text: string, params?: unknown[]) => sql.executeRaw(text, params)) as EngineRawRead, row);
  }
}
