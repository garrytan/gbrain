/**
 * Source-resolution members (BrainEngine listLocalPathSources, listSourceRoutingRows, countDefaultSourceSplit): the
 * typed reads source-resolver.ts makes instead of raw SQL. Store side: rust/crates/gbrain-store/src/cli_reads/sources.rs.
 * listStaleSyncSourceIds (the advisor's stale-sync read), listSourceIds (every source id), readSoleSourceId, readFirstSourceId, lockAllSourceRows
 * (takes no lock) and readSourceRow/lockSourceRow (one source's check columns)
 * read the store's source records here; lockSourceForUpdate (the publication transaction's exclusive source lock) is a no-op.
 * countSourcePages counts one source's pages, readSourcesNotReadable is the `sources_not_readable` test of an unscoped
 * remote read, insertSource creates a source and
 * advanceSourceCommit records the commit a git sync reached; listSourcePathPages, readRenameIdentityRows and
 * readLiveIdentityHolders are a git sync's page reads, readPageSizeRows its size-state read and listQuarantinedSlugs the
 * pages its link and timeline extraction skips; deleteSourceRecord and readSourceDeleteImpact are `sources remove` and
 * its preview (store side: the same cli_reads/sources.rs, sources.rs for advanceSourceCommit, and sources/archive.rs
 * for the delete). readPageIdentity is the held-rename redecision read; writeSourceSyncHeartbeat and
 * writeSourceUpstreamObservation are the sync's heartbeat and upstream observation (store side: sources.rs).
 * readSourceLastCommit reads the commit the sync anchor last advanced to, for the resident notifier (store side:
 * sources.rs).
 */
import type { SourceRecordRow } from '../../engine.ts';
import type { ActiveSourceConfigRow, DefaultSourceSplit, LiveIdentityHolderRow, LocalPathSourceRow, PageIdentityRow, PageSizeRow, ReasonPurgeTombstone, RenameIdentityRow, SourceCheckRow, SourceDeleteResult, SourceInsert, SourceRoutingRow, SourceUpstreamObservation, SourcePathRow } from '../../engine-sql/sources.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, type StoreMember } from './common.ts';
import { refusing } from './constraint-errors.ts';

