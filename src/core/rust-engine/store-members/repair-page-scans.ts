/**
 * The page scans of the safe-chunks and origin-twins repair plans (BrainEngine listSafeChunksPending through
 * listTwinMergeLosers, the statements of engine-sql/repair-page-scans.ts). The store scans its page records as the
 * SQL filters its rows (rust/crates/gbrain-store/src/repair_scans.rs).
 */
import type { RepairScanPage, RepairScanQuery, SafeChunksPendingRow, UnreviewedSyncTombstone } from '../../engine-sql/repair-page-scans.ts';
import { CREDENTIAL_RESEAL_PRODUCER } from '../../page-state/credential-reseal-hold.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

const cap = (limit: number) => Math.max(1, Math.floor(limit));

export const listSafeChunksPending: StoreMember<[sourceIds: readonly string[]], SafeChunksPendingRow[]> = async (brain, sourceIds) =>
  await storeCall({ member: 'listSafeChunksPending' }, () => brain.listSafeChunksPending([...sourceIds], CREDENTIAL_RESEAL_PRODUCER)) as SafeChunksPendingRow[];

/** The store takes the query as one shape: `ids`, else `slugs`, else the page past `afterId` (`limit`, `legacy`). */
export const listRepairScanPages: StoreMember<[sourceId: string, q: RepairScanQuery], RepairScanPage[]> = async (brain, sourceId, q) =>
  await storeCall({ member: 'listRepairScanPages', sourceId }, () => brain.listRepairScanPages(sourceId, {
    ids: 'ids' in q ? q.ids.map(Number) : null, slugs: 'slugs' in q ? [...q.slugs] : null,
    after_id: 'afterId' in q ? Math.max(0, Math.floor(q.afterId)) : 0, limit: 'afterId' in q ? cap(q.limit) : 0, legacy: 'afterId' in q && q.legacy === true,
  })) as RepairScanPage[];

/** The tombstones a managed sync made that no live page backs by content (gbrain-store `repair_scans`). */
export const listUnreviewedSyncTombstones: StoreMember<[olderThanHours: number], UnreviewedSyncTombstone[]> = async (brain, olderThanHours) =>
  (await storeCall({ member: 'listUnreviewedSyncTombstones' }, () => brain.listUnreviewedSyncTombstones(Math.max(0, Math.floor(olderThanHours))))) as UnreviewedSyncTombstone[];
