import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const registerPurgeRedaction: Member<'registerPurgeRedaction'> = async (brain, row) => {
  await storeCall({ member: 'registerPurgeRedaction', sourceId: row.sourceId }, () => brain.registerPurgeRedaction(row));
};

export const releasePurgeRedactionsForField: Member<'releasePurgeRedactionsForField'> = (brain, row) =>
  storeCall({ member: 'releasePurgeRedactionsForField', sourceId: row.sourceId }, () => brain.releasePurgeRedactionsForField(row));
