/** Page guard reads reuse the current fail-closed page policy. Access-only callers must render a canonical reader policy. */
import type { CallerPageAccessRow, PagePolicyPart } from '../../engine-sql/page-visibility.ts';
import { callerAccessAllowedSql, callerAccessRecord, currentCallerAccess, privatePagesFilterFragment, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storeNativeCached, storePagePolicy, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';

async function callerPolicy(brain: StoreBrain, member: string, part: PagePolicyPart): Promise<StorePrivacyPolicy> {
  if (part === 'read') return (await storePagePolicy(brain, member, true, { callerReaders: true }))!;
  const access = currentCallerAccess();
  // The same seeded-copy refusal the policy tiers make: an access-only caller is restricted and its store is a copy,
  // so its guard fails closed by name instead of judging the copy's empty rulebook. A missing handle fails closed
  // with the same refusal (it cannot be proven native).
  if (access.restricted !== false && (!brain || (await storeNativeCached(brain)) !== true)) {
    refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
  const readers = { identity:[...access.identity], privateReadableSources:[...access.privateReadableSources] };
  const text = callerAccessAllowedSql('p');
  const baseline = withoutCallerAccess(() => callerAccessAllowedSql('p'));
  const canonical = withoutCallerAccess(() => withCallerAccess({...readers,hidePrivate:true,restricted:access.restricted,...(access.remotePolicy?{remotePolicy:access.remotePolicy}:{})}, () => callerAccessAllowedSql('p')));
  if (text !== baseline && text !== canonical) return refuseMember(member, 'an access-only caller outside the canonical reader policy');
  const ownerOnly = text.includes(ownerOnlyPageSql('p','fn')) || text.includes(ownerOnlyPageSql('p','mode')) ? 'lineage'
    : text.includes(ownerOnlyPageSql('p','closed')) ? 'closed' : null;
  if (!ownerOnly) return refuseMember(member, 'an access-only caller without the canonical owner-only test');
  // A captured record judges by its own coverage snapshot (callerRecord); an unrestricted one renders the short
  // form the store judges with `open`.
  return {
    honorAliases:false,entityPrivacy:false,ownerOnly,...readers,
    ...(callerAccessRecord() !== null ? { callerRecord: true } : {}),
    ...(access.restricted === false ? { open: true } : {}),
  };
}

export const readPageHiddenFromCaller: StoreMember<[sourceId: string, slug: string, opts: { policy: PagePolicyPart }], boolean> =
  async (brain, sourceId, slug, opts) => {
    const policy = await callerPolicy(brain, 'readPageHiddenFromCaller', opts.policy);
    await refuseUnmodelledLineage(brain, 'readPageHiddenFromCaller', policy, {slug});
    return await storeCall({ member: 'readPageHiddenFromCaller', slug, sourceId }, () => brain.readPageHiddenFromCaller(sourceId, slug, policy)) === true;
  };

export const readCallerPageAccess: StoreMember<[pages: readonly { source_id: string; slug: string }[], opts: { policy: PagePolicyPart }], CallerPageAccessRow[]> =
  async (brain, pages, opts) => {
    const policy = await callerPolicy(brain, 'readCallerPageAccess', opts.policy);
    if (pages.length === 0) return [];
    await refuseUnmodelledLineage(brain, 'readCallerPageAccess', policy, {slug: pages[0]?.slug});
    return storeCall({ member: 'readCallerPageAccess' }, () =>
      brain.readCallerPageAccess(pages.map(p => ({ sourceId: p.source_id, slug: p.slug })), policy));
  };

export const readPageWorldVisible: StoreMember<[sourceId:string,slug:string],boolean> = async (brain,sourceId,slug) => {
  const policy = await withCallerAccess({restricted:true,identity:[],privateReadableSources:[]}, async () =>
    storePageTextPolicy('readPageWorldVisible', () => privatePagesFilterFragment('p'), {callerReaders:true, nativeStore: await storeNativeCached(brain)}));
  await refuseUnmodelledLineage(brain, 'readPageWorldVisible', policy, {slug});
  const rows = await storeCall({member:'readPageWorldVisible',sourceId,slug}, () => brain.readCallerPageAccess([{sourceId,slug}],policy)) as CallerPageAccessRow[];
  return rows.some(row => row.source_id === sourceId && row.slug === slug && row.readable === true);
};
