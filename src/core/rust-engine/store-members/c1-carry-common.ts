/**
 * Helpers the C1 carry adapters share. index.ts does not spread this module, so its exports are not served members.
 */
import { callerMember, memberPageSlug } from '../../access/member-facts.ts';
import { privateFactSources, privatePagesFilterForCaller } from '../../search/private-visibility.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall } from './common.ts';
import { storeNativeCached, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';

/** The caller's admissions heldRowSql reads (its own member page and its private-facts grant), as the store takes them. */
export async function heldCaller(brain: StoreBrain, member: string): Promise<{ member?: { slug: string; principal: string; policy: StorePrivacyPolicy }; grantSources?: string[] }> {
  const own = callerMember();
  const page = own === null ? undefined : {
    slug: memberPageSlug(own),
    principal: `member:${own}`,
    policy: storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, nativeStore: await storeNativeCached(brain) }),
  };
  const grantSources = [...privateFactSources()];
  return { ...(page ? { member: page } : {}), ...(grantSources.length ? { grantSources } : {}) };
}


/** The store's pack row of one source incarnation (one pack per incarnation), or null. */
export const packOf = (brain: StoreBrain, member: string, sourceId: string, incarnation: string) =>
  storeCall({ member, sourceId }, () => brain.readSharedSkillPack({ sourceId, incarnation })) as Promise<{ pack_id: string } | null>;
