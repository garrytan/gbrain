/** People promotion receipts have only raw-SQL writers, which Rust refuses; no native receipt storage exists. */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** Receipt health stays unknown until native storage supplies the same evidence as SQL. */
export const listPendingPeoplePromotionReceipts: Member<'listPendingPeoplePromotionReceipts'> = async (_brain, _sourceIds) => {
  return refuseMember('listPendingPeoplePromotionReceipts', 'people promotion receipt storage requires a typed reader');
};
