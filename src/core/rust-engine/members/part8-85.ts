/** The part 8.5 members (engine-members/part8-85.ts, part56-carried-85.ts): trust tiers, beliefs, contradictions, the decide store and withdrawals. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART885_MEMBERS = {
  // The belief ledger's page lifetimes (trust/belief_lifetimes.rs).
  mintBeliefLifetime: 'belief_ledger',
  countBeliefBaselineSlugs: 'belief_ledger',
  hasBeliefBaseline: 'belief_ledger',
  insertBeliefRedaction: 'belief_ledger',
  listBeliefBaselinePending: 'belief_ledger',
  listBeliefDriftCandidates: 'belief_ledger',
  readLatestBeliefCoverage: 'belief_ledger',
  readMovedBeliefLifetimes: 'belief_ledger',
  readNewestBeliefEvent: 'belief_ledger',
  releaseBeliefRedactions: 'belief_ledger',
  renameBeliefLifetime: 'belief_ledger',
  // part8-85 carried: part 5/6 members its callers call
  listOrphanLifetimes: 'belief_ledger',
  readBeliefCoverageEvents: 'belief_ledger',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
