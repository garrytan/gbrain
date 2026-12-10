import type { BrainEngine } from '../../engine.ts';
import { isConnectorSourceKind } from '../../persistence/connector-kinds.ts';
import { sourceConfigText } from '../../source-rows.ts';
import { OWNER_TIER_FLOOR } from '../../trust/tier.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The non-connector sources of `mode` (see the statement), from the store's source records. */
export const listTrustClaimTargets: Member<'listTrustClaimTargets'> = async (brain, mode, sourceIds) => {
  const rows = await storeCall({ member: 'listTrustClaimTargets' }, () => brain.listDoctorSources()) as { id: string; config: Record<string, unknown> }[];
  const owned = rows.filter((s) => !isConnectorSourceKind(sourceConfigText(s.config, 'kind') ?? ''));
  const isClaimed = (s: { config: Record<string, unknown> }): boolean => 'trust_claimed_at' in s.config && sourceConfigText(s.config, 'trust_tier') === OWNER_TIER_FLOOR;
  const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (mode === 'owned') return owned.map((s) => ({ id: s.id, claimed: isClaimed(s) }));
  if (mode === 'named') return owned.filter((s) => (sourceIds ?? []).includes(s.id)).sort(byId).map((s) => ({ id: s.id, claimed: isClaimed(s) }));
  return owned.filter(isClaimed).sort(byId).map((s) => ({ id: s.id, claimed: true }));
};
