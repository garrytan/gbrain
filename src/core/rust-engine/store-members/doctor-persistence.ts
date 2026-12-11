import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

export const listRefusalBreakerRows: Member<'listRefusalBreakerRows'> = async (brain, sourceId, windowHours, threshold, limit) =>
  await storeCall({ member: 'listRefusalBreakerRows', sourceId }, () => brain.listRefusalBreakerRows(sourceId, windowHours, threshold, limit)) as Awaited<ReturnType<BrainEngine['listRefusalBreakerRows']>>;
