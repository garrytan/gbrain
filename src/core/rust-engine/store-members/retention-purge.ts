/**
 * The retention purge's bookkeeping (BrainEngine listOwedPurgeRecords, pruneOwedPurgeRecords, pruneOriginParkRecords,
 * prunePurgeParkRecords, recordPurgeFailureRecord, markPurgeParksInactive, listReleasedPurgeOrigins, listRederiveHeldConceptIds
 * and listExpiredPageIds; SQL in engine-sql/retention-purge.ts), served from the store's page records and its op checkpoint
 * rows (gbrain-store `persistence/retention_purge.rs`).
 *
 * The writes run on the store handle the caller holds, so inside a purge transaction they are part of it. Every statement
 * reads or writes what the store keeps, so none answers without a store call.
 */
import type { BrainEngine } from '../../engine.ts';
import type { ReleasedPurgeOrigin } from '../../engine-sql/retention-purge.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listOwedPurgeRecords: Member<'listOwedPurgeRecords'> = (brain, op) =>
  storeCall({ member: 'listOwedPurgeRecords' }, () => brain.listOwedPurgeRecords(op));

export const pruneOwedPurgeRecords: Member<'pruneOwedPurgeRecords'> = async (brain, op) => {
  await storeCall({ member: 'pruneOwedPurgeRecords' }, () => brain.pruneOwedPurgeRecords(op));
};

export const pruneOriginParkRecords: Member<'pruneOriginParkRecords'> = async (brain, op) => {
  await storeCall({ member: 'pruneOriginParkRecords' }, () => brain.pruneOriginParkRecords(op));
};

export const prunePurgeParkRecords: Member<'prunePurgeParkRecords'> = async (brain, op) => {
  await storeCall({ member: 'prunePurgeParkRecords' }, () => brain.prunePurgeParkRecords(op));
};

export const recordPurgeFailureRecord: Member<'recordPurgeFailureRecord'> = async (brain, row) => {
  await storeCall({ member: 'recordPurgeFailureRecord' }, () =>
    brain.recordPurgeFailureRecord(row.op, row.key, row.first, row.code, row.reason, row.failedAt, row.version));
};

export const markPurgeParksInactive: Member<'markPurgeParksInactive'> = async (brain, op, sourceId) => {
  await storeCall({ member: 'markPurgeParksInactive' }, () => brain.markPurgeParksInactive(op, sourceId));
};

export const listReleasedPurgeOrigins: Member<'listReleasedPurgeOrigins'> = async (brain, release, excludeIds, hours) => {
  const rows = await storeCall({ member: 'listReleasedPurgeOrigins' }, () => brain.listReleasedPurgeOrigins([...release], [...excludeIds], hours)) as Array<{ slug: string; source_id: string; deleted_at: string }>;
  // The SQL engines hand `deleted_at` back as a Date (timestamptz).
  return rows.map((row): ReleasedPurgeOrigin => ({ slug: row.slug, source_id: row.source_id, deleted_at: new Date(row.deleted_at) }));
};

export const listRederiveHeldConceptIds: Member<'listRederiveHeldConceptIds'> = async (brain) =>
  ((await storeCall({ member: 'listRederiveHeldConceptIds' }, () => brain.listRederiveHeldConceptIds())) as unknown[]).map(Number);

export const listExpiredPageIds: Member<'listExpiredPageIds'> = async (brain, hours) =>
  ((await storeCall({ member: 'listExpiredPageIds' }, () => brain.listExpiredPageIds(hours))) as unknown[]).map(Number);
