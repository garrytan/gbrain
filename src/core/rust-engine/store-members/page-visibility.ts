/** Page guard reads reuse the current fail-closed page policy. Access-only callers must render a canonical reader policy. */
import type { CallerPageAccessRow, PagePolicyPart } from '../../engine-sql/page-visibility.ts';
import { callerAccessAllowedSql, callerAccessRecord, currentCallerAccess, privatePagesFilterFragment, withCallerAccess, withoutCallerAccess } from '../../search/private-visibility.ts';
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { uuidText } from '../store-codec.ts';
import { refuseSeededCopyRead, refuseUnmodelledLineage, storeNativeCached, storePagePolicy, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';

async function callerPolicy(brain: StoreBrain, member: string, part: PagePolicyPart): Promise<StorePrivacyPolicy> {
  if (part === 'read') return (await storePagePolicy(brain, member, true, { callerReaders: true }))!;
  const access = currentCallerAccess();
  const readers = { identity:[...access.identity], privateReadableSources:[...access.privateReadableSources] };
  const text = callerAccessAllowedSql('p');
  const baseline = withoutCallerAccess(() => callerAccessAllowedSql('p'));
  // The access guards are unconditional in the caller's restricted bit: every unstamped non-native store refuses
  // before any baseline serve, so neither a callerless read nor a restricted:false record can open a seeded copy.
  const ownerOnly = text.includes(ownerOnlyPageSql('p','fn')) || text.includes(ownerOnlyPageSql('p','mode')) ? 'lineage'
    : text.includes(ownerOnlyPageSql('p','closed')) ? 'closed' : null;
  // The callerless baseline still judges folder rules (the pending coverage and the reader conjuncts), and a seeded
  // copy holds none of them: the seed copies no access_rules rows, and the copy's own policy state cannot speak for
  // the primary it was cut from, so no fact on a copy can prove its rulebook empty. The guard therefore fails
  // closed by name on every non-native store before any baseline serve — the named over-refusal: a copy of an
  // unrestricted primary would answer its empty rulebook identically, but the copy cannot know that.
  // The gate is unconditional in the caller's restricted bit: a restricted:false record must not open a seeded copy
  // (its open form would judge the copy's empty folder_rule_ids), so every unstamped non-native store refuses here.
  if (!brain || (await storeNativeCached(brain)) !== true) {
    refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
  if (text === baseline) {
    if (!ownerOnly) return refuseMember(member, 'an access-only caller without the canonical owner-only test');
    return { honorAliases:false, entityPrivacy:false, ownerOnly, ...readers };
  }
  const canonical = withoutCallerAccess(() => withCallerAccess({...readers,hidePrivate:true,restricted:access.restricted,...(access.remotePolicy?{remotePolicy:access.remotePolicy}:{})}, () => callerAccessAllowedSql('p')));
  if (text !== canonical) return refuseMember(member, 'an access-only caller outside the canonical reader policy');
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
    if (pages.length === 0) {
      // An empty list answers [] on a native store, exactly as SQL does — including under a closed owner-only
      // mark, because the lineage refusals run only for a real list. A seeded copy still refuses by name.
      await refuseSeededCopyRead(brain, 'readCallerPageAccess', policy);
      return [];
    }
    await refuseUnmodelledLineage(brain, 'readCallerPageAccess', policy, {slug: pages[0]?.slug});
    return storeCall({ member: 'readCallerPageAccess' }, () =>
      brain.readCallerPageAccess(pages.map(p => ({ sourceId: p.source_id, slug: p.slug })), policy));
  };

export const readPageWorldVisible: StoreMember<[sourceId:string,slug:string],boolean> = async (brain,sourceId,slug) => {
  // The world read renders callerless, as the SQL does (withoutCallerAccess): the live pending prefixes judge the
  // page, and no outer caller's folder coverage or remote policy leaks into it. The store itself must still be
  // native (a seeded copy holds no folder rules to judge the world by), resolved once per store and kept in the
  // policy opts; a missing handle fails closed with the same refusal.
  const nativeStore = !brain ? false : await storeNativeCached(brain);
  if (nativeStore !== true) {
    refuseMember('readPageWorldVisible', 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
  const policy = await storePageTextPolicy('readPageWorldVisible', () => withoutCallerAccess(() => privatePagesFilterFragment('p')), {callerReaders:true, nativeStore});
  await refuseUnmodelledLineage(brain, 'readPageWorldVisible', policy, {slug});
  const rows = await storeCall({member:'readPageWorldVisible',sourceId,slug}, () => brain.readCallerPageAccess([{sourceId,slug}],policy)) as CallerPageAccessRow[];
  return rows.some(row => row.source_id === sourceId && row.slug === slug && row.readable === true);
};

/**
 * The slug fence of a stored writer (engine-sql/page-visibility.ts readWriterSlugFence). A local writer's fence is its
 * stored grant ceiling's `slugPrefixes` (`brain.readLocalWriter`); the id goes through `uuidText` first, so a malformed id
 * fails with the message PostgreSQL's `$1::uuid` cast gives. An OAuth client's fence is refused: an OAuth write on a Rust
 * brain already refuses at submission (`readOAuthClientWriteGrant`, OAUTH-PUT-1), so no stored OAuth write reaches here.
 * Another kind carries no fence and reads nothing.
 */
export const readWriterSlugFence: StoreMember<[principal: { kind: string; id: string }, opts?: { delegated?: boolean }], unknown> =
  async (brain, principal) => {
    if (principal.kind === 'oauth_client') return refuseMember('readWriterSlugFence', 'an OAuth client writer: the Rust engine serves no OAuth write grant');
    if (principal.kind !== 'local_cli' && principal.kind !== 'local_stdio') return null;
    const id = uuidText(principal.id);
    const row = await storeCall({ member: 'readWriterSlugFence' }, () => brain.readLocalWriter(id)) as { grant_ceiling?: { slugPrefixes?: unknown } | null } | null;
    return row?.grant_ceiling?.slugPrefixes ?? null;
  };
