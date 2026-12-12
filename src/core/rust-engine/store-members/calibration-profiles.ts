/**
 * Calibration profile members (BrainEngine getLatestCalibrationProfile, purgeCalibrationProfilesByWave). The store keeps
 * the `calibration_profiles` rows (rust/docs/store/calibration-profiles.md); `generated_at` crosses the binding as an ISO
 * string and comes back as a `Date`, and `id` is text. `insertCalibrationProfile` has no caller on this tree and stays held.
 */
import type { CalibrationProfileRow, LatestCalibrationProfileSpec } from '../../engine-sql/calibration-profiles.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

export const getLatestCalibrationProfile: StoreMember<[spec: LatestCalibrationProfileSpec], CalibrationProfileRow | null> = async (brain, spec) => {
  // `sourceIds` (even empty) wins over `sourceId`, and an empty `sourceId` is no filter, as the SQL reads them.
  const row: CalibrationProfileRow | null = await storeCall({ member: 'getLatestCalibrationProfile' }, () => brain.getLatestCalibrationProfile({
    holder: spec.holder ?? undefined,
    sourceIds: spec.sourceIds ? [...spec.sourceIds] : undefined,
    sourceId: spec.sourceIds ? undefined : spec.sourceId || undefined,
  }));
  return row ? withDates(row, ['generated_at']) : null;
};

export const purgeCalibrationProfilesByWave: StoreMember<[spec: { waveVersion: string; dryRun: boolean }], number> = (brain, spec) =>
  storeCall({ member: 'purgeCalibrationProfilesByWave' }, () => brain.purgeCalibrationProfilesByWave(spec.waveVersion, spec.dryRun));
