import type { BrainEngine } from '../../engine.ts';
import { refuseMember,storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
function wholeIds(member: string, ...lists: readonly (readonly number[])[]): void {
  for (const ids of lists) for (const id of ids) if (!Number.isSafeInteger(id)) refuseMember(member, 'a fact id that is not an integer');
}

export const repointSupersededToKept: Member<'repointSupersededToKept'> = async (brain, ids, keeps) => {
  wholeIds('repointSupersededToKept', ids, keeps);
  await storeCall({ member: 'repointSupersededToKept' }, () => brain.repointSupersededToKept({ ids, keeps }));
};

export const clearOntologySlots: Member<'clearOntologySlots'> = async (brain, ids) => {
  wholeIds('clearOntologySlots', ids);
  await storeCall({ member: 'clearOntologySlots' }, () => brain.clearOntologySlots({ ids }));
};

export const deleteRekeyLosers: Member<'deleteRekeyLosers'> = async (brain, ids) => {
  wholeIds('deleteRekeyLosers', ids);
  await storeCall({ member: 'deleteRekeyLosers' }, () => brain.deleteRekeyLosers({ ids }));
};
