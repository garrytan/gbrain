import type { C1PrivacyMembers } from '../../engine-members/c1-privacy.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof C1PrivacyMembers> = C1PrivacyMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readLiveAccessTokenScope: Member<'readLiveAccessTokenScope'> = (brain, id) =>
  storeCall({ member: 'readLiveAccessTokenScope' }, () => brain.readLiveAccessTokenScope(id));

export const readLabelGuardTiers: Member<'readLabelGuardTiers'> = (brain, pageId) =>
  storeCall({ member: 'readLabelGuardTiers' }, () => brain.readLabelGuardTiers(pageId));
