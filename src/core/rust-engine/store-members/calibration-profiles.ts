/**
 * Calibration profile members (BrainEngine getLatestCalibrationProfile, isCalibrationProfileUnchanged,
 * insertCalibrationProfile, readVoiceGateHealth, purgeCalibrationProfilesByWave). The store keeps the
 * `calibration_profiles` rows (rust/docs/store/calibration-profiles.md); timestamps cross the binding as ISO strings
 * and come back as `Date`s, and `id` is text.
 */
import type { CalibrationProfileUnchangedSpec, VoiceGateHealth } from '../../engine-sql/calibration-profiles.ts';
import { storeCall, type StoreMember } from './common.ts';

export const isCalibrationProfileUnchanged: StoreMember<[spec: CalibrationProfileUnchangedSpec], boolean> = (brain, spec) =>
  storeCall({ member: 'isCalibrationProfileUnchanged' }, () => brain.isCalibrationProfileUnchanged(spec));

export const readVoiceGateHealth: StoreMember<[spec: { sourceIds?: readonly string[] }], VoiceGateHealth> = (brain, spec) =>
  storeCall({ member: 'readVoiceGateHealth' }, () => brain.readVoiceGateHealth(spec.sourceIds ? [...spec.sourceIds] : undefined));
