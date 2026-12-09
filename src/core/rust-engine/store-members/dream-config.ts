/**
 * The config rows of the dream breaker and the write deferrals (src/core/engine-sql/dream-cycle.ts), run on
 * gbrain-store `dream_config` (rust/crates/gbrain-store/src/dream_config.rs), and the retriage job status re-check.
 *
 * `lockDreamMapConfigRow` takes no row lock: the store admits one write transaction at a time, as `lockSourceRow` notes.
 *
 * Export only BrainEngine members from this file (index.ts spreads the module into STORE_MEMBERS).
 */
import type { DreamMapConfigRow } from '../../engine-sql/dream-cycle.ts';
import { storeCall, type StoreMember } from './common.ts';

export const ensureDreamMapConfigRow: StoreMember<[key: string], void> = async (brain, key) => {
  await storeCall({ member: 'ensureDreamMapConfigRow' }, () => brain.ensureDreamMapConfigRow({ key }));
};

export const lockDreamMapConfigRow: StoreMember<[key: string], DreamMapConfigRow | null> = (brain, key) =>
  storeCall({ member: 'lockDreamMapConfigRow' }, () => brain.lockDreamMapConfigRow({ key }));

export const writeDreamMapConfigRow: StoreMember<[key: string, value: string], void> = async (brain, key, value) => {
  await storeCall({ member: 'writeDreamMapConfigRow' }, () => brain.writeDreamMapConfigRow({ key, value }));
};

export const readDreamJobStatus: StoreMember<[id: number], { status: string } | null> = (brain, id) =>
  storeCall({ member: 'readDreamJobStatus' }, () => brain.readDreamJobStatus(Number(id)));
