/** The part 8.5 members (engine-members/part8-85.ts): trust tiers, beliefs, contradictions, the decide store and withdrawals. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART885_MEMBERS = {
  // The belief ledger's page lifetimes (trust/belief_lifetimes.rs).
  mintBeliefLifetime: 'belief_ledger',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
