import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const hasCoveringFactWithdrawal: Member<'hasCoveringFactWithdrawal'> = (brain, sourceId, visibility, factHash, claim, subject) =>
  storeCall({ member: 'hasCoveringFactWithdrawal', sourceId }, () => brain.hasCoveringFactWithdrawal(sourceId, visibility, factHash, claim, subject));

export const isFactWithdrawn: Member<'isFactWithdrawn'> = (brain, sourceId, visibility, claim, entitySlug, memberPage) =>
  storeCall({ member: 'isFactWithdrawn', sourceId }, () => brain.isFactWithdrawn(sourceId, visibility ?? null, claim, entitySlug ?? null, memberPage ?? null));

function requireInteger(member: string, what: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${what} that is not an integer`);
}

export const appendFactForgetReason: Member<'appendFactForgetReason'> = (brain, id, sourceId, note) => {
  requireInteger('appendFactForgetReason', 'fact id', id);
  return storeCall({ member: 'appendFactForgetReason', sourceId }, () => brain.appendFactForgetReason(id, sourceId, note));
};

export const moveFactWithdrawalSubject: Member<'moveFactWithdrawalSubject'> = (brain, sourceId, oldSlug, newSlug) =>
  storeCall({ member: 'moveFactWithdrawalSubject', sourceId }, () => brain.moveFactWithdrawalSubject(sourceId, oldSlug, newSlug));

export const insertFactWithdrawal: Member<'insertFactWithdrawal'> = (brain, sourceId, visibility, claim, subject, withdrawnAt) => {
  throwIfRequestAborted(); // a cancelled request writes no withdrawal, as the Postgres member's executor refuses it
  return storeCall({ member: 'insertFactWithdrawal', sourceId }, () => brain.insertFactWithdrawal(sourceId, visibility, claim, subject, withdrawnAt ?? null));
};

/** The earliest withdrawal of each fence row (engine-sql/trust-withdrawals.ts), from the store's withdrawal ledger (rust/crates/gbrain-store/src/trust/withdrawals.rs). */
export const listFactWithdrawalDates: Member<'listFactWithdrawalDates'> = async (brain, sourceId, claims, subject) => {
  if (!claims.length) return [];
  const rows: { row_num: number; withdrawn_at: string }[] = await storeCall({ member: 'listFactWithdrawalDates', sourceId },
    () => brain.listFactWithdrawalDates(sourceId, claims.map(c => ({ row_num: c.row_num, claim: c.claim, visibility: c.visibility })), subject ?? null));
  return rows.map(row => withDates(row, ['withdrawn_at']) as unknown as { row_num: number; withdrawn_at: Date });
};

/** The malformed-fence withdrawal check (engine-sql/withdrawal-fence.ts), from the store's withdrawal and fact purge ledgers (rust/crates/gbrain-store/src/facts/withdrawal_fence.rs). */
export const hasWithdrawnFenceClaim: Member<'hasWithdrawnFenceClaim'> = async (brain, sourceId, claims, subject) => {
  if (!claims.length) return false;
  return storeCall({ member: 'hasWithdrawnFenceClaim', sourceId }, () => brain.hasWithdrawnFenceClaim(sourceId, claims.map(c => ({ claim: c.claim, visibility: c.visibility })), subject));
};
