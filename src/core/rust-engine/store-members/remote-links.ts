/**
 * The remote links effect's edge reads and writes (engine-sql/remote-links.ts; rust/docs/store/remote-links.md).
 *
 * `readLinkTargetPages` judges each live target with the store's page policy. The member renders the writer's gathered
 * policy as PGLite and Postgres render it and serves only the forms the store models: a null policy (every page
 * readable), or one reader identity (empty, or every entry valid) held to its satisfied folder rules and its record's
 * folder coverage, with the owner-only test the text carries (none for the owner speaking for itself). It refuses
 * `engine_capability_missing` before any read for every other form: several identities, an invalid identity or rule
 * entry (the SQL text empties the whole set, the store would match entry by entry), an empty identity with satisfied
 * rules or the owner flag, a labelled-only writer, and any text an outer caller record changes.
 */
import type { LinkTargetPage, OwnedLink, WriterReadPolicy } from '../../engine-sql/remote-links.ts';
import { renderWriterReadPolicy } from '../../engine-sql/remote-links.ts';
import { validIdentity } from '../../access/principals.ts';
import { validQualifiedRuleId } from '../../access/folder-rules.ts';
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import { privacyAliasSql, privacyPartSql, readPolicyFragment, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapStoreError } from '../store-errors.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { pgIntegerText } from './pg-integer.ts';
import { normalizeConceptInputs, pagePolicyFlags, refuseUnmodelledLineage, storeNativeCached, type StorePrivacyPolicy } from './private-provenance.ts';

const MEMBER = 'readLinkTargetPages';

/** The store has no lock wait or statement limit; an ended transaction refuses as the closed store does. */
export const setEffectTransactionLimits = async function setEffectTransactionLimits(this: RustEngine, _brain: StoreBrain): Promise<void> {
  if (this._txScope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'setEffectTransactionLimits' });
};

/**
 * The ids as the SQL's parameters read them, in bind order: each link id as an element of `$1::bigint[]` (int8), the
 * origin page id as `origin_page_id=$2`, an INTEGER column (int4). A malformed id fails 22P02 and an id past the
 * column's range fails 22003, with the Postgres message, before any store call (pgIntegerText).
 */
export const readOwnedLinks: StoreMember<[linkSource: string, originPageId: number | string], OwnedLink[]> = (brain, linkSource, originPageId) => {
  const origin = pgIntegerText('int4', originPageId);
  return storeCall({ member: 'readOwnedLinks' }, () => brain.readOwnedLinks(linkSource, origin)) as Promise<OwnedLink[]>;
};

export const deleteOwnedLinks: StoreMember<[originPageId: number | string, linkSource: string, ids: readonly (number | string)[]], number> = async (brain, originPageId, linkSource, ids) => {
  if (!ids.length) return 0;
  const links = ids.map(id => pgIntegerText('int8', id));
  const origin = pgIntegerText('int4', originPageId);
  const count: unknown = await storeCall({ member: 'deleteOwnedLinks' }, () => brain.deleteOwnedLinks(origin, linkSource, links));
  if (typeof count !== 'number' || !Number.isSafeInteger(count)) {
    throw Object.assign(new Error('deleteOwnedLinks expected a safe integer native count'), { code: 'store_corrupt' });
  }
  return count;
};

/** The store policy for the writer's gathered read policy, or a refusal when the store does not model its form. */
async function writerStorePolicy(brain: StoreBrain, policy: WriterReadPolicy): Promise<StorePrivacyPolicy> {
  if (policy.labelledOnly) refuseMember(MEMBER, 'a labelled-only writer');
  if (policy.identities.length !== 1) refuseMember(MEMBER, 'a writer read policy with several identities');
  const identity = [...policy.identities[0]!];
  const satisfied = [...policy.satisfiedRuleIds];
  if ((identity.length > 0 && !validIdentity(identity)) || !satisfied.every(validQualifiedRuleId)) {
    refuseMember(MEMBER, 'a writer read policy holding an invalid identity or folder-rule entry');
  }
  if (identity.length === 0 && (satisfied.length > 0 || policy.owner)) refuseMember(MEMBER, 'an empty writer identity with folder rules or the owner flag');
  // A seeded copy holds no folder rules or stamps to judge a writer by.
  if ((await storeNativeCached(brain)) !== true) {
    refuseMember(MEMBER, 'a writer read policy on a store that holds no folder rules', 'folder_rules_unseeded');
  }
  const render = () => renderWriterReadPolicy(policy, 'p', false);
  const text = normalizeConceptInputs(render());
  const single = normalizeConceptInputs(withoutCallerAccess(() => withCallerAccess({ folderCoverage: policy.folderCoverage, ...(policy.owner ? { owner: true } : {}) },
    () => readPolicyFragment('p', identity, false, satisfied))));
  if (text !== normalizeConceptInputs(withoutCallerAccess(render)) || text !== single || !identity.every(id => text.includes(`'${id}'`))) {
    refuseMember(MEMBER, 'a writer read policy whose text is not the one-identity record form the store models');
  }
  const ownerOnlyForms = [ownerOnlyPageSql('p', 'fn'), ownerOnlyPageSql('p', 'mode'), ownerOnlyPageSql('p', 'closed')];
  const flags: StorePrivacyPolicy = policy.owner && !ownerOnlyForms.some(form => text.includes(form))
    ? { honorAliases: false, entityPrivacy: false, ownerOnly: 'off' }
    : pagePolicyFlags(MEMBER, text);
  // hidePrivate false: the readable judgment is member access alone, so the privacy part never applies to it.
  return {
    ...flags, entityPrivacy: false, identity, satisfiedRuleIds: satisfied,
    folderCoverage: policy.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })), callerRecord: true,
  };
}

export const readLinkTargetPages: StoreMember<[sourceId: string, slugs: readonly string[], policy: WriterReadPolicy | null], LinkTargetPage[]> = async (brain, sourceId, slugs, policy) => {
  if (!slugs.length) return [];
  const storePolicy = policy === null ? null : await writerStorePolicy(brain, policy);
  if (storePolicy) await refuseUnmodelledLineage(brain, MEMBER, storePolicy, { slug: slugs[0] });
  const honorAliases = privacyPartSql('p').includes(privacyAliasSql('p'));
  return storeCall({ member: MEMBER, sourceId }, () => brain.readLinkTargetPages(sourceId, [...slugs], storePolicy, honorAliases)) as Promise<LinkTargetPage[]>;
};