export const listLocalPathSources: StoreMember<[], LocalPathSourceRow[]> = async (brain) =>
  (await storeCall({ member: 'listLocalPathSources' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[];

export const listSourcePathRows: StoreMember<[], SourcePathRow[]> = async (brain) =>
  ((await storeCall({ member: 'listSourcePathRows' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[]).map(({ id, local_path }) => ({ id, local_path }));

export const listSourceRoutingRows: StoreMember<[], SourceRoutingRow[]> = async (brain) =>
  (await storeCall({ member: 'listSourceRoutingRows' }, () => brain.listSourceRoutingRows())) as SourceRoutingRow[];

export const countDefaultSourceSplit: StoreMember<[], DefaultSourceSplit> = async (brain) =>
  (await storeCall({ member: 'countDefaultSourceSplit' }, () => brain.countDefaultSourceSplit())) as DefaultSourceSplit;

async function sourceCheckRow(brain: StoreBrain, member: string, sourceId: string): Promise<SourceCheckRow | null> {
  const rows = (await storeCall({ member, sourceId }, () => brain.listSourceRecords())) as SourceRecordRow[];
  const row = rows.find(r => r.id === sourceId);
  return row ? { id: row.id, local_path: row.local_path, config: row.config, archived: row.archived === true } : null;
}

export const listStaleSyncSourceIds: StoreMember<[], string[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listStaleSyncSourceIds' }, () => brain.listAllSources({}))) as Array<{ id: string; last_sync_at: string | null }>;
  const staleBefore = Date.now() - 7 * 86_400_000;
  return rows.filter(r => r.last_sync_at !== null && new Date(r.last_sync_at).getTime() < staleBefore).map(r => r.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

/** Every source id, archived ones included, by id bytewise (the store's source records). */
export const listSourceIds: StoreMember<[], string[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listSourceIds' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.map(r => r.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

export const readSoleSourceId: StoreMember<[], string | null> = async (brain) => {
  const rows = (await storeCall({ member: 'readSoleSourceId' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.length === 1 ? rows[0]!.id : null;
};

/** Takes no lock: the store's source records do not lock rows (like lockSourceRow). */
export const lockAllSourceRows: StoreMember<[mode: 'update' | 'share'], void> = async () => {};

export const readSourceRow: StoreMember<[sourceId: string], SourceCheckRow | null> = (brain, sourceId) =>
  sourceCheckRow(brain, 'readSourceRow', sourceId);

/** The active sources with their raw config, from the store's source records (it keeps no separate statement for them). */

export const listActiveSourceConfigs: StoreMember<[], ActiveSourceConfigRow[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listActiveSourceConfigs' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.filter(row => row.archived !== true).map(({ id, config }) => ({ id, config, archived: false }));
};


export const lockSourceRow: StoreMember<[sourceId: string], SourceCheckRow | null> = (brain, sourceId) =>
  sourceCheckRow(brain, 'lockSourceRow', sourceId);

/**
 * The publication transaction's exclusive source lock (`lockSourceForUpdate`, engine-sql/sources.ts). It takes no row lock and
 * calls no store function: the store admits one write transaction at a time, as `lockSourceRow` notes, so the publication
 * transaction already holds the source against every other writer.
 */
export const lockSourceForUpdate: StoreMember<[sourceId: string], void> = async () => {};

export const countSourcePages: StoreMember<[sourceId: string, opts?: { includeDeleted?: boolean }], number> = async (brain, sourceId, opts) =>
  Number(await storeCall({ member: 'countSourcePages', sourceId }, () => brain.countSourcePages(sourceId, opts?.includeDeleted === true)));

export const readPageSizeRows: StoreMember<[sourceId: string, maxBytes: number, slugs: readonly string[] | null], PageSizeRow[]> = async (brain, sourceId, maxBytes, slugs) =>
  (await storeCall({ member: 'readPageSizeRows', sourceId }, () => brain.readPageSizeRows(sourceId, maxBytes, slugs ? [...slugs] : null))) as PageSizeRow[];

export const holdPageEmbedding: StoreMember<[pageId: number, reason: string], void> = async (brain, pageId, reason) => {
  await storeCall({ member: 'holdPageEmbedding' }, () => brain.holdPageEmbedding(pageId, reason));
};

export const readReasonPurgeTombstones: StoreMember<[sourceId: string, pair?: ReasonPurgeTombstone], ReasonPurgeTombstone[]> = async (brain, sourceId, pair) =>
  (await storeCall({ member: 'readReasonPurgeTombstones', sourceId }, () => brain.readReasonPurgeTombstones(sourceId, pair ?? null))) as ReasonPurgeTombstone[];

export const listQuarantinedSlugs: StoreMember<[sourceId: string], string[]> = async (brain, sourceId) =>
  (await storeCall({ member: 'listQuarantinedSlugs', sourceId }, () => brain.listQuarantinedSlugs(sourceId))) as string[];

export const readRenameIdentityRows: StoreMember<[sourceId: string, paths: readonly string[], slugs: readonly string[]], RenameIdentityRow[]> = async (brain, sourceId, paths, slugs) =>
  (await storeCall({ member: 'readRenameIdentityRows', sourceId }, () => brain.readRenameIdentityRows(sourceId, [...paths], [...slugs]))) as RenameIdentityRow[];

export const readLiveIdentityHolders: StoreMember<[sourceId: string, ids: readonly string[], titles: readonly string[]], LiveIdentityHolderRow[]> = async (brain, sourceId, ids, titles) =>
  (await storeCall({ member: 'readLiveIdentityHolders', sourceId }, () => brain.readLiveIdentityHolders(sourceId, [...ids], [...titles]))) as LiveIdentityHolderRow[];

export const readPageIdentity: StoreMember<[pageId: number], PageIdentityRow | null> = (brain, pageId) =>
  storeCall({ member: 'readPageIdentity' }, () => brain.readPageIdentity(pageId));

/** last_sync_at is the store's clock, not a database `now()` (rust/docs/store/sources.md). */
export const advanceSourceCommit: StoreMember<[sourceId: string, commit: string, newestContentAt?: string | null], void> = async (brain, sourceId, commit, newestContentAt) => {
  await storeCall({ member: 'advanceSourceCommit', sourceId }, () => brain.advanceSourceCommit(sourceId, commit, newestContentAt !== undefined, newestContentAt ?? null));
};

export const writeSourceUpstreamObservation: StoreMember<[sourceId: string, observed: SourceUpstreamObservation], void> = async (brain, sourceId, observed) => {
  await storeCall({ member: 'writeSourceUpstreamObservation', sourceId }, () =>
    brain.writeSourceUpstreamObservation(sourceId, observed.checkedAt, observed.commit, observed.behind));
};

/**
 * A taken id or name refuses `constraint_violation`, as the SQL unique keys do; the store also refuses an id outside
 * `[a-z0-9-]{1,32}`. The binding drops a config key set to `undefined`, as
 * the SQL engines' JSON binding does.
 */
export const insertSource: StoreMember<[row: SourceInsert], void> = async (brain, row) => {
  await storeCall({ member: 'insertSource', sourceId: row.id }, () => brain.insertSource(row.id, row.name, row.local_path, row.config));
};

export const deleteSourceRecord: StoreMember<[sourceId: string, opts?: { expiredArchiveOnly?: boolean }], SourceDeleteResult> = async (brain, sourceId, opts) => ({
  deleted: (await refusing<boolean>('deleteSourceRecord', () => brain.deleteSourceRecord(sourceId, opts?.expiredArchiveOnly === true))) === true,
  stranded: 0,
});

export const readSourceLastCommit: StoreMember<[sourceId: string], string | null> = async (brain, sourceId) =>
  await storeCall({ member: 'readSourceLastCommit', sourceId }, () => brain.readSourceLastCommit(sourceId)) as string | null;

export const readOpCheckpointDoc: StoreMember<[op: string, fingerprint: string], unknown> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readOpCheckpointDoc' }, () => brain.readOpCheckpointDoc(op, fingerprint))) ?? null;
