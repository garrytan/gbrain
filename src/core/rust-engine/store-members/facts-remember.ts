/**
 * The facts members a remember, a proposal review, a page retire and a recall by id use, served from the facts store
 * (rust/crates/gbrain-store/src/facts/remember_reads.rs): `readFactActivity`, `listFactsToRetireFromPage`,
 * `readFactVisibility`, `readReplacementTarget`, `readMemberPageWithdrawal` and `readClaimWithdrawal`
 * (src/core/engine-sql/facts-trust.ts).
 *
 * An id that is not a whole number refuses rather than guess at PGLite's `bigint` error. One exception answers as
 * Postgres does: `readReplacementTarget` fails a fractional id with the bigint cast error. `readReplacementTarget` and
 * `readClaimWithdrawal` under `excludePrivate` serve the remote provenance floor (`storeFloorPolicy`: no caller record,
 * or a member, owner or unrestricted record), and `readMemberPageWithdrawal` the page policy of a page's member, or the
 * owner read rule for the brain owner (`storeMemberReadPolicy`); any other caller refuses.
 */
import type { BrainEngine } from '../../engine.ts';
import { ACCESS_ID_RE } from '../../access/principals.ts';
import type { ReplacementTargetRow } from '../../engine-sql/facts-trust.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refusing } from './constraint-errors.ts';
import { refuseUnmodelledLineage, storeFloorPolicy, storeMemberReadPolicy } from './private-provenance.ts';
import { FACT_DATES, withVector } from './fact-codec.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;

function wholeId(member: string, id: number | null): void {
  if (id !== null && !Number.isSafeInteger(id)) refuseMember(member, 'an id that is not a whole number');
}

/** A bigint id: a fraction fails as Postgres fails the `bigint` cast (22P02); NaN, an infinity or past 2^53 refuses. */
function bigintId(member: string, id: number): void {
  if (Number.isSafeInteger(id)) return;
  if (Number.isFinite(id) && Math.abs(id) <= Number.MAX_SAFE_INTEGER) {
    throw Object.assign(new Error(`invalid input syntax for type bigint: "${String(id)}"`), { code: '22P02' });
  }
  refuseMember(member, 'an id that is not a whole number');
}

const fact = (row: Row): Row => withDates(withVector(row), FACT_DATES);

export const listFactsToRetireFromPage: Member<'listFactsToRetireFromPage'> = async (brain, sourceId, session, slug, pattern) =>
  storeCall({ member: 'listFactsToRetireFromPage', sourceId }, () => brain.listFactsToRetireFromPage({ sourceId, session, slug, pattern }));

export const readFactVisibility: Member<'readFactVisibility'> = async (brain, id, sourceId) => {
  wholeId('readFactVisibility', id);
  return storeCall({ member: 'readFactVisibility', sourceId }, () => brain.readFactVisibility({ id, sourceId }));
};

export const readFactActivity: Member<'readFactActivity'> = async (brain, id, sourceId) => {
  wholeId('readFactActivity', id);
  return storeCall({ member: 'readFactActivity', sourceId }, () => brain.readFactActivity({ id, sourceId }));
};

export const readReplacementTarget: Member<'readReplacementTarget'> = async (brain, q) => {
  bigintId('readReplacementTarget', q.targetId);
  const excludePrivate = q.excludePrivate ? storeFloorPolicy('readReplacementTarget') : undefined;
  await refuseUnmodelledLineage(brain, 'readReplacementTarget', excludePrivate);
  const row: Row | null = await storeCall({ member: 'readReplacementTarget', sourceId: q.sourceId }, () =>
    brain.readReplacementTarget({ targetId: q.targetId, sourceId: q.sourceId, excludePrivate, ownPage: q.ownPage ?? null, lock: q.lock ?? false }));
  return row ? (fact(row) as unknown as ReplacementTargetRow) : null;
};

export const readMemberPageWithdrawal: Member<'readMemberPageWithdrawal'> = async (brain, q) => {
  // The SQL owner policy is FALSE without a valid member identity.
  // Keep the own-page exception without reading unrelated backing pages.
  const memberId = q.identity.find(p => p.startsWith('member:'))?.slice(7);
  const denyOtherPages = q.owner && (!memberId || !ACCESS_ID_RE.test(memberId));
  const policy = storeMemberReadPolicy('readMemberPageWithdrawal', denyOtherPages ? { ...q, owner: false } : q);
  // The owner-only refusals and the seeded-copy / comparison-stamp rule both live in refuseUnmodelledLineage, the
  // same rule every other policy-scoped member follows (this used to hand-roll only the seeded-copy check).
  await refuseUnmodelledLineage(brain, 'readMemberPageWithdrawal', policy);
  return storeCall({ member: 'readMemberPageWithdrawal', sourceId: q.sourceId }, () =>
    brain.readMemberPageWithdrawal({ sourceId: q.sourceId, visibility: q.visibility, fact: q.fact, entitySlug: q.entitySlug ?? null, page: q.page, owner: q.owner, policy, denyOtherPages }));
};

export const readClaimWithdrawal: Member<'readClaimWithdrawal'> = async (brain, q) => {
  const excludePrivate = q.excludePrivate ? storeFloorPolicy('readClaimWithdrawal') : undefined;
  await refuseUnmodelledLineage(brain, 'readClaimWithdrawal', excludePrivate);
  return storeCall({ member: 'readClaimWithdrawal', sourceId: q.sourceId }, () =>
    brain.readClaimWithdrawal({ sourceId: q.sourceId, visibility: q.visibility, fact: q.fact, entitySlug: q.entitySlug ?? null, ownPage: q.ownPage ?? null, excludePrivate }));
};

/**
 * `retireSupersededFact`: the remember supersede in the caller's transaction. A fractional id fails the bigint cast
 * (22P02) as on Postgres; the until goes as ISO text from the Date, so every engine stores the same instant. A new id
 * that names no fact fails as the SQL engines fail it (23503 on `facts_superseded_by_fkey`).
 */
export const retireSupersededFact: Member<'retireSupersededFact'> = async (brain, q) => {
  bigintId('retireSupersededFact', q.oldId);
  bigintId('retireSupersededFact', q.newId);
  await refusing('retireSupersededFact', () =>
    brain.retireSupersededFact({ oldId: q.oldId, sourceId: q.sourceId, newId: q.newId, until: q.until?.toISOString() ?? null }));
};
