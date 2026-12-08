import { privatePagesFilterForCaller } from '../../search/private-visibility.ts';
import { callerFolders } from './private-provenance.ts';
import { callerReference } from './private-provenance.ts';
import { judgeWidenedCaller } from './private-provenance.ts';
import { ownerOnlyFormIn } from './private-provenance.ts';
import { renderForStoreCaller } from './private-provenance.ts';
/** Page guard reads reuse the current fail-closed page policy. Access-only callers must render a canonical reader policy. */
import type { CallerPageAccessRow, PagePolicyPart } from '../../engine-sql/page-visibility.ts';
import { callerAccessAllowedSql, currentCallerAccess, privatePagesFilterFragment, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';

/**
 * The store policy for page policy part `part` of the current caller, or a refusal. The caller is judged by
 * judgeWidenedCaller (private-provenance.ts), which also judges a caller on a brain whose config holds no member-access
 * restriction, anonymous or with a reader identity, under the restricted rendering the store implements.
 */
function callerPolicy(member: string, part: PagePolicyPart): StorePrivacyPolicy {
  if (part === 'read') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true });
  const policy = judgeWidenedCaller<StorePrivacyPolicy>(readers => {
    const text = callerAccessAllowedSql('p');
    const off = { honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyFormIn(text, 'pages', 'p') };
    if (text === renderForStoreCaller({}, () => callerAccessAllowedSql('p'))) return off;
    const canonical = renderForStoreCaller({ ...readers, hidePrivate: true }, () => callerAccessAllowedSql('p'));
    if (text === canonical) return { ...off, ...readers };
    // The same record with the caller's folder rules (an ordinary member that satisfies a rule too), and with the grants when it has any.
    const reference = callerReference();
    if (!reference) return undefined;
    const folders = callerFolders();
    const withGrants = renderForStoreCaller({ ...readers, ...folders, ...reference.record, hidePrivate: true }, () => callerAccessAllowedSql('p'));
    if (text !== withGrants) return undefined;
    return {
      ...off, ...readers, callerRecord: true, ...reference.flags,
      ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
      ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
    };
  });
  if (policy) return policy;
  refuseMember(member, 'a caller whose member pages, grants or lineage widen the member-access policy');
}

export const readPageHiddenFromCaller: StoreMember<[sourceId: string, slug: string, opts: { policy: PagePolicyPart }], boolean> =
  async (brain, sourceId, slug, opts) => {
    const policy = callerPolicy('readPageHiddenFromCaller', opts.policy);
    return await storeCall({ member: 'readPageHiddenFromCaller', slug, sourceId }, () => brain.readPageHiddenFromCaller(sourceId, slug, policy)) === true;
  };

export const readCallerPageAccess: StoreMember<[pages: readonly { source_id: string; slug: string }[], opts: { policy: PagePolicyPart }], CallerPageAccessRow[]> =
  async (brain, pages, opts) => {
    const policy = callerPolicy('readCallerPageAccess', opts.policy);
    if (pages.length === 0) return [];
    await refuseUnmodelledLineage(brain, 'readCallerPageAccess', policy, {slug: pages[0]?.slug});
    return storeCall({ member: 'readCallerPageAccess' }, () =>
      brain.readCallerPageAccess(pages.map(p => ({ sourceId: p.source_id, slug: p.slug })), policy));
  };

export const readPageWorldVisible: StoreMember<[sourceId:string,slug:string],boolean> = async (brain,sourceId,slug) => {
  const policy = withCallerAccess({restricted:true,identity:[],privateReadableSources:[]}, () =>
    storePageTextPolicy('readPageWorldVisible', () => privatePagesFilterFragment('p'), {callerReaders:true}));
  await refuseUnmodelledLineage(brain, 'readPageWorldVisible', policy, {slug});
  const rows = await storeCall({member:'readPageWorldVisible',sourceId,slug}, () => brain.readCallerPageAccess([{sourceId,slug}],policy)) as CallerPageAccessRow[];
  return rows.some(row => row.source_id === sourceId && row.slug === slug && row.readable === true);
};
