import type {BrainEngine} from '../../engine.ts';
import {privacyAliasSql,privateSnapshotFilterFragment} from '../../search/private-visibility.ts';
import {storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
const honorAliases = (): boolean => privateSnapshotFilterFragment('h').includes(privacyAliasSql('h'));

export const listPurgeOrigins: Member<'listPurgeOrigins'> = (brain, ids, recheckParked) =>
  storeCall({ member: 'listPurgeOrigins' }, () => brain.listPurgeOrigins([...ids], recheckParked, honorAliases()));

export const releaseStaleOriginParkHolds: Member<'releaseStaleOriginParkHolds'> = async (brain, op) => {
  await storeCall({ member: 'releaseStaleOriginParkHolds' }, () => brain.releaseStaleOriginParkHolds(op));
};
