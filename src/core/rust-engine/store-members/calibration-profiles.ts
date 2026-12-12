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
  const scope = {
    sourceIds: spec.sourceIds ? [...spec.sourceIds] : undefined,
    sourceId: spec.sourceIds ? undefined : spec.sourceId || undefined,
  };
  const read = async (holder: string | undefined): Promise<CalibrationProfileRow | null> => {
    const row: CalibrationProfileRow | null = await storeCall({ member: 'getLatestCalibrationProfile' }, () => brain.getLatestCalibrationProfile({ holder, ...scope }));
    return row ? withDates(row, ['generated_at']) : null;
  };
  // Owner-holder aliases (two or more, `holders` wins over `holder`): the newest profile of any of them, `generated_at`
  // then `id` descending as the SQL orders them. The store keeps one holder per call.
  if (spec.holders && spec.holders.length > 1) {
    let best: CalibrationProfileRow | null = null;
    for (const holder of new Set(spec.holders)) {
      const row = await read(holder);
      if (row && (!best || row.generated_at > best.generated_at || (row.generated_at.getTime() === best.generated_at.getTime() && BigInt(row.id) > BigInt(best.id)))) best = row;
    }
    return best;
  }
  return read(spec.holder ?? undefined);
};

export const purgeCalibrationProfilesByWave: StoreMember<[spec: { waveVersion: string; dryRun: boolean }], number> = (brain, spec) =>
  storeCall({ member: 'purgeCalibrationProfilesByWave' }, () => brain.purgeCalibrationProfilesByWave(spec.waveVersion, spec.dryRun));
