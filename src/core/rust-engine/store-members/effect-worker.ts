/**
 * The effect worker statements the Rust store answers (engine-sql/persistence-effect-worker.ts): the claim stamp
 * (stampEffectClaim), the recovery's claim stamp (claimEffectRecovery), the lease renewal (renewEffectClaim), the statements that settle a claim (advanceEffectRow,
 * completeEffectRow, retryEffectRow, retryBusyEffectRow, requeueEffectRow, parkEffectRow, failEffectRow) and the
 * withdrawal-mirror gate read (readMirrorGateRows), the effect guard's locks (lockEffectGuard), the re-arm probe
 * (hasRearmableTargets) and the consumer's idle probe (probeIdleWork).
 *
 * Each settle statement matches only the effect still claimed under the token, as the Postgres `WHERE id=$1 AND
 * execution_token=$2::uuid` does, and refuses the arguments the Postgres casts refuse (an id that is not a bigint, a
 * token that is not a uuid, JSON that does not parse). The store runs every statement in its own write, so the direct
 * lane changes nothing here.
 *
 * What each member answers and why: rust/docs/store/persistence.md ("Effect worker").
 */
import type { EffectClaim } from '../../engine-sql/persistence-effect-worker.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The claimed row, or null when no effect has the id. */
export const stampEffectClaim: StoreMember<[claim: EffectClaim], Record<string, unknown> | null> = (brain, claim) =>
  storeCall({ member: 'stampEffectClaim' }, () => brain.stampEffectClaim({ ...claim, id: String(claim.id) }));
