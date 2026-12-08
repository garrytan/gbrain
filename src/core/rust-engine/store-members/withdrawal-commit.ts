/**
 * The statements a forget's withdrawal commits (recordFactWithdrawal, src/core/facts/withdrawal.ts; forget-prepare.ts)
 * and the `fact_withdrawn` refusal reads (factWithdrawnRefusal, src/core/facts/single-prepare.ts), over
 * `rust/crates/gbrain-store/src/trust/withdrawal_commit.rs`: `lockFactForWithdrawal`, `queueWithdrawalReview`,
 * `listSegmentedPagesBySlug`, `bumpWithdrawnPageRevisions`, `readPageRevisions`, `appendFactForgetReason`,
 * `readFactWithdrawnRow` and `readFactWithdrawnBacking`. One store call reads under the store's own lock, so
 * `lockFactForWithdrawal`'s FOR UPDATE changes nothing here. `withdrawn_at` comes back as ISO text.
 *
 * Refused (`engine_capability_missing`): a fact or page id that is not an integer, and, under the remote provenance
 * floor (`lockFactForWithdrawal`'s `remoteFloor`, `readFactWithdrawnRow`'s `excludePrivate`, and
 * `readFactWithdrawnBacking` always), a floor the store does not model (storeRemoteFloor, memory-mutation-reads.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function requireInteger(member: string, what: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${what} that is not an integer`);
}

export const appendFactForgetReason: Member<'appendFactForgetReason'> = (brain, id, sourceId, note) => {
  requireInteger('appendFactForgetReason', 'fact id', id);
  return storeCall({ member: 'appendFactForgetReason', sourceId }, () => brain.appendFactForgetReason(id, sourceId, note));
};
