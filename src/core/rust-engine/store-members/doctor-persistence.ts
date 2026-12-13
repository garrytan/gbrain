import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

export const listRefusalBreakerRows: Member<'listRefusalBreakerRows'> = async (brain, sourceId, windowHours, threshold, limit) =>
  await storeCall({ member: 'listRefusalBreakerRows', sourceId }, () => brain.listRefusalBreakerRows(sourceId, windowHours, threshold, limit)) as Awaited<ReturnType<BrainEngine['listRefusalBreakerRows']>>;

/** The store orders by slug, then digest and code, in byte order; one slug per write keeps master's slug order (RUST_ENGINE_INTERFACES.md "Text order"). */
export const listSuppressedWriteRows: Member<'listSuppressedWriteRows'> = async (brain, sourceId, windowHours, threshold, limit) =>
  await storeCall({ member: 'listSuppressedWriteRows', sourceId }, () => brain.listRefusalBreakerRows(sourceId, windowHours, threshold, limit)) as Awaited<ReturnType<BrainEngine['listSuppressedWriteRows']>>;
