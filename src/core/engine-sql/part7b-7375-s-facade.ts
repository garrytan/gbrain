/** Part 7b (7.5 page scans): the SQL facade of group s, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import type { BrainEngine } from '../engine.ts';
import type { RawQuery } from './executor.ts';
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as s from './part7b-7375-s.ts';

export class Part7b7375PageScansSqlMembers extends Part7b7375Base {
  /**
   * Runs on the engine's own `executeRaw`, as master's `scanLegacyTwins` count did: doctor's managed_sync_convergence reaches it
   * through deadlineBoundEngine, which runs a member of its bound list with the wrapper as `this` (a getter would not see it).
   */
  countLiveFileBackedPages(sourceId: string, opts?: { nonBlank?: boolean }) {
    return s.countLiveFileBackedPages({ executeRaw: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => this.executeRaw<R>(sql, params) } as RawQuery, sourceId, opts);
  }
  listOriginTwinGroups(sourceId: string, limit: number) { return s.listOriginTwinGroups(this._part7bSql, sourceId, limit); }
  listSourceIncarnations(sourceIds: readonly string[]) { return s.listSourceIncarnations(this._part7bSql, sourceIds); }
  listLegacyOriginPairs(sourceId: string, prefix: string, limit: number) { return s.listLegacyOriginPairs(this._part7bSql, sourceId, prefix, limit); }
  countSegmentedOriginPages(sourceIds: readonly string[]) { return s.countSegmentedOriginPages(this._part7bSql, sourceIds); }
  listSegmentedSourcePageSlugs(sourceId: string) { return s.listSegmentedSourcePageSlugs(this._part7bSql, sourceId); }
  countUnfilledAttribution(table: s.AttributionTable, sourceIds: readonly string[]) { return s.countUnfilledAttribution(this._part7bSql, table, sourceIds); }
  listProvenAttributionTargets(table: s.AttributionTable, sourceIds: readonly string[]) { return s.listProvenAttributionTargets(this._part7bSql, table, sourceIds); }
  listFailedWriteRequests(sourceIds: readonly string[], query: s.FailedWriteQuery) { return s.listFailedWriteRequests(this._part7bSql, sourceIds, query); }
  listAccessReaderDrift(sourceIds: readonly string[], afterId: number) { return s.listAccessReaderDrift(this._part7bSql, sourceIds, afterId); }
}

export interface Part7b7375PageScansSqlMembers extends Pick<BrainEngine, 'executeRaw'> {}
