/**
 * Part 8 (8.5): the Rust store adapters for the members in engine-members/part8-85.ts (trust tiers, beliefs,
 * contradictions, the decide store and withdrawals).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const mintBeliefLifetime: Member<'mintBeliefLifetime'> = (brain, mint) =>
  storeCall({ member: 'mintBeliefLifetime', sourceId: mint.sourceId }, () => brain.mintBeliefLifetime(mint));
