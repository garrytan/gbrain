import type { C1PrivacyMembers } from '../../engine-members/c1-privacy.ts';
import { storeCall, type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';

type Member<K extends keyof C1PrivacyMembers> = C1PrivacyMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readLiveAccessTokenScope: Member<'readLiveAccessTokenScope'> = async (brain, id) => {
  const row = await storeCall({ member: 'readLiveAccessTokenScope' }, () => brain.readLiveAccessTokenScope(id)) as Awaited<ReturnType<C1PrivacyMembers['readLiveAccessTokenScope']>>;
  return row === null ? null : withDates(row, ['reads_unscoped', 'created_at']);
};

export const readLabelGuardTiers: Member<'readLabelGuardTiers'> = (brain, pageId) =>
  storeCall({ member: 'readLabelGuardTiers' }, () => brain.readLabelGuardTiers(pageId));
