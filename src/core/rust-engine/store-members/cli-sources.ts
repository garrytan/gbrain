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
import type { ActiveSourceConfigRow, DefaultSourceSplit, LocalPathSourceRow, PageSizeRow, SourceCheckRow, SourceInsert, SourceRoutingRow } from '../../engine-sql/sources.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, type StoreMember } from './common.ts';

export const listLocalPathSources: StoreMember<[], LocalPathSourceRow[]> = async (brain) =>
  (await storeCall({ member: 'listLocalPathSources' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[];

export const listSourceRoutingRows: StoreMember<[], SourceRoutingRow[]> = async (brain) =>
  (await storeCall({ member: 'listSourceRoutingRows' }, () => brain.listSourceRoutingRows())) as SourceRoutingRow[];

export const countDefaultSourceSplit: StoreMember<[], DefaultSourceSplit> = async (brain) =>
  (await storeCall({ member: 'countDefaultSourceSplit' }, () => brain.countDefaultSourceSplit())) as DefaultSourceSplit;

async function sourceCheckRow(brain: StoreBrain, member: string, sourceId: string): Promise<SourceCheckRow | null> {
  const rows = (await storeCall({ member, sourceId }, () => brain.listSourceRecords())) as SourceRecordRow[];
  const row = rows.find(r => r.id === sourceId);
  return row ? { id: row.id, local_path: row.local_path, config: row.config, archived: row.archived === true } : null;
}

export const readSourceRow: StoreMember<[sourceId: string], SourceCheckRow | null> = (brain, sourceId) =>
  sourceCheckRow(brain, 'readSourceRow', sourceId);

/** The active sources with their raw config, from the store's source records (it keeps no separate statement for them). */
export const listActiveSourceConfigs: StoreMember<[], ActiveSourceConfigRow[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listActiveSourceConfigs' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.filter(row => row.archived !== true).map(({ id, config }) => ({ id, config, archived: false }));
};

/**
 * The publication transaction's exclusive source lock (`lockSourceForUpdate`, engine-sql/sources.ts). It takes no row lock and
 * calls no store function: the store admits one write transaction at a time, as `lockSourceRow` notes, so the publication
 * transaction already holds the source against every other writer.
 */
export const lockSourceForUpdate: StoreMember<[sourceId: string], void> = async () => {};

/** `state` and `reason` are the page's embedding hold (rust/docs/store/sources.md), else null. */
export const readPageSizeRows: StoreMember<[sourceId: string, maxBytes: number, slugs: readonly string[] | null], PageSizeRow[]> = async (brain, sourceId, maxBytes, slugs) =>
  (await storeCall({ member: 'readPageSizeRows', sourceId }, () => brain.readPageSizeRows(sourceId, maxBytes, slugs ? [...slugs] : null))) as PageSizeRow[];

export const holdPageEmbedding: StoreMember<[pageId: number, reason: string], void> = async (brain, pageId, reason) => {
  await storeCall({ member: 'holdPageEmbedding' }, () => brain.holdPageEmbedding(pageId, reason));
};

/**
 * A taken id or name refuses `constraint_violation`, as the SQL unique keys do; the store also refuses an id outside
 * `[a-z0-9-]{1,32}`. The binding drops a config key set to `undefined`, as
 * the SQL engines' JSON binding does.
 */
export const insertSource: StoreMember<[row: SourceInsert], void> = async (brain, row) => {
  await storeCall({ member: 'insertSource', sourceId: row.id }, () => brain.insertSource(row.id, row.name, row.local_path, row.config));
};
