/**
 * The facts members a remember, a proposal review, a page retire and a recall by id use, served from the facts store
 * (rust/crates/gbrain-store/src/facts/remember_reads.rs): `readFactEntitySlugById`, `readSupersessionReplacement`,
 * `linkSupersededFact`, `listFactsToRetireFromPage`, `listFactRowsByIds`, `readFactVisibility`,
 * `readFactActivity`, `readReviewAcceptedMark`, `readPairFactRow`, `expireSupersededFact`, `retireSupersededFact`, `restoreSupersededFact`,
 * `readReplacementTarget`, `readMemberPageWithdrawal` and `readClaimWithdrawal` (src/core/engine-sql/facts-trust.ts,
 * facts-recall.ts).
 *
 * An id that is not a whole number refuses rather than guess at PGLite's `bigint` error, and so does a time that is not
 * an ISO instant: the callers pass ids from rows and `toISOString()` text, so the refusal is a guard, never a path they
 * take. Two exceptions answer as Postgres does: `readReplacementTarget` fails a fractional id with the bigint cast error,
 * and `expireSupersededFact` / `restoreSupersededFact` read Postgres timestamp text (`2026-03-01 00:00:00+00`). `readReplacementTarget` and `readClaimWithdrawal` under `excludePrivate` serve the remote provenance floor
 * (`storeFloorPolicy`: no caller record, or a member, owner or unrestricted record), and `readMemberPageWithdrawal` the
 * page policy of a page's member, or the owner read rule for the brain owner (`storeMemberReadPolicy`); any other
 * caller refuses.
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function wholeId(member: string, id: number | null): void {
  if (id !== null && !Number.isSafeInteger(id)) refuseMember(member, 'an id that is not a whole number');
}

export const readFactEntitySlugById: Member<'readFactEntitySlugById'> = async (brain, id) => {
  wholeId('readFactEntitySlugById', id);
  return storeCall({ member: 'readFactEntitySlugById' }, () => brain.readFactEntitySlugById({ id }));
};

export const readFactActivity: Member<'readFactActivity'> = async (brain, id, sourceId) => {
  wholeId('readFactActivity', id);
  return storeCall({ member: 'readFactActivity', sourceId }, () => brain.readFactActivity({ id, sourceId }));
};

export const retireSupersededFact: Member<'retireSupersededFact'> = async (brain, q) => {
  wholeId('retireSupersededFact', Number(q.oldId));
  wholeId('retireSupersededFact', q.newId);
  return storeCall({ member: 'retireSupersededFact', sourceId: q.sourceId }, () => brain.retireSupersededFact({ oldId: Number(q.oldId), sourceId: q.sourceId,
    newId: q.newId, until: q.until === null ? null : q.until.toISOString() }));
};
