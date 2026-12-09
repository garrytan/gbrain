import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listActiveFactsForEntity: Member<'listActiveFactsForEntity'> = (brain, sourceId, entitySlug, limit) =>
  storeCall({ member: 'listActiveFactsForEntity' }, () => brain.listActiveFactsForEntity({ sourceId, entitySlug, limit }));

export const readFactSubject: Member<'readFactSubject'> = (brain, id) =>
  storeCall({ member: 'readFactSubject' }, () => brain.readFactSubject(id));

export const maxFenceRowNum: Member<'maxFenceRowNum'> = (brain, sourceId, slug) =>
  storeCall({ member: 'maxFenceRowNum' }, () => brain.maxFenceRowNum({ sourceId, slug }));
