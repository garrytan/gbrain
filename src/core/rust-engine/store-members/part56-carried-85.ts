/**
 * Part 5/6 members the 8.5 callers call, carried from the part 5/6 donor: the Rust store adapters. Export only BrainEngine
 * members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import type { BeliefCoverageEventRow } from '../../engine-sql/belief-ledger.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listOrphanLifetimes: Member<'listOrphanLifetimes'> = (brain, sourceId, limit, deep) =>
  storeCall({ member: 'listOrphanLifetimes', sourceId }, () => brain.listOrphanLifetimes(sourceId, Math.min(Math.max(1, Math.floor(limit)), 2 ** 31 - 1), deep)) as ReturnType<BrainEngine['listOrphanLifetimes']>;

export const readBeliefCoverageEvents: StoreMember<[sourceId: string], BeliefCoverageEventRow[]> = async (brain, sourceId) =>
  (await storeCall({ member: 'readBeliefCoverageEvents' }, () => brain.readBeliefCoverageEvents(sourceId))) as BeliefCoverageEventRow[];
