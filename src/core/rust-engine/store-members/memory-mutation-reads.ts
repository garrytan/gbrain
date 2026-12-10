import type { FactWithdrawalClaim, BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const readSourceWriteRow: Member<'readSourceWriteRow'> = (brain, sourceId) =>
  storeCall({ member: 'readSourceWriteRow' }, () => brain.readSourceWriteRow(sourceId));

export const readFactWithdrawalClaim: Member<'readFactWithdrawalClaim'> = (brain, spec) => {
  const member = 'readFactWithdrawalClaim';
  if (!Number.isSafeInteger(spec.id)) refuseMember(member, 'a fact id that is not an integer');
  if (spec.remoteFloor) refuseMember(member, 'a remote provenance floor not yet ported to this slice');
  const remoteFloor = null;
  return storeCall({ member }, () => brain.readFactWithdrawalClaim({
    id: spec.id, sourceId: spec.sourceId, worldOnly: spec.worldOnly, memberPage: spec.memberPage, remoteFloor,
  })) as Promise<FactWithdrawalClaim | null>;
};

export const readSourceLocalPath: Member<'readSourceLocalPath'> = async (brain, sourceId) =>
  (await storeCall({ member: 'readSourceLocalPath', sourceId }, () => brain.readSourceLocalPath(sourceId))) ?? null;
