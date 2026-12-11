/** Part 5/6 members that the 8.3 callers call (carried from the part 5/6 donor), declared here so 8.3 stands on its own. */
import type { EntityTypeFilter } from '../schema-pack/entity-types.ts';
import type { AliasTarget } from '../engine-sql/alias-orphans.ts';
import type * as FactsCycleSql from '../engine-sql/facts-cycle.ts';
import type * as FilesOpsSql from '../engine-sql/files-ops.ts';
import type * as OpenTwinsSql from '../engine-sql/open-twins.ts';
import type * as DoctorSearchSql from '../engine-sql/doctor-search.ts';
import type * as DoctorPagesSql from '../engine-sql/doctor-pages.ts';
import type * as EntityIdentitiesSql from '../engine-sql/entity-identities.ts';
import type { RetiredChunkVectorRow } from '../engine-sql/segmented-writes.ts';
import type { TextMentionPageRow } from '../engine-sql/entity-reads.ts';

export interface Part56Carried83Members {
  countDatedMeetingPages(): Promise<number>;
  countEntityPages(filter: EntityTypeFilter, opts?: { sourceId?: string; excludeQuarantined?: boolean }): Promise<number>;
  entityFeatureCoverage(filter: EntityTypeFilter, feature: 'links' | 'timeline', opts?: { samplePercent?: number }): Promise<{ sampleSize: number; matched: number }>;
  /** Alias targets of `sourceIds` (every source when null) whose page is missing or soft-deleted, by source then slug in byte order (engine-sql/alias-orphans.ts). */
  listAliasTargets(sourceIds: readonly string[] | null): Promise<AliasTarget[]>;
  /** Up to two distinct live pages in another source that carry an exact email as a page alias (open-loop counterparty). */
  listEmailAliasPages(aliasNorm: string, sourceId: string): Promise<Array<{ slug: string; source_id: string }>>;
  /** The fence-owned rows of a page coordinate, by row number then id; `valid_from`, `valid_until` and `expired_at` are dates. */
  listFactsForPage(sourceId: string, slug: string): Promise<FactsCycleSql.PageFactRow[]>;
  /** `gbrain files verify`: every file by storage path, at most 1000. Reads files. */
  listFileRowsForVerify(): Promise<FilesOpsSql.FileRecord[]>;
  /** The open-twins scan: the twins of the changed pages some outside identity can read, by (source, slug), at most 50. Reads pages. */
  listOpenTwinRows(pages: ReadonlyArray<{ source_id: string; slug: string }>, outside: readonly OpenTwinsSql.OpenTwinReader[]): Promise<OpenTwinsSql.OpenTwinRow[]>;
  /** Every distinct (source, type) among live typed pages, in source then type order. */
  listPageTypePairs(): Promise<DoctorSearchSql.PageTypePair[]>;
  listQualifiedSymbolNames(sourceId: string, symbol: string, opts: { match: 'exact' | 'contains'; limit: number }): Promise<string[]>;
  /** The chunks among `chunkIds` written in one of `languages`, in id order (the code walk's mixed-language filter). */
  listSupportedChunkIds(chunkIds: readonly number[], languages: readonly string[]): Promise<number[]>;
  /** The languages of the served chunks of `sourceId` that define `qualified`, in byte order (the code walk's language gate). */
  listSymbolLanguages(sourceId: string, qualified: string): Promise<string[]>;
  /** Per candidate slug, each of `default` and `sourceId` with a live page at it (a null `source_id` row: neither), by slug then source (the multi_source_drift probe). */
  probeSlugSources(slugs: readonly string[], sourceId: string): Promise<DoctorPagesSql.SlugSourceRow[]>;
  /** At most two canonical members in another source of the live page's group (Gmail counterparty resolution). */
  readCanonicalTwin(sourceId: string, slug: string): Promise<EntityIdentitiesSql.CanonicalTwinRow[]>;
  /** `{ has_visual }` of the image page row at `slug` when it is sealed past the safe-chunk fence, else null (importImageFile). */
  readImageSealProbe(sourceId: string, slug: string): Promise<{ has_visual: boolean } | null>;
  /** The live page of a source holding the meeting (frontmatter `meeting_id`), lowest id first; null when none (SQL in engine-sql/meeting-pages.ts). */
  readMeetingPage(sourceId: string, meetingId: string): Promise<import('../engine-sql/meeting-pages.ts').MeetingPageRow | null>;
  /** The id of the page at this slug in this source, null when it has none. Reads pages. */
  readPageIdInSource(slug: string, sourceId: string): Promise<number | null>;
  /** A segmented write: the stored vectors in `column` of the visible chunks of `occurrences`, in chunk_index order, for reuse (engine-sql/segmented-writes.ts). */
  readRetiredChunkVectors(pageId: number, occurrences: readonly number[], column: string): Promise<RetiredChunkVectorRow[]>;
  /** The live pages at `slugs` in `sourceIds` with title, type, frontmatter and `COALESCE(effective_date, updated_at)` as `date` (the entity card's text mentions). */
  readTextMentionPages(sourceIds: readonly string[], slugs: readonly string[]): Promise<TextMentionPageRow[]>;
  /** The parent's records replaced and stamped now, in the caller's transaction; `null` deletes it with its paths. */
  writeOpCheckpointRecord(op: string, fingerprint: string, completedKeys: readonly unknown[] | null): Promise<void>;
}
