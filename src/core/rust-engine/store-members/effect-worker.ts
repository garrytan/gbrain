import type { IdleProbeRow, IdleProbeSpec } from '../../engine-sql/persistence-idle-probe.ts';
import type { EffectClaim, EffectClaimRef, MirrorGateRow } from '../../engine-sql/persistence-effect-worker.ts';
import { withDates } from '../store-codec.ts';
import { settleEffect, storeCall, type StoreMember } from './common.ts';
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

type Settle<Extra> = StoreMember<[claim: EffectClaimRef & Extra], void>;

export const advanceEffectRow: Settle<{ slug: string }> = async (brain, claim) => { await settleEffect(brain, 'advanceEffectRow', claim); };
export const retryEffectRow: Settle<{ reason: string; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'retryEffectRow', claim); };
export const retryBusyEffectRow: Settle<{ dataJson: string; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'retryBusyEffectRow', claim); };
export const requeueEffectRow: Settle<{ dataJson: string; reason: string | null; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'requeueEffectRow', claim); };
export const parkEffectRow: Settle<{ dataJson: string }> = async (brain, claim) => { await settleEffect(brain, 'parkEffectRow', claim); };

/** The withdrawal mirrors that gate these requests; a non-uuid request id refuses as `::uuid[]` does. */
export const readMirrorGateRows: StoreMember<[requestIds: readonly string[]], MirrorGateRow[]> = (brain, requestIds) =>
  storeCall({ member: 'readMirrorGateRows' }, () => brain.readMirrorGateRows([...requestIds])) as Promise<MirrorGateRow[]>;

/** The next effect to claim as its row, or null (the claim's candidate read). */
export const selectClaimableEffect: StoreMember<[hostId: string, deadOwners: readonly string[]], Record<string, unknown> | null> = (brain, hostId, deadOwners) =>
  storeCall({ member: 'selectClaimableEffect' }, () => brain.selectClaimableEffect(hostId, [...deadOwners])) as Promise<Record<string, unknown> | null>;

/** The effects with a recovery due; the store keeps no worktree recovery here, so the scan answers no row. */
export const listEffectRecoveries: StoreMember<[hostId: string, after: string | null, limit: number], Record<string, unknown>[]> = (brain, hostId, after, limit) =>
  storeCall({ member: 'listEffectRecoveries' }, () => brain.listEffectRecoveries(hostId, after, limit)) as Promise<Record<string, unknown>[]>;
