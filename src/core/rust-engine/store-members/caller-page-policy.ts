/**
 * The store policy for the current caller's page policy part (`read` or `access`), shared by the page visibility guards
 * (page-visibility.ts) and the timeline read's source-mention filter (timeline.ts). It lives apart from the member
 * modules because it is a helper, not a store member: every export of a member module becomes a row of STORE_MEMBERS.
 */
import type { PagePolicyPart } from '../../engine-sql/page-visibility.ts';
import { callerAccessAllowedSql, privatePagesFilterForCaller } from '../../search/private-visibility.ts';
import { selfChecked } from '../access-self-check.ts';
import { refuseMember } from './common.ts';
import { callerFolders, callerReference, judgeWidenedCaller, ownerOnlyFormIn, renderForStoreCaller, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';

/**
 * The store policy for page policy part `part` of the current caller, or a refusal. The caller is judged by
 * judgeWidenedCaller (private-provenance.ts), which also judges a caller on a brain whose config holds no member-access
 * restriction, anonymous or with a reader identity, under the restricted rendering the store implements.
 */
export function callerPolicy(member: string, part: PagePolicyPart): StorePrivacyPolicy {
  if (part === 'read') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, fragment: 'caller' });
  return selfChecked(member, { mode: 'member_access' }, () => callerAccessPolicyRendered(member));
}

/** The `access` part of {@link callerPolicy}: member access alone, with the privacy part off. */
function callerAccessPolicyRendered(member: string): StorePrivacyPolicy {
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
