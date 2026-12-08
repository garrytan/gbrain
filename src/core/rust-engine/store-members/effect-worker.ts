import type { EffectClaim } from '../../engine-sql/persistence-effect-worker.ts';
import { storeCall, type StoreMember } from './common.ts';
export const stampEffectClaim: StoreMember<[claim: EffectClaim], Record<string, unknown> | null> = (brain, claim) =>
  storeCall({ member: 'stampEffectClaim' }, () => brain.stampEffectClaim({ ...claim, id: String(claim.id) }));
