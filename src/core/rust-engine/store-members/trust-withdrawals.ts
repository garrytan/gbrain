import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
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
