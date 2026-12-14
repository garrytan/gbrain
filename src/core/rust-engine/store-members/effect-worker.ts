import type { IdleProbeRow, IdleProbeSpec } from '../../engine-sql/persistence-idle-probe.ts';
import type { EffectClaim, EffectClaimRef, MirrorGateRow } from '../../engine-sql/persistence-effect-worker.ts';
import type { GatedMirrorRequest } from '../../engine-sql/persistence-effect-scans.ts';
import { refuseNulText, uuidText, withDates } from '../store-codec.ts';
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

/** True while the effect runs under the token with no recovery; the direct lane is every store write. */
export const renewEffectClaim: StoreMember<[claim: EffectClaimRef, opts?: { direct?: boolean }], boolean> = (brain, claim) =>
  settleEffect(brain, 'renewEffectClaim', claim);

export const advanceEffectRow: Settle<{ slug: string }> = async (brain, claim) => { await settleEffect(brain, 'advanceEffectRow', claim); };
export const retryEffectRow: Settle<{ reason: string; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'retryEffectRow', claim); };
export const retryBusyEffectRow: Settle<{ dataJson: string; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'retryBusyEffectRow', claim); };
export const requeueEffectRow: Settle<{ dataJson: string; reason: string | null; delayMs: number }> = async (brain, claim) => { await settleEffect(brain, 'requeueEffectRow', claim); };
export const parkEffectRow: Settle<{ dataJson: string }> = async (brain, claim) => { await settleEffect(brain, 'parkEffectRow', claim); };
/** Fails a claimed effect with error code `reason` (the store's effect settle, `Settle::Fail`). */
export const failEffectRow: Settle<{ reason: string }> = async (brain, claim) => { await settleEffect(brain, 'failEffectRow', claim); };

/** The withdrawal mirrors that gate these requests; a non-uuid request id refuses as `::uuid[]` does. */
export const readMirrorGateRows: StoreMember<[requestIds: readonly string[]], MirrorGateRow[]> = (brain, requestIds) =>
  storeCall({ member: 'readMirrorGateRows' }, () => brain.readMirrorGateRows([...requestIds])) as Promise<MirrorGateRow[]>;

/** Whether one of these requests has a target parked under `code` that its committed withdrawal mirror re-arms. */
export const hasRearmableTargets: StoreMember<[requestIds: readonly string[], code: string], boolean> = (brain, requestIds, code) =>
  storeCall({ member: 'hasRearmableTargets' }, () => brain.hasRearmableTargets([...requestIds], code)) as Promise<boolean>;

/**
 * The host id as the scans' `$1::uuid` cast reads it: a NUL byte refuses first (22021), then text the cast rejects
 * (22P02) with the Postgres message; any spelling it accepts (braces, no hyphens, upper case) reads as the same host.
 */
function hostUuid(hostId: string): string {
  refuseNulText(hostId);
  return uuidText(hostId);
}

/** The requests whose parked mirror waits only on `gateCode`. */
export const listGatedMirrorRequests: StoreMember<[hostId: string, gateCode: string, allowedCodes: readonly string[]], GatedMirrorRequest[]> = async (brain, hostId, gateCode, allowedCodes) => {
  const host = hostUuid(hostId);
  return await storeCall({ member: 'listGatedMirrorRequests' }, () => brain.listGatedMirrorRequests(host, gateCode, [...allowedCodes])) as GatedMirrorRequest[];
};

/** The due effects with a recovery record on owned worktrees, as `SELECT e.*` rows with their timestamps as Dates. */
export const listEffectRecoveries: StoreMember<[hostId: string, after: string | null, limit: number], Record<string, unknown>[]> = async (brain, hostId, after, limit) => {
  const host = hostUuid(hostId);
  const rows = await storeCall({ member: 'listEffectRecoveries' }, () => brain.listEffectRecoveries(host, after ?? undefined, limit)) as Record<string, unknown>[];
  return rows.map(row => withDates(row, ['updated_at', 'claim_expires_at', 'next_attempt_at']));
};

/** The next effect to claim as its row, or null (the claim's candidate read). */
export const selectClaimableEffect: StoreMember<[hostId: string, deadOwners: readonly string[]], Record<string, unknown> | null> = (brain, hostId, deadOwners) =>
  storeCall({ member: 'selectClaimableEffect' }, () => brain.selectClaimableEffect(hostId, [...deadOwners])) as Promise<Record<string, unknown> | null>;

/** Public receipt states from the existing native journal read; native rows are ordered explicitly by kind. */
export const readRequestEffects: StoreMember<[requestId: string, kind?: 'git' | 'public'], import('../../engine-sql/persistence-effect-scans.ts').RequestEffectState[]> = async (brain, requestId, kind) => {
  const rows = await storeCall({ member: 'readRequestEffects' }, () => brain.readRequestEffects(requestId, kind === 'git' ? 'git' : undefined)) as import('../../engine-sql/persistence-effect-scans.ts').RequestEffectState[];
  return [...rows].sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
};

/** Lane-only preparation endpoint read over the existing native endpoint query. */
export const listLinkEndpointPages: StoreMember<[sourceId: string, slugs: readonly string[], crossSourceSlugs: readonly string[]], import('../../engine-sql/link-endpoints.ts').LinkEndpointPage[]> = (brain, sourceId, slugs, crossSourceSlugs) =>
  storeCall({ member: 'listLinkEndpointPages' }, () => brain.listLinkEndpointPages({ sourceId, slugs: [...slugs], crossSourceSlugs: [...crossSourceSlugs] }));

/** Live alias rows from the existing native source read. */
export const readLiveSlugAliases: StoreMember<[sourceId: string, targets: readonly string[]], import('../../engine-sql/link-endpoints.ts').LiveSlugAlias[]> = (brain, sourceId, targets) =>
  storeCall({ member: 'readLiveSlugAliases' }, () => brain.readLiveSlugAliases(sourceId, [...targets]));

export const readLinkEffectStates: StoreMember<[requestIds: readonly string[]], import('../../engine-sql/persistence-effect-scans.ts').LinkEffectState[]> = (brain, requestIds) =>
  requestIds.length ? storeCall({ member: 'readLinkEffectStates' }, () => brain.readLinkEffectStates([...requestIds])) : Promise.resolve([]);

export const rearmLinksEffects: StoreMember<[opts: import('../../engine-sql/remote-links.ts').LinksRearm], number> = async (brain, opts) => {
  const count: unknown = await storeCall({ member: 'rearmLinksEffects' }, () => brain.rearmLinksEffects({ ...opts, requestIds: [...opts.requestIds], ...(opts.slugs ? { slugs: [...opts.slugs] } : {}) }));
  if (typeof count !== 'number' || !Number.isSafeInteger(count)) {
    throw Object.assign(new Error('rearmLinksEffects expected a safe integer native count'), { code: 'store_corrupt' });
  }
  return count;
};
