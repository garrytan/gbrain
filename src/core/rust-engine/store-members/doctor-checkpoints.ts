/**
 * Doctor checkpoint reads (src/core/engine-sql/doctor-checkpoints.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs, rust/docs/store/cli-reads-doctor-checkpoints.md).
 *
 * Served from the store: the doctor last-known pair, the latest connector receipt and the facts-absorb failure groups
 * (`ingest_log`), the sync-admission setting's config value, the fence census candidate rows (written by the census,
 * rust/docs/store/cli-reads-doctor-fence.md), and the derived-origin parks whose page is a tombstone (the checkpoint and
 * page records, persistence/diagnostic_checkpoints.rs; any typed `writeOpCheckpointRecord(s)` writes a park), and the
 * soak counter rows (`readSoakCounterRows`, written by the typed `addSoakCounterEvent`).
 *
 * Empty, no writer: every other `op_checkpoints` operation is written only through `executeRaw`, which a Rust brain
 * refuses, so no row of it exists there. Those members answer the empty value without a store call: what the same read
 * finds on a PGLite brain nothing has written to.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The parks whose page is still a tombstone, oldest first (rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs). */
export const listDerivedOriginParks: Member<'listDerivedOriginParks'> = async (brain, op) =>
  ((await storeCall({ member: 'listDerivedOriginParks' }, () => brain.listDerivedOriginParks(op))) as Array<{ park: unknown }>)
    .map(row => row.park) as Awaited<ReturnType<BrainEngine['listDerivedOriginParks']>>;
export const listPurgeParks: Member<'listPurgeParks'> = async () => [];
export const listCredentialResealHoldRows: Member<'listCredentialResealHoldRows'> = async () => [];

/** The candidate parts the census wrote (`upsertFenceCandidatePart`), of live source incarnations, by fingerprint. */
export const listFenceCandidateRecords: Member<'listFenceCandidateRecords'> = (brain, op, sourceIds) =>
  storeCall({ member: 'listFenceCandidateRecords' }, () => brain.listFenceCandidateRecords({ op, sourceIds: sourceIds ? [...sourceIds] : null }));

/** The store keeps the config value; the dating row is an `op_checkpoints` row only `writeSyncAdmission` writes (through `executeRaw`), so none exists. */
export const readSyncAdmissionSettingRow: Member<'readSyncAdmissionSettingRow'> = async (brain, key) =>
  ({ stored: (await storeCall({ member: 'getConfig' }, () => brain.getConfig(key))) ?? null, row_value: null, set_at: null });
