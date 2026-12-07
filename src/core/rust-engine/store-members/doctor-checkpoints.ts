/**
 * Doctor checkpoint reads (src/core/engine-sql/doctor-checkpoints.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs, persistence/diagnostic_checkpoints.rs,
 * persistence/doctor_checkpoint_rows.rs, rust/docs/store/cli-reads-doctor-checkpoints.md).
 *
 * Every member is served from the store. The `ingest_log` reads (the latest connector receipt, the facts-absorb failure
 * groups), the doctor last-known pair, the sync-admission setting's config value and its dating record, the fence census
 * candidate rows and the soak counter rows have their own readers. The rest read the `op_checkpoints` parents the typed
 * writers leave (any `writeOpCheckpointRecord(s)` and the managed-sync statements write them) over the page, source and
 * request records: the derived-origin and purge parks whose page is a tombstone, the managed-sync cursors, failure
 * stops and pass rows, the identity-downgrade records, the held managed atoms and the credential re-chunk holds.
 * Postgres leaves most of these lists unordered; the store returns them in fingerprint byte order.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The parks whose page is still a tombstone, oldest first (rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs). */
export const listDerivedOriginParks: Member<'listDerivedOriginParks'> = async (brain, op) =>
  ((await storeCall({ member: 'listDerivedOriginParks' }, () => brain.listDerivedOriginParks(op))) as Array<{ park: unknown }>)
    .map(row => row.park) as Awaited<ReturnType<BrainEngine['listDerivedOriginParks']>>;
/** The purge-failure records whose tombstone still exists as recorded, by fingerprint (persistence/doctor_checkpoint_rows.rs). */
export const listPurgeParks: Member<'listPurgeParks'> = (brain, op) =>
  storeCall({ member: 'listPurgeParks' }, () => brain.listPurgeParks(op)) as ReturnType<Member<'listPurgeParks'>>;
/** The soak counter record of each named day (`completed_keys->0` of each found row; a day with none is absent), from the checkpoint records `addSoakCounterEvent` writes. */
export const readSoakCounterRows: Member<'readSoakCounterRows'> = async (brain, op, days) =>
  await storeCall({ member: 'readSoakCounterRows' }, () => brain.readOpCheckpointRecords(op, [...days])) as Array<Record<string, unknown>>;
export const listUnfinishedManagedSyncCursors: Member<'listUnfinishedManagedSyncCursors'> = (brain) =>
  storeCall({ member: 'listUnfinishedManagedSyncCursors' }, () => brain.listUnfinishedManagedSyncCursors()) as ReturnType<Member<'listUnfinishedManagedSyncCursors'>>;
export const listManagedSyncPassStops: Member<'listManagedSyncPassStops'> = (brain, sourceIds) =>
  storeCall({ member: 'listManagedSyncPassStops' }, () => brain.listManagedSyncPassStops(sourceIds ? [...sourceIds] : null)) as ReturnType<Member<'listManagedSyncPassStops'>>;
export const listManagedSyncBacklogHeaders: Member<'listManagedSyncBacklogHeaders'> = (brain) =>
  storeCall({ member: 'listManagedSyncBacklogHeaders' }, () => brain.listManagedSyncBacklogHeaders()) as ReturnType<Member<'listManagedSyncBacklogHeaders'>>;
export const readManagedSyncPassRow: Member<'readManagedSyncPassRow'> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readManagedSyncPassRow' }, () => brain.readManagedSyncPassRow(op, fingerprint))) ?? null;
export const listLiveManagedSyncPassRows: Member<'listLiveManagedSyncPassRows'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listLiveManagedSyncPassRows' }, () => brain.listLiveManagedSyncPassRows(op, sourceIds ? [...sourceIds] : null)) as ReturnType<Member<'listLiveManagedSyncPassRows'>>;
export const listCheckpointBlockedSources: Member<'listCheckpointBlockedSources'> = (brain, sourceIds) =>
  storeCall({ member: 'listCheckpointBlockedSources' }, () => brain.listCheckpointBlockedSources(sourceIds ? [...sourceIds] : null)) as ReturnType<Member<'listCheckpointBlockedSources'>>;
