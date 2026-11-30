/**
 * The read policy of the enforced member CLI's reads around a write (readMemberPageReadable and readHiddenPageSlugs in
 * page-mutation-reads.ts). It lives apart from the member module because it is a helper, not a store member: every
 * export of a member module becomes a row of STORE_MEMBERS.
 */
import { currentCallerAccess, labelledOnlyForSql, labelledOnlyTerms, sqlAppliedSets } from '../../search/private-visibility.ts';
import { selfChecked } from '../access-self-check.ts';
import { refuseMember } from './common.ts';
import { normalizeConceptInputs, pagePolicyFlags, renderForStoreCaller, type StorePrivacyPolicy } from './private-provenance.ts';

/**
 * The store policy for the member read text `rendered` (member access, then privacy, for the current caller record with
 * `identity`, the rules it satisfies and no private-readable grant), or a refusal. The text is compared with the same
 * fragment for a fresh record of just those, so lineage, an audience or an owner record (each renders other text) refuses
 * with `engine_capability_missing` before any read, and the store applies exactly the text that was rendered. A caller on a
 * brain with no member restriction renders the short form, which the store's flag decides (`open`, as storePageTextPolicy
 * sends it). With `labelled` the text is that fragment ANDed with the labelled-only conjunct for `identity` as one audience
 * entry (`labelledOnlyForSql`, readers and rules, no lineage: memberViewPolicySql): the rest is judged as for any member and
 * the conjunct goes to the store as data (`labelledOnlyTerms`, the sets the SQL embeds), the form a labelled-only writer's
 * policy takes (remote-links.ts `writerPolicy`). `recordLabelled` is the output guard's form: the labelled-only grant is in the caller's
 * record and the access part renders it (`callerAccessAllowedSql`), so the reference record carries the grant and the same terms go to the store.
 *
 * The store's own derivation (`enforced_member_policy`, access_derive.rs) models both forms, so the self-check compares them
 * and a labelled read the derivation does not match refuses (`access_self_check_mismatch`).
 */
export function enforcedMemberPolicy(member: string, view: 'member_view' | 'hidden_slugs', rendered: () => string, rawIdentity: readonly string[], rawSatisfied: readonly string[], labelled = false, recordLabelled = false): StorePrivacyPolicy {
  return selfChecked(member, { mode: 'enforced_member_policy', view, identity: [...rawIdentity], satisfied: [...rawSatisfied], ...(labelled ? { labelled } : {}), ...(recordLabelled ? { recordLabelled } : {}) },
    () => enforcedMemberPolicyRendered(member, rendered, rawIdentity, rawSatisfied, labelled, recordLabelled));
}

/** The TypeScript side of `enforcedMemberPolicy`, the one the store's derivation (`enforced_member_policy`) is compared with. */
function enforcedMemberPolicyRendered(member: string, rendered: () => string, rawIdentity: readonly string[], rawSatisfied: readonly string[], labelled: boolean, recordLabelled: boolean): StorePrivacyPolicy {
  const access = currentCallerAccess();
  // The SQL renderer empties a whole set when any entry of it is invalid (readersAllowedSql: validIdentity; folderRulesAllowedSql:
  // validQualifiedRuleId), so a member holding one invalid entry reads nothing through that set. The store matches entries one by
  // one, so it is sent the set the SQL applies, never the raw one. An identity emptied that way beside rules the SQL still
  // applies is a policy the store cannot hold (it judges the rules only for a named identity), so it refuses.
  const { identity, satisfiedRuleIds: satisfied } = sqlAppliedSets(rawIdentity, rawSatisfied);
  if (!identity.length && satisfied.length) refuseMember(member, 'a member whose identity holds an invalid entry beside satisfied folder rules');
  const folders = { satisfiedRuleIds: [...satisfied], folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })) };
  const reference = renderForStoreCaller({ identity: [...identity], privateReadableSources: [], hidePrivate: true, owner: false, restricted: access.restricted, ...folders, ...(recordLabelled ? { labelledOnly: true } : {}) }, rendered);
  if (normalizeConceptInputs(rendered()) !== normalizeConceptInputs(reference)) {
    refuseMember(member, 'a member whose lineage, audience or owner record changes the read policy');
  }
  // The conjunct is the whole of what a labelled read adds to the text the store judges: the sets it embeds are the terms sent.
  if (labelled && !reference.endsWith(` AND ${labelledOnlyForSql('p', [rawIdentity], rawSatisfied)}`)) {
    refuseMember(member, 'a labelled-only read whose policy is not the member-access policy and the labelled-only conjunct');
  }
  const terms = labelled || recordLabelled ? { labelledOnly: labelledOnlyTerms({ identity: [], audienceIdentities: [rawIdentity], satisfiedRuleIds: rawSatisfied }) } : {};
  return { ...pagePolicyFlags(reference), identity: [...identity], privateReadableSources: [], ...folders, callerRecord: true, ...(access.restricted ? {} : { open: true }), ...terms };
}
