import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const readDerivationPurgeState: Member<'readDerivationPurgeState'> = (brain, requestId) =>
  storeCall({ member: 'readDerivationPurgeState' }, () => brain.readDerivationPurgeState({ requestId })) as ReturnType<Member<'readDerivationPurgeState'>>;

export const recordDerivationPurgeRow: Member<'recordDerivationPurgeRow'> = async (brain, row) => {
  await storeCall({ member: 'recordDerivationPurgeRow' }, () => brain.recordDerivationPurgeRow({
    requestId: row.requestId, sourceId: row.sourceId, needles: [...row.needles], patterns: [...row.patterns], pageIds: [...row.pageIds] }));
};
