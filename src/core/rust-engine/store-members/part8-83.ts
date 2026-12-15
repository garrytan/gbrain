/**
 * Part 8 (8.3 managed sync, sources and topology): the Rust store adapters for the members in engine-members/part8-83.ts.
 * The statements are the ones in the engine-sql modules the members run on the SQL engines; each adapter answers from the
 * store's records (rust/docs/store/). Export only BrainEngine members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine, SourceRecordRow } from '../../engine.ts';
import { writeReasonPurgeTombstones } from './track2-repair.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storeNativeCached, storePagePolicy, storePageTextPolicy } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';
import type { GitGapBatch, GitGapLiveCount, GitGapLiveCountOptions, GitGapPageRow, GitGapSourceRow, GitGapSourceRows } from '../../engine-sql/git-gap-census.ts';
import { privacyAliasSql, privacyPartSql, privatePagesFilterFragment, remoteReadFloorSql } from '../../search/private-visibility.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { mapSettingsError, mapStoreError } from '../store-errors.ts';
import type { HeadBlockerRow, RecoveringHeadRow } from '../../engine-sql/head-blocker.ts';
import type { LocalPathSourceRow, PlainSyncSourceRow, SourcePathPageRow, SourcesNotReadableOpts, SourcePathRow } from '../../engine-sql/sources.ts';
import type { OwnedContentRow } from '../../engine-sql/doctor-sources.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';
import { readBrainMode } from './writer-release.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

type Row = Record<string, unknown>;

/** A bind value PGLite's `executeRawJsonb` takes (`assertSqlValue`), as the store takes it: text, a number or null. */
function scalar(member: string, name: string, value: unknown): string | number | null {
  if (value === null || typeof value === 'string' || typeof value === 'number') {
    if (typeof value === 'string' && value.includes('\0')) refuseMember(member, `${name} with a NUL byte`);
    return value;
  }
  return refuseMember(member, `${name} that is not text, a number or null`);
}

function metadataText(member: string, metadata: unknown): string {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) refuseMember(member, 'metadata that is not an object');
  return JSON.stringify(metadata);
}

/** The `FileSpec` of a write: the row's scalars (and its source and page, when it has them) and the metadata text. */
function fileSpec(member: string, scalars: object, metadata: unknown, withSource: boolean, withPage: boolean): Row {
  const row = scalars as Row;
  const out: Row = {
    page_slug: scalar(member, 'page_slug', row.page_slug), filename: scalar(member, 'filename', row.filename),
    storage_path: scalar(member, 'storage_path', row.storage_path), mime_type: scalar(member, 'mime_type', row.mime_type),
    size_bytes: scalar(member, 'size_bytes', row.size_bytes), content_hash: scalar(member, 'content_hash', row.content_hash),
    metadata: metadataText(member, metadata),
  };
  if (withSource) out.source_id = scalar(member, 'source_id', row.source_id);
  if (withPage) out.page_id = scalar(member, 'page_id', row.page_id);
  return out;
}

function text(member: string, name: string, value: string): string {
  if (value.includes('\0')) refuseMember(member, `${name} with a NUL byte`);
  return value;
}

/** The store policy of a readable read, null when it hides nothing. */
async function policy(brain: StoreBrain, member: string, excludePrivate: boolean): Promise<unknown> {
  const readers = await storePagePolicy(brain, member, excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, readers);
  return readers ?? null;
}

export const hasFileWithHash: Member<'hasFileWithHash'> = (brain, contentHash, storagePath) =>
  storeCall({ member: 'hasFileWithHash' }, () => brain.hasFileWithHash(text('hasFileWithHash', 'content hash', contentHash), text('hasFileWithHash', 'storage path', storagePath)));

export const upsertCliFileRow: Member<'upsertCliFileRow'> = async (brain, row, metadata) => {
  await storeCall({ member: 'upsertCliFileRow' }, () => brain.upsertFileRow('command', fileSpec('upsertCliFileRow', row, metadata, false, false)));
};

export const upsertRawFileRow: Member<'upsertRawFileRow'> = async (brain, row, metadata) => {
  await storeCall({ member: 'upsertRawFileRow' }, () => brain.upsertFileRow('command', fileSpec('upsertRawFileRow', row, metadata, true, false)));
};

