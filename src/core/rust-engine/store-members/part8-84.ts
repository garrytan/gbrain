/** Part 8 (8.4) members (engine-members/part8-84.ts): the Rust store adapters. Export only BrainEngine members from this file (index.ts spreads the whole module). */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const hasFactWithdrawalForSubject: Member<'hasFactWithdrawalForSubject'> = (brain, sourceId, subject) =>
  storeCall({ member: 'hasFactWithdrawalForSubject', sourceId }, () => brain.hasFactWithdrawalForSubject(sourceId, subject));
