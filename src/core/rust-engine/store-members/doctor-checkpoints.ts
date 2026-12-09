/** Fence candidate records and derived-origin parks read from the Rust checkpoint store. */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The parks whose page is still a tombstone, oldest first (rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs). */
export const listDerivedOriginParks: Member<'listDerivedOriginParks'> = async (brain, op) =>
  ((await storeCall({ member: 'listDerivedOriginParks' }, () => brain.listDerivedOriginParks(op))) as Array<{ park: unknown }>)
    .map(row => row.park) as Awaited<ReturnType<BrainEngine['listDerivedOriginParks']>>;

/** The candidate parts the census wrote (`upsertFenceCandidatePart`), of live source incarnations, by fingerprint. */
export const listFenceCandidateRecords: Member<'listFenceCandidateRecords'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listFenceCandidateRecords' }, () => brain.listFenceCandidateRecords({ op, sourceIds: sourceIds ? [...sourceIds] : null }));

const recordText = (record: unknown, name: string): string | null => {
  const value = record && typeof record === 'object' ? (record as Record<string, unknown>)[name] : undefined;
  return value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);
};

export const readSyncAdmissionSettingRow: Member<'readSyncAdmissionSettingRow'> = async (brain, key, op, fingerprint) => {
  const stored = ((await storeCall({ member: 'getConfig' }, () => brain.getConfig(key))) as string | null | undefined) ?? null;
  const [record] = (await storeCall({ member: 'readSyncAdmissionSettingRow' }, () => brain.readOpCheckpointRecords(op, [fingerprint]))) as unknown[];
  return { stored, row_value: recordText(record, 'value'), set_at: recordText(record, 'set_at') };
};
