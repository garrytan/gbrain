/** Part 7b (7.5 page scans): the SQL facade of group s, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as s from './part7b-7375-s.ts';

export class Part7b7375PageScansSqlMembers extends Part7b7375Base {
  countLiveFileBackedPages(sourceId: string, opts?: { nonBlank?: boolean }) { return s.countLiveFileBackedPages(this._part7bSql, sourceId, opts); }
  listOriginTwinGroups(sourceId: string, limit: number) { return s.listOriginTwinGroups(this._part7bSql, sourceId, limit); }
  listLegacyOriginPairs(sourceId: string, prefix: string, limit: number) { return s.listLegacyOriginPairs(this._part7bSql, sourceId, prefix, limit); }
  countSegmentedOriginPages(sourceIds: readonly string[]) { return s.countSegmentedOriginPages(this._part7bSql, sourceIds); }
  listSegmentedPageSlugs(sourceId: string) { return s.listSegmentedPageSlugs(this._part7bSql, sourceId); }
  countUnfilledAttribution(table: s.AttributionTable, sourceIds: readonly string[]) { return s.countUnfilledAttribution(this._part7bSql, table, sourceIds); }
  listProvenAttributionTargets(table: s.AttributionTable, sourceIds: readonly string[]) { return s.listProvenAttributionTargets(this._part7bSql, table, sourceIds); }
  listFailedWriteRequests(sourceIds: readonly string[], query: s.FailedWriteQuery) { return s.listFailedWriteRequests(this._part7bSql, sourceIds, query); }
  listAccessReaderDrift(sourceIds: readonly string[], afterId: number) { return s.listAccessReaderDrift(this._part7bSql, sourceIds, afterId); }
}
