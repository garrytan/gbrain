import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
import type { BeliefSuppression } from '../../engine-sql/belief-ledger.ts';
export const readBeliefRedactions: Member<'readBeliefRedactions'> = (brain, sourceId, subjectKeys, fieldHashes) =>
  storeCall({ member: 'readBeliefRedactions', sourceId },
    () => brain.readBeliefRedactions({ sourceId, subjectKeys: [...subjectKeys], fieldHashes: [...fieldHashes] }));

interface TombstoneAnswer { fps: string[] }

export const readBeliefTombstones: Member<'readBeliefTombstones'> = async (brain, sourceId, factFps, takeFps) => {
  const answer = await storeCall({ member: 'readBeliefTombstones', sourceId },
    () => brain.readBeliefTombstones({ sourceId, factFps: [...factFps], takeFps: [...takeFps] })) as TombstoneAnswer;
  return answer.fps;
};

/** The sources with a belief event about `subjectKey` in their current incarnation, by id (the store's belief history). */
export const listCoveredSources: Member<'listCoveredSources'> = (brain, subjectKey) =>
  storeCall({ member: 'listCoveredSources' }, () => brain.listCoveredSources(subjectKey));
