import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
function wholeId(member: string, id: number | null): void {
  if (id !== null && !Number.isSafeInteger(id)) refuseMember(member, 'an id that is not a whole number');
}

export const readFactActivity: Member<'readFactActivity'> = async (brain, id, sourceId) => {
  wholeId('readFactActivity', id);
  return storeCall({ member: 'readFactActivity', sourceId }, () => brain.readFactActivity({ id, sourceId }));
};
