import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

/** Every active source bound to a worktree, with the worktree's owner host, in source id (byte) order. */
export const listSourceBindingsForMovement: Member<'listSourceBindingsForMovement'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listSourceBindingsForMovement' }, () => brain.movementBindingRows(sourceIds === null ? undefined : [...sourceIds])) as Awaited<ReturnType<BrainEngine['listSourceBindingsForMovement']>>;
