/** People promotion receipts have only raw-SQL writers, which Rust refuses; no native receipt storage exists. */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, type StoreMember } from './common.ts';
import { STORE_ABSENT_PROBE_TABLES } from './purge-absent-stores.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** Absence, not a present-empty receipt table. A future store port must supply the real read at the same time. */
export const listPendingPeoplePromotionReceipts: Member<'listPendingPeoplePromotionReceipts'> = async (_brain, _sourceIds) => {
  if (!STORE_ABSENT_PROBE_TABLES.has('people_promotion_receipts')) {
    refuseMember('listPendingPeoplePromotionReceipts', 'people promotion receipt storage requires a typed reader');
  }
  return null;
};