/** The open identity-downgrade records with the live slugs at their new path (persistence/identity_downgrade.rs, the reader `gbrain sync status` uses). */
export const listOpenIdentityDowngrades: Member<'listOpenIdentityDowngrades'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listOpenIdentityDowngrades' }, () => brain.readIdentityDowngradeRows({ op, sourceIds: sourceIds ? [...sourceIds] : null })) as ReturnType<Member<'listOpenIdentityDowngrades'>>;
export const listHeldManagedAtomRows: Member<'listHeldManagedAtomRows'> = (brain, sourceIds, excludedRole) =>
  storeCall({ member: 'listHeldManagedAtomRows' }, () => brain.listHeldManagedAtomRows(sourceIds ? [...sourceIds] : null, excludedRole)) as ReturnType<Member<'listHeldManagedAtomRows'>>;
export const listCredentialResealHoldRows: Member<'listCredentialResealHoldRows'> = (brain, producer, sourceIds) =>
  storeCall({ member: 'listCredentialResealHoldRows' }, () => brain.listCredentialResealHoldRows(producer, sourceIds ? [...sourceIds] : null)) as ReturnType<Member<'listCredentialResealHoldRows'>>;

/** The candidate parts the census wrote (`upsertFenceCandidatePart`), of live source incarnations, by fingerprint. */
export const listFenceCandidateRecords: Member<'listFenceCandidateRecords'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listFenceCandidateRecords' }, () => brain.listFenceCandidateRecords({ op, sourceIds: sourceIds ? [...sourceIds] : null }));

export const readDoctorLastKnown: Member<'readDoctorLastKnown'> = (brain, op) =>
  storeCall({ member: 'readDoctorLastKnown' }, () => brain.readDoctorLastKnown(op));

export const writeDoctorLastKnown: Member<'writeDoctorLastKnown'> = async (brain, op, rows) => {
  if (!rows.length) return;
  await storeCall({ member: 'writeDoctorLastKnown' }, () => brain.writeDoctorLastKnown({ op, rows }));
};

/** `completed_keys->0->>name` of a checkpoint record: a string as stored, any other value as its JSON text, null when absent. */
const recordText = (record: unknown, name: string): string | null => {
  const value = record && typeof record === 'object' ? (record as Record<string, unknown>)[name] : undefined;
  return value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value);
};

/**
 * The store keeps the config value; the dating row is the `op_checkpoints` record `writeSyncAdmissionStamp` writes
 * (`{ value, set_at }`), read here as Postgres reads `completed_keys->0`. The caller keeps `set_at` only while the
 * record's value equals the stored one, so a value changed between the two reads dates nothing.
 */
export const readSyncAdmissionSettingRow: Member<'readSyncAdmissionSettingRow'> = async (brain, key, op, fingerprint) => {
  const stored = ((await storeCall({ member: 'getConfig' }, () => brain.getConfig(key))) as string | null | undefined) ?? null;
  const [record] = (await storeCall({ member: 'readSyncAdmissionSettingRow' }, () => brain.readOpCheckpointRecords(op, [fingerprint]))) as unknown[];
  return { stored, row_value: recordText(record, 'value'), set_at: recordText(record, 'set_at') };
};

export const readLatestConnectorReceipt: Member<'readLatestConnectorReceipt'> = async (brain) =>
  (await storeCall({ member: 'readLatestConnectorReceipt' }, () => brain.readLatestConnectorReceipt())) ?? null;

export const listFactsAbsorbFailureGroups: Member<'listFactsAbsorbFailureGroups'> = (brain) =>
  storeCall({ member: 'listFactsAbsorbFailureGroups' }, () => brain.listFactsAbsorbFailureGroups());
