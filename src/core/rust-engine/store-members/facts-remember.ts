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
import { callerAccessRecord, remoteProvenanceFloorSql, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import type { ReplacementTargetRow } from '../../engine-sql/facts-trust.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { callerTiers, normalizeConceptInputs, refuseUnmodelledLineage, storeFloorPolicy, storeMemberReadPolicy, storePagePolicy } from './private-provenance.ts';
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
  let excludePrivate: ReturnType<typeof storeFloorPolicy> | undefined;
  let ownPagePolicy: ReturnType<typeof storeFloorPolicy> | undefined;
  if (q.excludePrivate) {
    const access = callerAccessRecord();
    if (access !== null) {
      const policy = await storePagePolicy(brain, 'readReplacementTarget', true, await callerTiers(brain, true, { callerReaders: true, callerRecord: true }));
      ownPagePolicy = policy;
      await refuseUnmodelledLineage(brain, 'readReplacementTarget', policy);
      const actualFloor = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
      const canonicalFloor = normalizeConceptInputs(withoutCallerAccess(() => withCallerAccess({
        identity: [],
        audienceIdentities: [],
        satisfiedRuleIds: [],
        folderCoverage: policy?.folderCoverage ?? [],
        owner: false,
        hidePrivate: true,
        privateReadableSources: [],
        restricted: !policy?.open,
        labelledOnly: false,
        ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}),
      }, () => remoteProvenanceFloorSql('facts'))));
      if (actualFloor !== canonicalFloor) {
        refuseMember('readReplacementTarget', 'the remote provenance floor for a caller whose policy the store does not model');
      }
      excludePrivate = policy
        ? {
            honorAliases: policy.honorAliases,
            entityPrivacy: false,
            provenanceOnly: true,
            ownerOnly: policy.ownerOnly,
            ...(policy.callerRecord ? { callerRecord: true, folderCoverage: policy.folderCoverage ?? [] } : {}),
            ...(policy.open ? { open: true } : {}),
          }
        : withoutCallerAccess(() => storeFloorPolicy('readReplacementTarget'));
      await refuseUnmodelledLineage(brain, 'readReplacementTarget', excludePrivate);
    } else {
      excludePrivate = storeFloorPolicy('readReplacementTarget');
      await refuseUnmodelledLineage(brain, 'readReplacementTarget', excludePrivate);
    }
  }
  const row: Row | null = await storeCall({ member: 'readReplacementTarget', sourceId: q.sourceId }, () =>
    brain.readReplacementTarget({ targetId: q.targetId, sourceId: q.sourceId, excludePrivate, ownPage: q.ownPage ?? null, ...(ownPagePolicy ? { ownPagePolicy } : {}), lock: q.lock ?? false }));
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
