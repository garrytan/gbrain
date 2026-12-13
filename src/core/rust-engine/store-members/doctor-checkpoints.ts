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

/**
 * The headers of unfinished `managed-sync` cursors (`done` not 'true') whose source exists, archived ones too, at the
 * incarnation the header records (any, when it records none): the store's op-checkpoint listing (op_checkpoint.rs
 * list_op_checkpoint_records, fingerprint byte order) checked against each source's incarnation (readSourceIncarnation).
 * The SQL engines return their rows in no set order.
 */
export const listManagedSyncBacklogHeaders: Member<'listManagedSyncBacklogHeaders'> = async (brain) => {
  const member = 'listManagedSyncBacklogHeaders';
  const rows = (await storeCall({ member }, () => brain.listOpCheckpointRecords('managed-sync'))) as Array<{ completed_keys: unknown }>;
  const incarnations = new Map<string, string | null>();
  const out: Awaited<ReturnType<BrainEngine['listManagedSyncBacklogHeaders']>> = [];
  for (const row of rows) {
    const header: unknown = Array.isArray(row.completed_keys) ? row.completed_keys[0] : undefined;
    if (!header || typeof header !== 'object' || Array.isArray(header) || (recordText(header, 'done') ?? 'false') === 'true') continue;
    const sourceId = recordText(header, 'sourceId');
    if (sourceId === null) continue;
    if (!incarnations.has(sourceId)) {
      const source = (await storeCall({ member, sourceId }, () => brain.readSourceIncarnation(sourceId))) as { incarnation: unknown } | null;
      incarnations.set(sourceId, source ? String(source.incarnation) : null);
    }
    const current = incarnations.get(sourceId), recorded = recordText(header, 'incarnation');
    if (current !== null && current !== undefined && (recorded === null || recorded === current)) out.push(header as (typeof out)[number]);
  }
  return out;
};

export const readSyncAdmissionSettingRow: Member<'readSyncAdmissionSettingRow'> = async (brain, key, op, fingerprint) => {
  const stored = ((await storeCall({ member: 'getConfig' }, () => brain.getConfig(key))) as string | null | undefined) ?? null;
  const [record] = (await storeCall({ member: 'readSyncAdmissionSettingRow' }, () => brain.readOpCheckpointRecords(op, [fingerprint]))) as unknown[];
  return { stored, row_value: recordText(record, 'value'), set_at: recordText(record, 'set_at') };
};
