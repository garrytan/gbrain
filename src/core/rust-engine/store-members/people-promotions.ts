/** Receipt storage never substitutes an empty result for a failed native read. */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const readPeoplePromotionReceipt: Member<'readPeoplePromotionReceipt'> = (brain, q) =>
  storeCall({ member: 'readPeoplePromotionReceipt' }, () => brain.readPeoplePromotionReceipt(q));
export const listPendingPeoplePromotions: Member<'listPendingPeoplePromotions'> = (brain, sourceIds) =>
  storeCall({ member: 'listPendingPeoplePromotions' }, () => brain.listPendingPeoplePromotions({ sourceIds: sourceIds ?? null }));
export const insertPeoplePromotionReceipt: Member<'insertPeoplePromotionReceipt'> = (brain, row) =>
  storeCall({ member: 'insertPeoplePromotionReceipt' }, () => brain.insertPeoplePromotionReceipt(row));
export const patchPeoplePromotionReceipt: Member<'patchPeoplePromotionReceipt'> = (brain, id, patch) =>
  storeCall({ member: 'patchPeoplePromotionReceipt' }, () => brain.patchPeoplePromotionReceipt({ id, ...patch }));
export const acquirePeoplePromotionLease: Member<'acquirePeoplePromotionLease'> = (brain, id, holder) =>
  storeCall({ member: 'acquirePeoplePromotionLease' }, () => brain.acquirePeoplePromotionLease({ id, holder }));
export const releasePeoplePromotionLease: Member<'releasePeoplePromotionLease'> = (brain, id, holder) =>
  storeCall({ member: 'releasePeoplePromotionLease' }, () => brain.releasePeoplePromotionLease({ id, holder }));
