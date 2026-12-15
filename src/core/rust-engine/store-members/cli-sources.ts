import type {SourceDeleteResult} from '../../engine-sql/sources.ts';
import {refusing} from './constraint-errors.ts';
/**
 * Source-resolution members (BrainEngine listLocalPathSources, listSourceRoutingRows, countDefaultSourceSplit, readSourceRow) served by
 * gbrain-store `cli_reads::sources` and `cli_reads::import` (rust/docs/store/sources.md).
 */
import type { SourceRecordRow } from '../../engine.ts';
import type { ActiveSourceConfigRow, DefaultSourceSplit, LocalPathSourceRow, ReasonPurgeTombstone, SourceCheckRow, SourceRoutingRow } from '../../engine-sql/sources.ts';
import { isValidSourceId } from '../../source-id.ts';
import { isOwnerOnlySourceConfig } from '../../access/owner-only.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

export const listLocalPathSources: StoreMember<[], LocalPathSourceRow[]> = async (brain) =>
  (await storeCall({ member: 'listLocalPathSources' }, () => brain.listLocalPathSources())) as LocalPathSourceRow[];

export const listSourceRoutingRows: StoreMember<[], SourceRoutingRow[]> = async (brain) =>
  (await storeCall({ member: 'listSourceRoutingRows' }, () => brain.listSourceRoutingRows())) as SourceRoutingRow[];

/** Any owner-only source, archived ones included: the store's source rows tested with the rule access/owner-only.ts states. */
export const readOwnerOnlySourcesPresent: StoreMember<[], boolean> = async (brain) => {
  const rows = (await storeCall({ member: 'readOwnerOnlySourcesPresent' }, () => brain.listSourceRoutingRows())) as SourceRoutingRow[];
  return rows.some(row => isOwnerOnlySourceConfig(row.config))
    // Journal: or the store's sticky record (gbrain_owner_only_held(): holds or held an owner-only source or a mark), as
    // PGLite's v322 OWNER_ONLY_HELD keeps the answer after a removal. Only `held: false` answers no; a refusal or a throw is yes.
    || await storeCall({ member: 'readOwnerOnlySourcesPresent' }, () => brain.ownerOnlyMarkState())
      .then(state => (state as { held?: unknown } | null | undefined)?.held !== false, () => true);
};

export const countDefaultSourceSplit: StoreMember<[], DefaultSourceSplit> = async (brain) =>
  (await storeCall({ member: 'countDefaultSourceSplit' }, () => brain.countDefaultSourceSplit())) as DefaultSourceSplit;

async function sourceCheckRow(brain: StoreBrain, member: string, sourceId: string): Promise<SourceCheckRow | null> {
  const rows = (await storeCall({ member, sourceId }, () => brain.listSourceRecords())) as SourceRecordRow[];
  const row = rows.find(r => r.id === sourceId);
  return row ? { id: row.id, local_path: row.local_path, config: row.config, archived: row.archived === true } : null;
}

export const readSourceRow: StoreMember<[sourceId: string], SourceCheckRow | null> = (brain, sourceId) =>
  sourceCheckRow(brain, 'readSourceRow', sourceId);

/** The store serializes its writes and the Rust engine runs no SQL transaction, so there is no row lock to take. */
export const lockSourceRow: StoreMember<[sourceId: string], SourceCheckRow | null> = (brain, sourceId) =>
  sourceCheckRow(brain, 'lockSourceRow', sourceId);

/** The active sources with their raw config, from the store's source records (it keeps no separate statement for them). */
export const listActiveSourceConfigs: StoreMember<[], ActiveSourceConfigRow[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listActiveSourceConfigs' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.filter(row => row.archived !== true).map(({ id, config }) => ({ id, config, archived: false }));
};

import type { SourceInsert, PageSizeRow } from '../../engine-sql/sources.ts';
export const lockSourceForUpdate: StoreMember<[sourceId: string], void> = async () => {};

export const readPageSizeRows: StoreMember<[sourceId: string, maxBytes: number, slugs: readonly string[] | null], PageSizeRow[]> = async (brain, sourceId, maxBytes, slugs) =>
  (await storeCall({ member: 'readPageSizeRows', sourceId }, () => brain.readPageSizeRows(sourceId, maxBytes, slugs ? [...slugs] : null))) as PageSizeRow[];

export const holdPageEmbedding: StoreMember<[pageId: number, reason: string], void> = async (brain, pageId, reason) => {
  await storeCall({ member: 'holdPageEmbedding' }, () => brain.holdPageEmbedding(pageId, reason));
};

export const insertSource: StoreMember<[row: SourceInsert], void> = async (brain, row) => {
  if (!isValidSourceId(row.id)) refuseMember('insertSource', 'a source ID outside the native source-record grammar');
  await refusing('insertSource', () => storeCall({ member: 'insertSource', sourceId: row.id }, () => brain.insertSource(row.id, row.name, row.local_path, row.config)));
};

export const countSourcePages: StoreMember<[sourceId: string, opts?: { includeDeleted?: boolean }], number> = async (brain, sourceId, opts) =>
  Number(await storeCall({ member: 'countSourcePages', sourceId }, () => brain.countSourcePages(sourceId, opts?.includeDeleted === true)));

export const deleteSourceRecord: StoreMember<[sourceId: string, opts?: { expiredArchiveOnly?: boolean }], SourceDeleteResult> = async (brain, sourceId, opts) => ({
  deleted: (await refusing<boolean>('deleteSourceRecord', () => brain.deleteSourceRecord(sourceId, opts?.expiredArchiveOnly === true))) === true,
  stranded: 0,
});

export const listSourceIds: StoreMember<[], string[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listSourceIds' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.map(r => r.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

export const readOpCheckpointDoc: StoreMember<[op: string, fingerprint: string], unknown> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readOpCheckpointDoc' }, () => brain.readOpCheckpointDoc(op, fingerprint))) ?? null;

export const listQuarantinedSlugs: StoreMember<[sourceId: string], string[]> = (brain, sourceId) =>
  storeCall({ member: 'listQuarantinedSlugs', sourceId }, () => brain.listQuarantinedSlugs(sourceId));

export const readReasonPurgeTombstones: StoreMember<[sourceId: string, pair?: ReasonPurgeTombstone], ReasonPurgeTombstone[]> = (brain, sourceId, pair) =>
  storeCall({ member: 'readReasonPurgeTombstones', sourceId }, () => brain.readReasonPurgeTombstones(sourceId, pair ?? null));
