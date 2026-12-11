/**
 * Part 8 (8.3): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as connectorDbCursor from './connector-db-cursor.ts';
import * as doctorSources from './doctor-sources.ts';
import * as filesOps from './files-ops.ts';
import * as gitGapCensus from './git-gap-census.ts';
import * as headBlocker from './head-blocker.ts';
import * as sources from './sources.ts';
import * as takesReads from './takes-reads.ts';
import type * as FilesOpsSql from './files-ops.ts';
import type * as GitGapCensusSql from './git-gap-census.ts';
import type { HeadBlockerReadOpts } from './head-blocker.ts';
import type { SourcesNotReadableOpts } from './sources.ts';

export class Part883SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  /** The engine's own writeReasonPurgeTombstones (engine-members/track2-repair.ts), which insertReasonPurgeTombstones spreads two lists into. */
  declare readonly writeReasonPurgeTombstones: (sourceId: string, pairs: readonly { commit_sha: string; path: string }[]) => Promise<number>;
  private get _part883Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part883Raw(): EngineRawRead { const exec = this._part883Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  advanceSourcePurgeEpoch(sourceId: string) { return sources.advanceSourcePurgeEpoch(this._part883Sql, sourceId); }
  claimFilePage(storagePath: string, sourceId: string, pageId: number) { return filesOps.claimFilePage(this._part883Raw, storagePath, sourceId, pageId); }
  countFilesRegisteredElsewhere(identity: FilesOpsSql.RegisteredFileIdentity) { return filesOps.countFilesRegisteredElsewhere(this._part883Raw, identity); }
  countGitGapFactsOnPages(sourceId: string, slugs: readonly string[]) { return gitGapCensus.countGitGapFactsOnPages(this._part883Sql, sourceId, slugs); }
  countGitGapLivePages(sourceId: string): Promise<number>;
  countGitGapLivePages(sourceId: string, opts: GitGapCensusSql.GitGapLiveCountOptions): Promise<GitGapCensusSql.GitGapLiveCount>;
  countGitGapLivePages(sourceId: string, opts?: GitGapCensusSql.GitGapLiveCountOptions) { return opts ? gitGapCensus.countGitGapLivePages(this._part883Sql, sourceId, opts) : gitGapCensus.countGitGapLivePages(this._part883Sql, sourceId); }
  countGitGapTimelineOnPages(pageIds: readonly number[]) { return gitGapCensus.countGitGapTimelineOnPages(this._part883Sql, pageIds); }
  countGitGapUnreadFacts(sourceId: string, pageIds: readonly string[]) { return gitGapCensus.countGitGapUnreadFacts(this._part883Sql, sourceId, pageIds); }
  countTakes() { return takesReads.countTakes(this._part883Sql); }
  countUnreadableFilesAt(storagePath: string, excludePrivate: boolean) { return filesOps.countUnreadableFilesAt(this._part883Raw, storagePath, excludePrivate); }
  hasFileWithHash(contentHash: string, storagePath: string) { return filesOps.hasFileWithHash(this._part883Raw, contentHash, storagePath); }
  insertReasonPurgeTombstones(sourceId: string, commits: string[], paths: string[]) { return this.writeReasonPurgeTombstones(sourceId, commits.map((commit_sha, i) => ({ commit_sha, path: paths[i]! }))); }
  listGitGapNewestPages(sourceId: string, limit: number) { return gitGapCensus.listGitGapNewestPages(this._part883Sql, sourceId, limit); }
  listOwnedContentRows(sourceIds: readonly string[] | null, inheritsPersistence: boolean) { return doctorSources.listOwnedContentRows(this._part883Raw, sourceIds, inheritsPersistence); }
  listReadableFilePaths(slug: string | undefined, excludePrivate: boolean) { return filesOps.listReadableFilePaths(this._part883Raw, slug, excludePrivate); }
  listReadableFileRows(slug: string | undefined, excludePrivate: boolean) { return filesOps.listReadableFileRows(this._part883Raw, slug, excludePrivate); }
  listSourcePathPages(sourceId: string) { return sources.listSourcePathPages(unscopedExecutor(this._part883Sql, 'sources: full sync read it unscoped through executeRaw'), sourceId); }
  listSourcePathRows() { return sources.listSourcePathRows(unscopedExecutor(this._part883Sql, 'sources: sources add read it unscoped through executeRaw')); }
  markTransactionReadOnly() { return gitGapCensus.markTransactionReadOnly(this._part883Sql); }
  readFileOwner(storagePath: string) { return filesOps.readFileOwner(this._part883Raw, storagePath); }
  readFirstSourceId() { return sources.readFirstSourceId(unscopedExecutor(this._part883Sql, 'sources: doctor origin_twins read it unscoped through executeRaw')); }
  readGitGapPageBatch(sourceId: string, batch: GitGapCensusSql.GitGapBatch) { return gitGapCensus.readGitGapPageBatch(this._part883Sql, sourceId, batch); }
  readGitGapSourceRow(sourceId: string) { return gitGapCensus.readGitGapSourceRow(this._part883Sql, sourceId); }
  readGitGapSourceRows(sourceId: string, derivedLinkSources: readonly string[], holdOp: string) { return gitGapCensus.readGitGapSourceRows(this._part883Sql, sourceId, derivedLinkSources, holdOp); }
  readHeadBlockerRows(ids: readonly string[], hostId: string | null, opts?: HeadBlockerReadOpts) { return headBlocker.readHeadBlockerRows(this._part883Sql, ids, hostId, opts); }
  readPlainSyncSource(sourceId: string) { return sources.readPlainSyncSource(unscopedExecutor(this._part883Sql, 'sources: plain-directory sync read it unscoped through executeRaw'), sourceId); }
  readReadableFileForUrl(storagePath: string, excludePrivate: boolean) { return filesOps.readReadableFileForUrl(this._part883Raw, storagePath, excludePrivate); }
  readReadableFileForVerify(storagePath: string, excludePrivate: boolean) { return filesOps.readReadableFileForVerify(this._part883Raw, storagePath, excludePrivate); }
  readReadablePageId(slug: string, sourceId: string, excludePrivate: boolean) { return filesOps.readReadablePageId(this._part883Raw, slug, sourceId, excludePrivate); }
  readRecoveringHeadRow(id: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) { return headBlocker.readRecoveringHeadRow(this._part883Sql, id, opts); }
  readSourceLocalPathForVerify(sourceId: string) { return filesOps.readSourceLocalPathForVerify(this._part883Raw, sourceId); }
  readSourcesNotReadable(readable: readonly string[], opts: SourcesNotReadableOpts) { return sources.readSourcesNotReadable(unscopedExecutor(this._part883Sql, 'sources: unscoped remote reads checked other sources through executeRaw'), readable, opts); }
  registerFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string; page_id: number | null }, metadata: FilesOpsSql.FileMetadata) { return filesOps.registerFileRow(this._part883Raw, row, metadata); }
  sourceIdExists(sourceId: string) { return filesOps.sourceIdExists(this._part883Raw, sourceId); }
  upsertCliFileRow(row: FilesOpsSql.FileRowScalars, metadata: FilesOpsSql.FileMetadata) { return filesOps.upsertCliFileRow(this._part883Raw, row, metadata); }
  upsertOpFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string; page_id: number | null }, metadata: FilesOpsSql.FileMetadata) { return filesOps.upsertOpFileRow(this._part883Raw, row, metadata); }
  upsertRawFileRow(row: FilesOpsSql.FileRowScalars & { source_id: string }, metadata: FilesOpsSql.FileMetadata) { return filesOps.upsertRawFileRow(this._part883Raw, row, metadata); }
  upsertSyncFileRow(row: FilesOpsSql.FileRowScalars, metadata: FilesOpsSql.FileMetadata) { return filesOps.upsertSyncFileRow(this._part883Raw, row, metadata); }
  writeConnectorDbCursor(key: string, record: readonly unknown[]) { return connectorDbCursor.writeConnectorDbCursor(this._part883Sql, key, record); }
  writeSourceSyncHeartbeat(sourceId: string) { return sources.writeSourceSyncHeartbeat(this._part883Sql, sourceId); }
}
