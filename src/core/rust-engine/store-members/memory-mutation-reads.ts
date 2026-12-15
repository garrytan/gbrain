import type { FactWithdrawalClaim, BrainEngine, ForgetTargetRow, LinkedFactCopy } from '../../engine.ts';
import { MEMBER_PAGE_PREFIX } from '../../access/member-facts.ts';
import { ownerReadPolicyFragment } from '../../search/private-visibility.ts';
import { withDates } from '../store-codec.ts';
import { lockingReadCheck, refuseMember, storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const readSourceWriteRow: Member<'readSourceWriteRow'> = (brain, sourceId) =>
  storeCall({ member: 'readSourceWriteRow' }, () => brain.readSourceWriteRow(sourceId));

export const hasLiveFileBackedPage: Member<'hasLiveFileBackedPage'> = (brain, sourceId, slugs) =>
  storeCall({ member: 'hasLiveFileBackedPage' }, () => brain.hasLiveFileBackedPage(sourceId, [...slugs]));

/** The remote provenance floor is rendered per caller (remoteProvenanceFloorSql); this slice does not model it, so a read under it refuses. */
const REMOTE_FLOOR = 'a remote provenance floor (follow-up remote-floor)';

function requireInteger(member: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, 'a fact id that is not an integer');
}

export const readRemoteForgetTier: Member<'readRemoteForgetTier'> = (brain, spec) => {
  const member = 'readRemoteForgetTier';
  requireInteger(member, spec.factId);
  if (spec.remoteFloor) refuseMember(member, REMOTE_FLOOR);
  return storeCall({ member }, () => brain.readRemoteForgetTier({ factId: spec.factId, sourceId: spec.sourceId, remoteFloor: null }));
};

export const readForgetTarget: Member<'readForgetTarget'> = async (brain, spec) => {
  const member = 'readForgetTarget';
  requireInteger(member, spec.id);
  const own = spec.ownPage;
  if (!own && spec.remoteFloor) refuseMember(member, REMOTE_FLOOR);
  // `lock` is FOR UPDATE in the SQL: the store's one writer needs no row lock, but a read-only transaction refuses it.
  if (spec.lock) await lockingReadCheck(brain, member, own ? [spec.sourceId, own] : [spec.sourceId], 'SELECT FOR UPDATE');
  const row = await storeCall({ member }, () => brain.readForgetTarget({
    id: spec.id,
    sourceId: spec.sourceId,
    worldOnly: spec.worldOnly,
    remoteFloor: null,
    ownPage: own ? { slug: own, reader: `member:${own.slice(MEMBER_PAGE_PREFIX.length)}` } : null,
  }));
  return row ? withDates(row as ForgetTargetRow, ['expired_at']) : null;
};

export const isFactEntityUnbacked: Member<'isFactEntityUnbacked'> = (brain, id, sourceId) => {
  requireInteger('isFactEntityUnbacked', id);
  return storeCall({ member: 'isFactEntityUnbacked' }, () => brain.isFactEntityUnbacked(id, sourceId));
};

export const readLinkedFactCopies: Member<'readLinkedFactCopies'> = async (brain, spec) => {
  const member = 'readLinkedFactCopies';
  requireInteger(member, spec.id);
  if (spec.remoteFloor) refuseMember(member, REMOTE_FLOOR);
  return storeCall({ member }, () => brain.readLinkedFactCopies({ id: spec.id, sourceId: spec.sourceId, worldOnly: spec.worldOnly, remoteFloor: null })) as Promise<LinkedFactCopy[]>;
};

/** Always judged under the remote provenance floor (hasHiddenFactCopy has no floor-less form), so it refuses until the floor is modelled. */
export const hasHiddenFactCopy: Member<'hasHiddenFactCopy'> = (_brain, spec) => {
  requireInteger('hasHiddenFactCopy', spec.id);
  return refuseMember('hasHiddenFactCopy', REMOTE_FLOOR);
};

export const ownerReachesFact: Member<'ownerReachesFact'> = (brain, spec) => {
  const member = 'ownerReachesFact';
  requireInteger(member, spec.id);
  // An owner bound to no member reads no page (the rule renders FALSE); one bound to a member renders the owner read rule,
  // which this slice does not model.
  if (ownerReadPolicyFragment('pp', spec.identity, spec.satisfied) !== 'FALSE') refuseMember(member, 'an owner bound to a member (follow-up owner-reach-policy)');
  return storeCall({ member }, () => brain.ownerReachesFact({ id: spec.id, sourceId: spec.sourceId }));
};

export const readFactWithdrawalClaim: Member<'readFactWithdrawalClaim'> = (brain, spec) => {
  const member = 'readFactWithdrawalClaim';
  if (!Number.isSafeInteger(spec.id)) refuseMember(member, 'a fact id that is not an integer');
  if (spec.remoteFloor) refuseMember(member, 'a remote provenance floor not yet ported to this slice');
  const remoteFloor = null;
  return storeCall({ member }, () => brain.readFactWithdrawalClaim({
    id: spec.id, sourceId: spec.sourceId, worldOnly: spec.worldOnly, memberPage: spec.memberPage, remoteFloor,
  })) as Promise<FactWithdrawalClaim | null>;
};

export const readSourceLocalPath: Member<'readSourceLocalPath'> = async (brain, sourceId) =>
  (await storeCall({ member: 'readSourceLocalPath', sourceId }, () => brain.readSourceLocalPath(sourceId))) ?? null;
