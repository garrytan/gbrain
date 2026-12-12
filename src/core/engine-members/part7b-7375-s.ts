/** Part 7b (7.5 page scans): the BrainEngine members of group s. */
import type { AttributionTable, FailedWriteQuery, FailedWriteRow, LegacyOriginPair, OriginTwinGroupRow, PageRef } from '../engine-sql/part7b-7375-s.ts';

export interface Part7b7375PageScansMembers {
  /** The live pages of `sourceId` recording an origin; `nonBlank` counts only a non-blank one (repair origin-twins, legacy-twins). */
  countLiveFileBackedPages(sourceId: string, opts?: { nonBlank?: boolean }): Promise<number>;
  /** The origins two or more live pages of the source record, by origin, at most `limit` (repair origin-twins). */
  listOriginTwinGroups(sourceId: string, limit: number): Promise<OriginTwinGroupRow[]>;
  /** The (id, incarnation) of each named source that exists, by id: the sources a repair preview hash binds (part 5.8 member pulled into 7b). */
  listSourceIncarnations(sourceIds: readonly string[]): Promise<Array<{ id: string; incarnation: string }>>;
  /** Each live page recording `prefix` plus another live page's origin, at most `limit`, in no set order (repair origin-twins). */
  listLegacyOriginPairs(sourceId: string, prefix: string, limit: number): Promise<LegacyOriginPair[]>;
  /** How many live file-backed pages of `sourceIds` store their body in segments (repair frontmatter). */
  countSegmentedOriginPages(sourceIds: readonly string[]): Promise<number>;
  /** The slugs of the source's live segmented pages, by slug (repair segmented-mirror, duplicate-facts). */
  listSegmentedSourcePageSlugs(sourceId: string): Promise<string[]>;
  /** How many `table` rows of `sourceIds` have no write attribution (repair attribution-backfill). */
  countUnfilledAttribution(table: AttributionTable, sourceIds: readonly string[]): Promise<number>;
  /** The ids of the unattributed `table` rows of `sourceIds` that exactly one committed request proves, ascending (repair attribution-backfill). */
  listProvenAttributionTargets(table: AttributionTable, sourceIds: readonly string[]): Promise<number[]>;
  /** The refused requests of `sourceIds` the failed-writes preview lists, by sequence (repair failed-writes). */
  listFailedWriteRequests(sourceIds: readonly string[], query: FailedWriteQuery): Promise<FailedWriteRow[]>;
  /** Pages of `sourceIds` after id `afterId` whose stored readers differ from the readers their frontmatter names, by id (repair access). */
  listAccessReaderDrift(sourceIds: readonly string[], afterId: number): Promise<PageRef[]>;
}
