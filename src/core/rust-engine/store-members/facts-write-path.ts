import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listLivePageTitles: Member<'listLivePageTitles'> = async (brain, sourceId, slugs) => {
  if (!slugs.length) return [];
  return storeCall({ member: 'listLivePageTitles' }, () => brain.listLivePageTitles({ sourceId, slugs: [...slugs] }));
};

export const computeFactFingerprints: Member<'computeFactFingerprints'> = async (brain, texts) => {
  if (!texts.length) return [];
  return storeCall({ member: 'computeFactFingerprints' }, () => brain.computeFactFingerprints([...texts]));
};
