/** Part 8 (8.3 managed sync, sources and topology): the BrainEngine members this area adds. */
import type * as FilesOpsSql from '../engine-sql/files-ops.ts';
import type * as GitGapCensusSql from '../engine-sql/git-gap-census.ts';
import type { OwnedContentRow } from '../engine-sql/doctor-sources.ts';
import type { SourcePathPageRow } from '../engine-sql/sources.ts';
import type { SourcePathRow } from '../engine-sql/sources.ts';
import type { HeadBlockerReadOpts, HeadBlockerRow } from '../engine-sql/head-blocker.ts';
import type { PlainSyncSourceRow } from '../engine-sql/sources.ts';
import type { RecoveringHeadRow } from '../engine-sql/head-blocker.ts';
import type { SourcesNotReadableOpts } from '../engine-sql/sources.ts';

export interface Part883Members {
  /** Adds one to the source's purge epoch and returns the new value as stored, or null for an unknown source (engine-sql/sources.ts). */
  advanceSourcePurgeEpoch(sourceId: string): Promise<string | number | null>;
  /** Gives the files row at this storage path to a source and page. Writes files. */
  claimFilePage(storagePath: string, sourceId: string, pageId: number): Promise<void>;
  /** file_register: how many rows at this storage path differ from the page, filename, source or page id. Reads files. */
  countFilesRegisteredElsewhere(identity: FilesOpsSql.RegisteredFileIdentity): Promise<number>;
  /** The source's fenced facts on the pages at `slugs`. */
  countGitGapFactsOnPages(sourceId: string, slugs: readonly string[]): Promise<number>;
  /** The source's live pages. With includeRederiveHidden, the same snapshot returns visible and hidden counts. */
  countGitGapLivePages(sourceId: string): Promise<number>;
  countGitGapLivePages(sourceId: string, opts: GitGapCensusSql.GitGapLiveCountOptions): Promise<GitGapCensusSql.GitGapLiveCount>;
  /** The timeline rows of the pages `pageIds`. */
  countGitGapTimelineOnPages(pageIds: readonly number[]): Promise<number>;
  /** The source's fenced facts on a live page that is not one of `pageIds`. */
  countGitGapUnreadFacts(sourceId: string, pageIds: readonly string[]): Promise<number>;
  /** How many takes the brain holds. */
  countTakes(): Promise<number>;
  /** file_register: how many files rows at this storage path the caller cannot read. Reads files and pages. */
  countUnreadableFilesAt(storagePath: string, excludePrivate: boolean): Promise<number>;
  // The files commands' and file operations' statements (engine-sql/files-ops.ts).
  /** Whether a files row already holds this hash at this storage path (`gbrain files upload` and `sync` skip it). Reads files. */
  hasFileWithHash(contentHash: string, storagePath: string): Promise<boolean>;
  /** The same store with the pairs spread into two lists (a fact purge's receipt hits). */
  insertReasonPurgeTombstones(sourceId: string, commits: string[], paths: string[]): Promise<number>;
  /** The `limit` most recently updated live pages of the source, newest first. */
  listGitGapNewestPages(sourceId: string, limit: number): Promise<Array<{ id: string; updated_at: string }>>;
  /** Active owned content sources with their receipt and owner binding (engine-sql/owned-content.ts). */
  listOwnedContentRows(sourceIds: readonly string[] | null, inheritsPersistence: boolean): Promise<OwnedContentRow[]>;
  /** file_verify: the storage paths and pages the caller can read, for one page or every page, at most 100. Reads files and pages. */
  listReadableFilePaths(slug: string | undefined, excludePrivate: boolean): Promise<Array<{ storage_path: string; page_slug: string | null }>>;
  /** file_list: the files of one page (or every page) the caller can read, at most 100; `excludePrivate` hides files attached to a private page. Reads files and pages. */
  listReadableFileRows(slug: string | undefined, excludePrivate: boolean): Promise<FilesOpsSql.FileRecord[]>;
  /** The live pages of one source that have a source_path, in no set order (engine-sql/sources.ts). */
  listSourcePathPages(sourceId: string): Promise<SourcePathPageRow[]>;
  /** Every source with a local path as `{ id, local_path }` (the API-backed `sources add` overlap check). */
  listSourcePathRows(): Promise<SourcePathRow[]>;
  /** Makes the open transaction a REPEATABLE READ READ ONLY census snapshot. */
  markTransactionReadOnly(): Promise<void>;
  /** The source, page id and hash of the files row at this storage path, null when none is stored. Reads files. */
  readFileOwner(storagePath: string): Promise<FilesOpsSql.FileOwnerRow | null>;
  /** `default` when it exists, else the lowest source id in byte order, else null (engine-sql/sources.ts). */
  readFirstSourceId(): Promise<string | null>;
  /** One batch of the source's live pages by id, with the census key fields and the privacy part's verdict. */
  readGitGapPageBatch(sourceId: string, batch: GitGapCensusSql.GitGapBatch): Promise<GitGapCensusSql.GitGapPageRow[]>;
  /** The Git-gap census reads (commands/sources-git-gap.ts; engine-sql/git-gap-census.ts). The source's checkout root and incarnation. */
  readGitGapSourceRow(sourceId: string): Promise<GitGapCensusSql.GitGapSourceRow | null>;
  /** The census's source-wide rows with no Git home, hold codes and parked effect targets, each list by byte order. */
  readGitGapSourceRows(sourceId: string, derivedLinkSources: readonly string[], holdOp: string): Promise<GitGapCensusSql.GitGapSourceRows>;
  /** Head-blocker probe rows (engine-sql/head-blocker.ts): for each queued request in `ids`, whether a consumer on `hostId` may claim it and the facts naming why not. */
  readHeadBlockerRows(ids: readonly string[], hostId: string | null, opts?: HeadBlockerReadOpts): Promise<HeadBlockerRow[]>;
  /** The registered path, last commit and config of a source that is not archived, or null (plain-directory sync). */
  readPlainSyncSource(sourceId: string): Promise<PlainSyncSourceRow | null>;
  /** file_url: the stored path, type and size of the file at this path when the caller can read it, else null. Reads files and pages. */
  readReadableFileForUrl(storagePath: string, excludePrivate: boolean): Promise<FilesOpsSql.FileRecord | null>;
  /** file_verify: the size and hash of the file at this path when the caller can read it, else null. Reads files and pages. */
  readReadableFileForVerify(storagePath: string, excludePrivate: boolean): Promise<{ size_bytes: unknown; content_hash: string } | null>;
  /** file_register: the id of the page at this slug in this source when the caller can read it, undefined when it cannot or none exists. Reads pages. */
  readReadablePageId(slug: string, sourceId: string, excludePrivate: boolean): Promise<number | undefined>;
  /** A recovering head's recovery record and its worktree's owner host, or null when it has no recovery record or no worktree. */
  readRecoveringHeadRow(id: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RecoveringHeadRow | null>;
  /** A source's checkout path for `gbrain files verify`, null when it has none or the source is unknown. Reads sources. */
  readSourceLocalPathForVerify(sourceId: string): Promise<string | null>;
  /** An unscoped remote read's `sources_not_readable` test: nothing visible in `readable`, pages elsewhere (engine-sql/sources.ts). */
  readSourcesNotReadable(readable: readonly string[], opts: SourcesNotReadableOpts): Promise<boolean>;
  /** file_register: records the row, or refreshes it when the same identity holds the path; false when another holds it (nothing written). Writes files. */
  registerFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string; page_id: number | null }, metadata: FilesOpsSql.FileMetadata): Promise<boolean>;
  /** Whether a source with this id exists. Reads sources. */
  sourceIdExists(sourceId: string): Promise<boolean>;
  /** The files write of `gbrain files upload` (standard and smart): inserts the row, or on the same storage path takes the new hash, size and type and merges the metadata. Writes files. */
  upsertCliFileRow(row: FilesOpsSql.FileRowScalars, metadata: FilesOpsSql.FileMetadata): Promise<void>;
  /** The files write of the file_upload operation: a conflict keeps the row's source and page when the new row names no page. Writes files. */
  upsertOpFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string; page_id: number | null }, metadata: FilesOpsSql.FileMetadata): Promise<void>;
  /** The files write of the git lane of `gbrain files upload`: the same upsert naming the source. Writes files. */
  upsertRawFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string }, metadata: FilesOpsSql.FileMetadata): Promise<void>;
  /** The files write of `gbrain files sync`: the same upsert as `upsertCliFileRow`. Writes files. */
  upsertSyncFileRow(row: FilesOpsSql.FileRowScalars, metadata: FilesOpsSql.FileMetadata): Promise<void>;
  /** Writes an unmanaged connector's cursor row, keeping its last run when `record` has no `last_run` key (SQL in engine-sql/connector-db-cursor.ts). */
  writeConnectorDbCursor(key: string, record: readonly unknown[]): Promise<void>;
  /** The 0-change sync heartbeat: `last_sync_at` = now, the commit anchor untouched. An unknown source changes nothing. */
  writeSourceSyncHeartbeat(sourceId: string): Promise<void>;
}
