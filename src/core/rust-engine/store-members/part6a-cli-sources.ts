import type { SourceRecordRow } from '../../engine.ts';
import type { SourceUpstreamObservation } from '../../engine-sql/sources.ts';
import { storeCall, type StoreMember } from './common.ts';

export const listStaleSyncSourceIds: StoreMember<[], string[]> = async (brain) => {
  const rows = (await storeCall({ member: 'listStaleSyncSourceIds' }, () => brain.listAllSources({}))) as Array<{ id: string; last_sync_at: string | null }>;
  const staleBefore = Date.now() - 7 * 86_400_000;
  return rows.filter(r => r.last_sync_at !== null && new Date(r.last_sync_at).getTime() < staleBefore).map(r => r.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

export const readSoleSourceId: StoreMember<[], string | null> = async (brain) => {
  const rows = (await storeCall({ member: 'readSoleSourceId' }, () => brain.listSourceRecords())) as SourceRecordRow[];
  return rows.length === 1 ? rows[0]!.id : null;
};

/** Takes no lock: the store's source records do not lock rows (like lockSourceRow). */
export const lockAllSourceRows: StoreMember<[mode: 'update' | 'share'], void> = async () => {};

export const writeSourceUpstreamObservation: StoreMember<[sourceId: string, observed: SourceUpstreamObservation], void> = async (brain, sourceId, observed) => {
  await storeCall({ member: 'writeSourceUpstreamObservation', sourceId }, () =>
    brain.writeSourceUpstreamObservation(sourceId, observed.checkedAt, observed.commit, observed.behind));
};