export const upsertSyncFileRow: Member<'upsertSyncFileRow'> = async (brain, row, metadata) => {
  // Sync names no page id and keeps the stored binding on conflict; command would bind a live slug.
  await storeCall({ member: 'upsertSyncFileRow' }, () => brain.upsertFileRow('operation', {
    ...fileSpec('upsertSyncFileRow', row, metadata, false, false), source_id: 'default', page_id: null,
  }));
};

export const upsertOpFileRow: Member<'upsertOpFileRow'> = async (brain, row, metadata) => {
  await storeCall({ member: 'upsertOpFileRow' }, () => brain.upsertFileRow('operation', fileSpec('upsertOpFileRow', row, metadata, true, true)));
};

export const registerFileRow: Member<'registerFileRow'> = (brain, row, metadata) =>
  storeCall({ member: 'registerFileRow' }, () => brain.registerFileRow(fileSpec('registerFileRow', row, metadata, true, true)));

export const readFileOwner: Member<'readFileOwner'> = (brain, storagePath) =>
  storeCall({ member: 'readFileOwner' }, () => brain.readFileOwner(text('readFileOwner', 'storage path', storagePath)));

export const claimFilePage: Member<'claimFilePage'> = async (brain, storagePath, sourceId, pageId) => {
  const member = 'claimFilePage';
  await storeCall({ member }, () => brain.claimFilePage(text(member, 'storage path', storagePath), text(member, 'source id', sourceId), scalar(member, 'page id', pageId)));
};

export const countFilesRegisteredElsewhere: Member<'countFilesRegisteredElsewhere'> = (brain, identity) => {
  const member = 'countFilesRegisteredElsewhere';
  const spec = {
    storage_path: scalar(member, 'storage_path', identity.storage_path), page_slug: scalar(member, 'page_slug', identity.page_slug),
    filename: scalar(member, 'filename', identity.filename), source_id: scalar(member, 'source_id', identity.source_id),
    page_id: scalar(member, 'page_id', identity.page_id),
  };
  return storeCall({ member }, () => brain.countFilesRegisteredElsewhere(spec));
};

export const listReadableFileRows: Member<'listReadableFileRows'> = async (brain, slug, excludePrivate) => {
  const member = 'listReadableFileRows';
  const readers = await policy(brain, member, excludePrivate);
  const rows = await storeCall({ member }, () => brain.listReadableFiles('rows', slug === undefined ? undefined : text(member, 'slug', slug), readers));
  return (rows as Row[]).map(row => withDates(row, ['created_at']));
};

export const listReadableFilePaths: Member<'listReadableFilePaths'> = async (brain, slug, excludePrivate) => {
  const member = 'listReadableFilePaths';
  const readers = await policy(brain, member, excludePrivate);
  return storeCall({ member }, () => brain.listReadableFiles('paths', slug === undefined ? undefined : text(member, 'slug', slug), readers));
};

export const readReadableFileForUrl: Member<'readReadableFileForUrl'> = async (brain, storagePath, excludePrivate) => {
  const member = 'readReadableFileForUrl';
  const readers = await policy(brain, member, excludePrivate);
  return storeCall({ member }, () => brain.readReadableFile('url', text(member, 'storage path', storagePath), readers));
};

export const readReadableFileForVerify: Member<'readReadableFileForVerify'> = async (brain, storagePath, excludePrivate) => {
  const member = 'readReadableFileForVerify';
  const readers = await policy(brain, member, excludePrivate);
  return storeCall({ member }, () => brain.readReadableFile('verify', text(member, 'storage path', storagePath), readers));
};

export const readReadablePageId: Member<'readReadablePageId'> = async (brain, slug, sourceId, excludePrivate) => {
  const member = 'readReadablePageId';
  const readers = await policy(brain, member, excludePrivate);
  const id = await storeCall({ member }, async () => (await brain.readReadablePageId(text(member, 'slug', slug), text(member, 'source id', sourceId), readers)) as number | null);
  return id ?? undefined;
};

export const countUnreadableFilesAt: Member<'countUnreadableFilesAt'> = async (brain, storagePath, excludePrivate) => {
  const member = 'countUnreadableFilesAt';
  const readers = await policy(brain, member, excludePrivate);
  return storeCall({ member }, () => brain.countUnreadableFilesAt(text(member, 'storage path', storagePath), readers));
};

