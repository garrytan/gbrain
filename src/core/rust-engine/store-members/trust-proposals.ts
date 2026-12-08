/**
 * Trust decisions: the `trust_proposals` members (BrainEngine insertTrustProposal, getTrustProposal, listTrustProposals,
 * pendingTrustProposalsFor, updatePendingTrustProposalAfter, transitionTrustProposal), over
 * `rust/crates/gbrain-store/src/trust/proposals.rs`. The store returns rows with the `SELECT *` column names and ISO times;
 * `normalizeTrustProposal` turns them into the rows the SQL engines return. The proposer principal and write request read
 * NULL on the store (rust/docs/store/trust.md, "Trust proposals"). `listPendingContradictions` reads the pending
 * `decide_proposals` (the store keeps them under the eval-capture family) with their two facts.
 * `listUnreadablePrivacyHoldIds` sends the store what widens the caller's world-only
 * fact reads (storeVisibility, store-members/fact-visibility.ts): a caller the store cannot model refuses there.
 */
import type { BrainEngine } from '../../engine.ts';
import { normalizeTrustProposal } from '../../engine-sql/trust-proposals.ts';
import { storeCall, type StoreMember } from './common.ts';
import { storeVisibility } from './fact-visibility.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const rows = (value: unknown) => (value as Array<Record<string, unknown>>).map(normalizeTrustProposal);

export const listUnreadablePrivacyHoldIds: Member<'listUnreadablePrivacyHoldIds'> = async (brain, ids) => {
  if (!ids.length) return [];
  const widen = storeVisibility('listUnreadablePrivacyHoldIds', ['world']).widen ?? { privateFactSources: [] };
  const out: number[] = await storeCall({ member: 'listUnreadablePrivacyHoldIds' },
    () => brain.listUnreadablePrivacyHoldIds({ ids: ids.map(Number), widen }));
  return out.map(Number);
};

export const pendingTrustProposalsFor: Member<'pendingTrustProposalsFor'> = async (brain, table, id) =>
  rows(await storeCall({ member: 'pendingTrustProposalsFor' }, () => brain.pendingTrustProposalsFor(table, id)));
