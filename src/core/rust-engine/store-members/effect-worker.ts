import type { IdleProbeRow, IdleProbeSpec } from '../../engine-sql/persistence-idle-probe.ts';
import type { EffectClaim } from '../../engine-sql/persistence-effect-worker.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
export const stampEffectClaim: StoreMember<[claim: EffectClaim], Record<string, unknown> | null> = async (brain, claim) => {
  const row = await storeCall({ member: 'stampEffectClaim' }, () => brain.stampEffectClaim({ ...claim, id: String(claim.id) })) as Record<string, unknown> | null;
  return row === null ? null : withDates(row, ['updated_at', 'claim_expires_at', 'next_attempt_at']);
};

export const probeIdleWork: StoreMember<[spec: IdleProbeSpec, opts?: { signal?: AbortSignal; lane?: unknown; direct?: boolean }], IdleProbeRow | null> =
  (brain, spec) => storeCall({ member: 'probeIdleWork' }, () => brain.probeIdleWork({
    hostId: spec.hostId, excludedRoots: [...spec.excludedRoots], publishing: spec.publishing, retryingTopologies: [...spec.retryingTopologies],
    laneRoots: [...spec.laneRoots], cursor: { after: { ...spec.cursor.after }, highWater: spec.cursor.highWater },
    abandonedBefore: spec.abandonedBefore, foregroundPriority: spec.foregroundPriority, effectsPaused: spec.effectsPaused,
  }));