async function sourceRecord(brain: StoreBrain, member: string, sourceId: string): Promise<SourceRecordRow | undefined> {
  if (sourceId.includes('\0')) refuseMember(member, 'a source id with a NUL byte');
  const rows = (await storeCall({ member, sourceId }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.find(r => r.id === sourceId);
}

export const sourceIdExists: StoreMember<[sourceId: string], boolean> = async (brain, sourceId) =>
  (await sourceRecord(brain, 'sourceIdExists', sourceId)) !== undefined;

/** The checkout path, null when the source has none (or an empty one) or does not exist. */
export const readSourceLocalPathForVerify: StoreMember<[sourceId: string], string | null> = async (brain, sourceId) => {
  const row = await sourceRecord(brain, 'readSourceLocalPathForVerify', sourceId);
  return row?.local_path ? String(row.local_path) : null;
};

export const readGitGapSourceRow: StoreMember<[sourceId: string], GitGapSourceRow | null> = async (brain, sourceId) =>
  await storeCall({ member: 'readGitGapSourceRow', sourceId }, () => brain.readGitGapSourceRow(sourceId)) as GitGapSourceRow | null;

export function countGitGapLivePages(brain: StoreBrain, sourceId: string): Promise<number>;
export function countGitGapLivePages(brain: StoreBrain, sourceId: string, opts: GitGapLiveCountOptions): Promise<GitGapLiveCount>;
export async function countGitGapLivePages(brain: StoreBrain, sourceId: string, opts?: GitGapLiveCountOptions): Promise<number | GitGapLiveCount> {
  const value = await storeCall({ member: 'countGitGapLivePages', sourceId }, () => brain.countGitGapLivePages(sourceId, opts?.includeRederiveHidden));
  if (!opts?.includeRederiveHidden) return Number(value);
  const count = value as Record<string, unknown>;
  return { n: Number(count.n), hidden: Number(count.hidden) };
}

/**
 * `SET TRANSACTION READ ONLY`. The store's transaction admits no other writer while it runs, so this only has to make
 * the store refuse every later write in it (`read_only_transaction`, Postgres's SQLSTATE 25006), as the SQL arm does.
 * Outside a transaction it does nothing; on an ended one it refuses, and on an aborted one it answers 25P02.
 */
export const markTransactionReadOnly = async function markTransactionReadOnly(this: RustEngine, _brain: StoreBrain): Promise<void> {
  const scope = this._txScope;
  if (scope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'markTransactionReadOnly' });
  if (!scope) return;
  try {
    await scope.brain.setTransactionReadOnly();
  } catch (error) {
    throw mapSettingsError(error, 'markTransactionReadOnly');
  }
};

export const listGitGapNewestPages: StoreMember<[sourceId: string, limit: number], Array<{ id: string; updated_at: string }>> = async (brain, sourceId, limit) =>
  await storeCall({ member: 'listGitGapNewestPages', sourceId }, () => brain.listGitGapNewestPages(sourceId, limit)) as Array<{ id: string; updated_at: string }>;

export const countGitGapUnreadFacts: StoreMember<[sourceId: string, pageIds: readonly string[]], number> = async (brain, sourceId, pageIds) =>
  Number(await storeCall({ member: 'countGitGapUnreadFacts', sourceId }, () => brain.countGitGapUnreadFacts(sourceId, [...pageIds])));

/** The privacy part's honor-aliases setting is read from the text privacyPartSql renders now, as the SQL engines send it. */
export const readGitGapPageBatch: StoreMember<[sourceId: string, batch: GitGapBatch], GitGapPageRow[]> = async (brain, sourceId, batch) => {
  // The census's privacy part has no owner-only clause (the store models only the aliases setting), so only that flag is read.
  const honorAliases = privacyPartSql('p').includes(privacyAliasSql('p'));
  return await storeCall({ member: 'readGitGapPageBatch', sourceId }, () => brain.readGitGapPageBatch(sourceId,
    'ids' in batch ? null : batch.after, 'ids' in batch ? [...batch.ids] : null, honorAliases)) as GitGapPageRow[];
};

export const countGitGapFactsOnPages: StoreMember<[sourceId: string, slugs: readonly string[]], number> = async (brain, sourceId, slugs) =>
  Number(await storeCall({ member: 'countGitGapFactsOnPages', sourceId }, () => brain.countGitGapFactsOnPages(sourceId, [...slugs])));

export const countGitGapTimelineOnPages: StoreMember<[pageIds: readonly number[]], number> = async (brain, pageIds) =>
  Number(await storeCall({ member: 'countGitGapTimelineOnPages' }, () => brain.countGitGapTimelineOnPages([...pageIds])));

export const readGitGapSourceRows: StoreMember<[sourceId: string, derivedLinkSources: readonly string[], holdOp: string], GitGapSourceRows> = async (brain, sourceId, derived, holdOp) =>
  await storeCall({ member: 'readGitGapSourceRows', sourceId }, () => brain.readGitGapSourceRows(sourceId, [...derived], holdOp)) as GitGapSourceRows;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The statement casts these arguments to uuid, so a value that is not one refuses with the cast's message, as on Postgres. */
function requireUuid(value: string | null): void {
  if (value !== null && !UUID.test(value)) throw new Error(`invalid input syntax for type uuid: "${value}"`);
}

/** The probe rows. The host id selects the worktrees the consumer may claim from; it is checked as a uuid. */
export const readHeadBlockerRows: Member<'readHeadBlockerRows'> = async (brain, ids, hostId, opts) => {
  requireUuid(hostId);
  for (const id of ids) requireUuid(id);
  if (!ids.length) return [];
  return await storeCall({ member: 'readHeadBlockerRows' },
    () => brain.readHeadBlockerRows({ ids: [...ids], hostId, priority: opts?.priority ?? null })) as HeadBlockerRow[];
};

/** The recovering head's record joined to its worktree: the record and the owner host, or null when the request has no recovery record,
 * no worktree, or its worktree is gone. The id is checked as a uuid. */
export const readRecoveringHeadRow: Member<'readRecoveringHeadRow'> = async (brain, id) => {
  requireUuid(id);
  return await storeCall({ member: 'readRecoveringHeadRow' },
    () => brain.readRecoveringHeadRow(id)) as RecoveringHeadRow | null;
};

export const listLocalPathSources: StoreMember<[], LocalPathSourceRow[]> = async (brain) =>
  (await storeCall({ member: 'listLocalPathSources' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[];

/** The live source row a plain-directory sync reads, or null when absent or archived. */
export const readPlainSyncSource: StoreMember<[sourceId: string], PlainSyncSourceRow | null> = async (brain, sourceId) =>
  (await storeCall({ member: 'readPlainSyncSource', sourceId }, () => brain.readPlainSyncSource(sourceId))) as PlainSyncSourceRow | null;

/** Every source with a local path as `{ id, local_path }`: the store's local-path source rows without `archived`. */
export const listSourcePathRows: StoreMember<[], SourcePathRow[]> = async (brain) =>
  ((await storeCall({ member: 'listSourcePathRows' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[]).map(({ id, local_path }) => ({ id, local_path }));

/** Adds one to the source purge epoch, or null when the source is unknown. */
export const advanceSourcePurgeEpoch: StoreMember<[sourceId: string], string | number | null> = async (brain, sourceId) => {
  const epoch = await storeCall({ member: 'advanceSourcePurgeEpoch', sourceId }, () => brain.advanceSourcePurgeEpoch(sourceId));
  return epoch === null ? null : Number(epoch);
};

/** The source's live pages with a file origin. */
export const listSourcePathPages: StoreMember<[sourceId: string], SourcePathPageRow[]> = async (brain, sourceId) =>
  (await storeCall({ member: 'listSourcePathPages', sourceId }, () => brain.listSourcePathPages(sourceId))) as SourcePathPageRow[];

/**
 * The bounded unscoped-read refusal check, with the same remote page floor as the SQL engines. The floor
 * (`privatePagesFilterFragment`, `remoteReadFloorSql` for a caller that is not labelled-only) lets no caller's readers,
 * grant or folder rules count a page; under a remote caller's record it reads the record's coverage snapshot instead
 * of the live pending prefixes. So the record form is matched against the floor's own rendering, and the store judges
 * with the record's coverage and none of its readers, grant or rules (a labelled-only caller still refuses).
 * Named limit: dropping `satisfiedRuleIds` is defence in depth, no observable effect through readSourcesNotReadable;
 * no test can separate it. With `identity` emptied the store judges folder rules with no satisfied rule
 * (gbrain-store facts/privacy.rs `member_access_allows_by`), as the SQL floor's `accessAllowedSql(alias, [], [])` does.
 */
export const readSourcesNotReadable: StoreMember<[readable: readonly string[], opts: SourcesNotReadableOpts], boolean> = async (brain, readable, opts) => {
  const matched = opts.excludePrivate
    ? storePageTextPolicy('readSourcesNotReadable', () => remoteReadFloorSql('p'),
      { callerReaders: true, callerRecord: true, nativeStore: await storeNativeCached(brain) }, () => privatePagesFilterFragment('p'))
    : undefined;
  const policy = matched && { ...matched, identity: [], privateReadableSources: [], satisfiedRuleIds: undefined, audience: undefined };
  await refuseUnmodelledLineage(brain, 'readSourcesNotReadable', policy);
  return Boolean(await storeCall({ member: 'readSourcesNotReadable' }, () =>
    brain.readSourcesNotReadable([...readable], opts.facts, policy ?? null)));
};

/** Writes an unmanaged connector's cursor row as engine-sql/connector-db-cursor.ts does: one store write (connector_attempts.rs). */
export const writeConnectorDbCursor: StoreMember<[key: string, record: readonly unknown[]], void> = async (brain, key, record) => {
  await storeCall({ member: 'writeConnectorDbCursor' }, () => brain.writeConnectorDbCursor(key, [...record]));
};

export const countTakes: StoreMember<[], number> = (brain) =>
  storeCall({ member: 'countTakes' }, () => brain.countTakes());

/**
 * Empty only when a store read proves the SQL cannot have a row: no persistence identity, unmanaged without
 * inheritance, or no selected active source with a local path. Any potential row refuses: recovery presence loses
 * SQL NULL versus JSON null, and separate source/receipt/owner reads cannot reproduce one SQL statement's snapshot.
 */
export const listOwnedContentRows: StoreMember<[sourceIds: readonly string[] | null, inheritsPersistence: boolean], OwnedContentRow[]> =
  async (brain, sourceIds, inheritsPersistence) => {
    const member = 'listOwnedContentRows';
    const brainId = await readPersistenceBrainId(brain);
    if (brainId === null || (!inheritsPersistence && !(await readBrainMode(brain, member)).enabled)) return [];
    const records: Array<{ id: string; local_path: string | null; archived: boolean }> =
      await storeCall({ member }, () => brain.listSourceRecords());
    if (!records.some(record => !record.archived && record.local_path !== null
      && (sourceIds === null || sourceIds.includes(record.id)))) return [];
    return refuseMember(member, 'exact recovery presence and a coherent source/receipt/owner/work snapshot are unsupported');
  };

/** `default` when it exists, else the lowest source id in byte order, else null: the SQL engines' `ORDER BY (id = 'default') DESC, id` (byte order here; Postgres keeps its collation, RUST_ENGINE_INTERFACES.md "Text order"). */
export const readFirstSourceId: StoreMember<[], string | null> = async (brain) => {
  const ids = ((await storeCall({ member: 'readFirstSourceId' }, () => brain.listSourceRecords())) as SourceRecordRow[]).map(row => row.id);
  if (ids.includes('default')) return 'default';
  return ids.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))[0] ?? null;
};

/** The 0-change sync heartbeat: `last_sync_at` = the store clock, the commit anchor untouched, an unknown source unchanged. */
export const writeSourceSyncHeartbeat: StoreMember<[sourceId: string], void> = async (brain, sourceId) => {
  await storeCall({ member: 'writeSourceSyncHeartbeat', sourceId }, () => brain.writeSourceSyncHeartbeat(sourceId));
};

/** The reason tombstones of a fact purge's receipt hits, given as two parallel lists: the pairs `writeReasonPurgeTombstones` takes. */
export const insertReasonPurgeTombstones: StoreMember<[sourceId: string, commits: string[], paths: string[]], number> = (brain, sourceId, commits, paths) =>
  writeReasonPurgeTombstones(brain, sourceId, commits.map((commit_sha, i) => ({ commit_sha, path: paths[i]! })));
