import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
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

export const readLegacyClaimFingerprints: Member<'readLegacyClaimFingerprints'> = async () =>
  refuseMember('readLegacyClaimFingerprints', 'legacy claim fingerprints, which the store does not retain');
