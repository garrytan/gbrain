/**
 * The private-provenance policy a fact read applies under `excludePrivate`, as the store reads it.
 *
 * PGLite renders the policy as SQL for the caller in context (src/core/search/private-visibility.ts). The store
 * implements the rendering with no caller record (the empty identity, no satisfied folder rule, no lineage read), less
 * its two process settings, which travel as flags. A member renders its own PGLite fragment in the current context and
 * serves the read only when that text equals the no-caller text of one of two forms: privateProvenanceFilterUnderPolicy
 * and privateFactFilterForCaller (what privateFactFilterForReader renders for a non-owner; with no caller it is the
 * same policy in another order). A fact family that opts in with `callerReaders` also
 * serves a fresh record of only a reader identity and a private-readable grant: the entity gate judges by both, and the
 * provenance page by the identity only on the caller's own member page (`memberPage`, the member-page case of
 * privateProvenanceFilterUnderPolicy; the other form has none). Any other caller (a folder rule, an audience, a lineage or owner read, a
 * labelled-only grant, a relaxed remote read) refuses with `engine_capability_missing`.
 *
 * A page read under `excludePrivate` (pageReadFilter, src/core/search/read-policy-sql.ts) adds the page policy
 * `privatePagesFilterForCaller('p')` instead, which the entity gate of the fact policy applies to its entity page;
 * `storePagePolicy` refuses the same way and sends the same flags (`entityPrivacy` is then the privacy part of `p`).
 * A page family that opts in with `callerReaders` also serves a caller whose record holds only a reader identity
 * (its member id and groups) and a private-readable grant: the member renders the page policy for a fresh record of
 * just those two, and when the caller's text equals it, the store reads the identity and the granted sources from
 * the policy (`readers_allowed` and `orPrivateReadableSource` in privacy.rs). Folder rules, pending coverage,
 * audiences, lineage, owner-only sources, labelled-only grants and relaxed reads still refuse.
 *
 * Every form carries the owner-only part of the policy (src/core/access/owner-only.ts) as the canonical text renders it:
 * `ownerOnly` names that form, and a text that holds neither refuses. The canonical records are non-owner records, so
 * the part always applies; an owner caller renders other text and refuses.
 *
 * The concept-input test is rendered either inline or as a call of `gbrain_concept_inputs_private` (migration v311),
 * by the schema version the context carries. The two forms are the same test, so the comparison reads both as one.
 */
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import {
  currentCallerAccess,
  ownerReadPolicyFragment,
  privacyAliasSql,
  callerAccessAllowedSql,
  privatePagesFilterForCaller,
  remoteReadFloorSql,
  privateSnapshotFilterFragment,
  readPolicyFragment,
  withCallerAccess,
  withoutCallerAccess,
  privateProvenanceFilterUnderPolicy,
  privateFactFilterForCaller,
  remoteProvenanceFloorSql,
} from '../../search/private-visibility.ts';
import { MEMBER_PAGE_PREFIX } from '../../access/principals.ts';
import type { HybridSearchOpts, PostFusionOpts } from '../../search/hybrid.ts';
import type { PageReadScope } from '../../types.ts';
import type { RetirementPrivacy } from '../../engine-sql/entity-reads.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall } from './common.ts';

/** The policy flags the store reads (`PrivacyPolicy` in rust/crates/gbrain-store/src/facts/privacy.rs). */
export interface StorePrivacyPolicy {
  honorAliases: boolean;
  entityPrivacy: boolean;
  /** The caller's reader principals; empty for the no-caller policy. */
  identity?: string[];
  /** The sources whose private pages the caller reads; empty for the no-caller policy. */
  privateReadableSources?: string[];
  /** The fact policy's member-page case: the caller's own member page, the one provenance page judged by `identity`. */
  memberPage?: string;
  ownerOnly: StoreOwnerOnly;
  /** The owner read rule (`ownerReadPolicyFragment`): origins judged by `identity`; privacy.rs `owner_read`. */
  ownerRead?: boolean;
  /** The remote floor (`remoteProvenanceFloorSql`): the provenance page only, with no entity or holding-page gate. */
  provenanceOnly?: boolean;
  /** A caller record's short member-access form (`CallerAccess.restricted` false); privacy.rs `open`. */
  open?: boolean;
  /** The folder rules the caller record satisfies (`CallerAccess.satisfiedRuleIds`). */
  satisfiedRuleIds?: string[];
  /** The prefixes the caller record reads as nobody (`CallerAccess.folderCoverage`). */
  folderCoverage?: Array<{ source_id: string; prefix: string }>;
  /** The policy is a caller record's rendering: its own coverage replaces the store's live pending prefixes. */
  callerRecord?: boolean;
}

/**
 * The owner-only part of the policy, as the baseline renders it (src/core/access/owner-only.ts): `lineage` is the v320
 * form (a page of an owner-only source, or a concept or question synthesized from one, is hidden), which a brain at or
 * above that schema version renders, and its v328 form with the login's read mode (always the exact lineage in the store,
 * which has no logins that row security narrows); `closed` is the form below v320 or outside an engine scope (any
 * owner-only source in the brain, or the held flag, hides every page). The part always applies to the no-caller baseline, whatever the other settings say;
 * `off` is the owner read rule's (`storeMemberReadPolicy` for the owner), which has no owner-only test.
 */
export type StoreOwnerOnly = 'lineage' | 'closed' | 'off';

/** Which owner-only form `baseline` renders for the page alias `alias`; a text that holds neither refuses (the store has no third form). */
function ownerOnlyOf(member: string, baseline: string, alias: string): StoreOwnerOnly {
  if (baseline.includes(ownerOnlyPageSql(alias, 'fn')) || baseline.includes(ownerOnlyPageSql(alias, 'mode'))) return 'lineage';
  if (baseline.includes(ownerOnlyPageSql(alias, 'closed'))) return 'closed';
  return refuseMember(member, 'excludePrivate under an owner-only rule the store does not model');
}

/** The page aliases the policies judge: the fact policy's two, and `p` of a page read. */
const PAGE_ALIASES = ['pp', 'entity_pp', 'p'] as const;

/** `derivedPageSql(alias)` as derivedOriginPrivateSql opens its concept-input branch with it. */
const conceptBranchStart = (p: string): string =>
  `\n    WHEN (${p}.type IN ('atom', 'question') OR (${p}.type = 'concept' AND ${p}.frontmatter->>'synthesized_by' IS NOT NULL)) THEN `;
const conceptBranchEnd = (p: string): string => `\n    WHEN ${p}.type = 'event'`;

/** The policy text with each concept-input test, inline or a function call, read as one placeholder. */
export function normalizeConceptInputs(sql: string): string {
  let out = sql;
  for (const p of PAGE_ALIASES) {
    const start = conceptBranchStart(p);
    const end = conceptBranchEnd(p);
    let from = 0;
    for (;;) {
      const at = out.indexOf(start, from);
      if (at < 0) break;
      const body = at + start.length;
      const stop = out.indexOf(end, body);
      if (stop < 0) break;
      const marker = `<concept-inputs ${p}>`;
      out = out.slice(0, body) + marker + out.slice(stop);
      from = body + marker.length;
    }
  }
  return out;
}

/** The two fact policies the store implements, rendered in the current context. */
const FACT_FORMS = [
  { sql: privateProvenanceFilterUnderPolicy, memberCase: true },
  { sql: privateFactFilterForCaller, memberCase: false },
] as const;

/**
 * The store policy for a read under `excludePrivate`, or undefined when the read does not ask for it. `rendered` is
 * the fragment PGLite would add in the current context: privateProvenanceFilterUnderPolicy('facts'), or
 * privateFactFilterForReader('facts'), which is privateFactFilterForCaller('facts') for a caller that is not the owner.
 * The store serves the read when that text equals one of the two forms with no caller record or, for a family that opts
 * in with `callerReaders`, for a fresh record of just the caller's reader identity and private-readable grant. Under
 * that record the first form judges the caller's own member page by the identity (`memberPage`); the second has no
 * member-page case. Any other caller refuses.
 */
export function storePrivacyPolicy(
  member: string,
  excludePrivate: unknown,
  rendered: () => string,
  opts: { callerReaders?: boolean } = {},
): StorePrivacyPolicy | undefined {
  if (excludePrivate !== true) return undefined;
  const text = normalizeConceptInputs(rendered());
  for (const form of FACT_FORMS) {
    const baseline = withoutCallerAccess(() => form.sql('facts'));
    if (text === normalizeConceptInputs(baseline)) return factPolicyFlags(member, baseline);
  }
  if (opts.callerReaders) {
    const access = currentCallerAccess();
    const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
    const own = readers.identity.find(p => p.startsWith('member:'))?.slice('member:'.length);
    for (const form of FACT_FORMS) {
      const canonical = withoutCallerAccess(() =>
        withCallerAccess({ ...readers, hidePrivate: true }, () => form.sql('facts')));
      if (text !== normalizeConceptInputs(canonical)) continue;
      const memberPage = own === undefined ? undefined : `${MEMBER_PAGE_PREFIX}${own}`;
      const judged = form.memberCase && memberPage !== undefined && canonical.includes(`pp.slug = '${memberPage}'`);
      return { ...factPolicyFlags(member, canonical), ...readers, ...(judged ? { memberPage } : {}) };
    }
  }
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * The store policy for the remote provenance floor, remoteProvenanceFloorSql('facts'): the provenance page judged by
 * the plain page fragment (alias pp, world flag on), which reads no caller identity, plus the owner-only conjunct. The
 * store serves it when the text equals the no-caller rendering; a labelled-only caller (its own conjunct) or an owner
 * read refuses.
 */
export function storeFloorPolicy(member: string): StorePrivacyPolicy {
  const text = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
  const baseline = withoutCallerAccess(() => remoteProvenanceFloorSql('facts'));
  if (text === normalizeConceptInputs(baseline)) return { ...factPolicyFlags(member, baseline), entityPrivacy: false, provenanceOnly: true };
  refuseMember(member, 'the remote provenance floor for a caller whose labelled-only grant or owner read changes it');
}

/**
 * The store page policy of a member page's member: the policy `readMemberPageWithdrawal` judges a backing row's provenance
 * and entity pages by (GST-2346). A member is judged by `readPolicyFragment('p', identity, true, [])`; the enabled brain
 * owner by the owner read rule, `ownerReadPolicyFragment('p', identity, [])` (privacy.rs `owner_read`: the identity's
 * readers and the lineage origin test, then the privacy part, with no owner-only test). Served when the rendered text is
 * the no-caller rendering of the same fragment (a reader's identity named in the text as written: the fragments drop an
 * invalid id, which the store would not). A reader who meets a folder rule, and any other caller the rendering widens,
 * refuse.
 */
export function storeMemberReadPolicy(member: string, q: { owner: boolean; identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  if (q.satisfied.length > 0) refuseMember(member, 'a member page whose reader meets a folder rule');
  const fragment = q.owner ? () => ownerReadPolicyFragment('p', q.identity, []) : () => readPolicyFragment('p', q.identity, true, []);
  const text = normalizeConceptInputs(fragment());
  const reference = normalizeConceptInputs(withoutCallerAccess(fragment));
  const named = q.identity.every(id => text.includes(`'${id}'`));
  if (text !== reference || !named) refuseMember(member, 'a member page read whose policy is not the one the store models');
  if (!q.owner) return { ...pagePolicyFlags(member, reference), identity: [...q.identity] };
  if (reference.includes(ownerOnlyPageSql('p', 'closed')) || reference.includes(ownerOnlyPageSql('p', 'fn')) || reference.includes(ownerOnlyPageSql('p', 'mode'))) {
    refuseMember(member, 'an owner read rule that carries an owner-only test');
  }
  return {
    honorAliases: reference.includes(privacyAliasSql('p')),
    entityPrivacy: reference.includes(privateSnapshotFilterFragment('p')),
    ownerOnly: 'off',
    ownerRead: true,
    identity: [...q.identity],
  };
}

/** The process-setting flags of a rendered fact policy. */
function factPolicyFlags(member: string, sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('pp')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('entity_pp')),
    ownerOnly: ownerOnlyOf(member, sql, 'pp'),
  };
}

/**
 * How a page family opts in to callers. `callerReaders` serves a reader identity and a private-readable grant;
 * `callerRecord` also serves a remote caller's record, and only on an unrestricted brain: the shadow seed does not copy
 * folder rules or the pages' folder-rule stamps, so on a restricted brain the store would show a member a page the
 * primary hides (any caller policy refuses there, `folder_rules_unseeded`). `pageRows` marks a read whose rows are pages:
 * the shadow judges a returned `visibility: private` page as a leak, so a caller with a private-readable grant refuses
 * (`private_grant`) instead of pausing the shadow on a page the grant lets it read.
 */
export interface PagePolicyOpts {
  callerReaders?: boolean;
  callerRecord?: boolean;
  pageRows?: boolean;
}

/** The opt-in of the shadow-compared page reads (getPage, listPages): readers, records, and page rows. */
export const PAGE_ROWS_CALLER: PagePolicyOpts = { callerReaders: true, callerRecord: true, pageRows: true };
/** The opt-in of the shadow-compared reads that return no page rows (links, timeline, keyword counts). */
export const CALLER_RECORD: PagePolicyOpts = { callerReaders: true, callerRecord: true };

/**
 * The store policy for a page read (`pageReadFilter`'s `excludePrivate`), or undefined when the read does not ask for
 * it. The read's page alias is `p`; a caller whose `privatePagesFilterForCaller('p')` is not the no-caller one refuses.
 */
export function storePagePolicy(
  member: string,
  excludePrivate: unknown,
  opts: PagePolicyOpts = {},
): StorePrivacyPolicy | undefined {
  if (!excludePrivate) return undefined;
  return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), opts);
}

/** The page policy an entry's free-text source mention uses before a timeline LIMIT. */
export function storeSourceMentionPolicy(member: string, part: 'read' | 'access'): StorePrivacyPolicy {
  const policy = storePagePolicy(member, true, CALLER_RECORD)!;
  // `access` is callerAccessAllowedSql: retain the caller identity/rules but
  // omit the privacy conjunct that the normal page filter adds.
  return part === 'access' ? { ...policy, entityPrivacy: false } : policy;
}

/** The store page policy a retirement hop applies: caller, remote-floor, member-access, or no policy. */
export function retirementHopPolicy(privacy: RetirementPrivacy, member = 'readRetirementHop'): StorePrivacyPolicy | undefined {
  if (privacy === 'none') return undefined;
  if (privacy === 'caller') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true });
  if (privacy === 'floor') return storePageTextPolicy(member, () => remoteReadFloorSql('p'), { callerReaders: true });
  const text = callerAccessAllowedSql('p');
  const baseline = withoutCallerAccess(() => callerAccessAllowedSql('p'));
  if (text === baseline) return { honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyOf(member, baseline, 'p') };
  const access = currentCallerAccess();
  const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
  const canonical = withoutCallerAccess(() => withCallerAccess({ ...readers, hidePrivate: true }, () => callerAccessAllowedSql('p')));
  if (text === canonical) return { honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyOf(member, canonical, 'p'), ...readers };
  refuseMember(member, 'a caller whose member pages, grants or lineage widen the member-access policy');}

/**
 * The store page policy for a read whose page fragment over `p` is `rendered` in the current context: the caller's
 * page policy, or the remote read floor (`remoteReadFloorSql('p')`, which with no labelled-only caller is the
 * no-caller page policy). A family that opts in with `callerReaders` also serves the caller's reader identities and
 * private-readable sources when the fragment is the canonical one for them. Any other fragment refuses.
 */
export function storePageTextPolicy(
  member: string,
  rendered: () => string,
  opts: PagePolicyOpts = {},
): StorePrivacyPolicy {
  const text = normalizeConceptInputs(rendered());
  const baseline = withoutCallerAccess(() => privatePagesFilterForCaller('p'));
  if (text === normalizeConceptInputs(baseline)) return pagePolicyFlags(member, baseline);
  if (opts.callerReaders) {
    const access = currentCallerAccess();
    if (opts.callerRecord && access.restricted !== false) {
      // Checked before the reader-only form too: that form would drop a record's coverage snapshot, and on a restricted
      // brain the store holds no folder rules to judge any caller by.
      refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    if (opts.pageRows && access.privateReadableSources.length > 0) {
      refuseMember(member, 'excludePrivate for a caller with a private-readable grant: the shadow reads its private pages as a leak', 'private_grant');
    }
    const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
    const canonical = withoutCallerAccess(() =>
      withCallerAccess({ ...readers, hidePrivate: true }, () => privatePagesFilterForCaller('p')));
    if (text === normalizeConceptInputs(canonical)) return { ...pagePolicyFlags(member, canonical), ...readers };
    if (opts.callerRecord && callerStoreRecord(access)) {
      // A remote caller's record (remoteCallerAccess) on an unrestricted brain (checked above): its reader identity, grant,
      // folder rules and pending prefixes, in the short member-access form. The reference keeps the record's remote policy,
      // whose schema version picks the owner-only and concept-input forms (readSchemaVersion), so a shadow child with no
      // engine scope renders the same forms as the request did.
      const folders = {
        satisfiedRuleIds: [...access.satisfiedRuleIds],
        folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })),
      };
      const record = withoutCallerAccess(() => withCallerAccess(
        { ...readers, ...folders, hidePrivate: true, restricted: false, ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}) },
        () => privatePagesFilterForCaller('p')));
      if (text === normalizeConceptInputs(record)) {
        return {
          ...pagePolicyFlags(member, record), ...readers, callerRecord: true,
          ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
          ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
          open: true,
        };
      }
    }
  }
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * Refuses a read under the lineage form of the owner-only rule when the store cannot judge it the way the SQL does.
 * A global `('*', 'unguarded')` or `('*', 'row_security')` mark (copied by the shadow seed) makes the SQL read every
 * derived row and synthesized concept or question as owner-only, which the store does not do (`owner_only_closed`).
 * `rowLineage` reads also need each row's own recorded inputs (timeline rows), which the store keeps for no row, so
 * they serve only a brain that never held owner-only data (`owner_only_lineage`). The closed form hides every page
 * while the guard is on, the store included, so it needs neither. The state is one read before the member's own read:
 * a mark or owner-only source added between the two can only make the primary hide more, a diff, never a false match.
 */
export async function refuseUnmodelledLineage(
  brain: StoreBrain,
  member: string,
  policy: StorePrivacyPolicy | undefined,
  opts: { slug?: string; rowLineage?: boolean } = {},
): Promise<void> {
  if (policy?.ownerOnly !== 'lineage') return;
  const state: { closed?: boolean; rowSecurity?: boolean; held?: boolean; mirrorGap?: string | null } =
    await storeCall({ member, slug: opts.slug }, () => brain.ownerOnlyMarkState());
  // A copy an older seed wrote reports closed and held because it cannot know, not because of a mark: the store's own
  // read would refuse it with `shadow_reseed_required`, so this refusal names that code and the way out too.
  if (typeof state.mirrorGap === 'string') throw reseedRequired(member, state.mirrorGap);
  if (state.closed !== false || state.rowSecurity !== false) {
    refuseMember(member, 'excludePrivate while a global owner-only mark closes lineage: the store does not read lineage closed', 'owner_only_closed');
  }
  if (opts.rowLineage && state.held !== false) {
    refuseMember(member, 'excludePrivate on a brain that holds owner-only data: the store keeps no timeline-row lineage', 'owner_only_lineage');
  }
}

/** The refusal the store gives a function-form read of a copy whose seed did not copy the owner-only marks (owner_only.rs `reseed_required`). */
function reseedRequired(member: string, found: string): Error {
  return Object.assign(new Error(
    `shadow_reseed_required: this shadow copy cannot answer a non-owner ${member} read. Its owner-only mirror marker is ${found}, `
    + 'not the one this build writes: the seed that wrote it did not copy the owner-only marks, so the copy cannot tell which rows the '
    + 'primary hides. Nothing was read or changed. See rust/docs/store/seed.md#shadow_reseed_required. Ask the brain owner to '
    + 'confirm an authoritative primary and approve replacing this shadow copy, then follow the documented shadow reseed steps; '
    + 'do not delete an authoritative Rust brain.'), { code: 'shadow_reseed_required' });
}

/**
 * Whether `access` is a plain non-owner caller record the store models (privacy.rs `caller_record`): no owner read, no
 * audience, no actor, no lineage or labelled-only grant, privacy not relaxed. Any other record refuses.
 */
function callerStoreRecord(access: ReturnType<typeof currentCallerAccess>): boolean {
  return !access.owner && !access.lineage && !access.labelledOnly && !access.ownerReadsRestricted && access.hidePrivate
    && access.audience === null && access.audienceIdentities.length === 0 && access.audienceKindMembers.length === 0 && access.actor === null;
}

/** The process-setting and owner-only flags of a rendered page policy over `p`. */
export function pagePolicyFlags(member: string, sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('p')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('p')),
    ownerOnly: ownerOnlyOf(member, sql, 'p'),
  };
}

/**
 * Every key hybridSearch's option bag carries that does not decide which pages a marker read may see: the search's own
 * settings, callbacks and internal flags, and `takesHoldersAllowList`, which only the takes reads honour. hybridSearch
 * hands the page-marker reads (stampContentFlags, stampUnverifiedExtractions) and the ranking reads
 * (getBacklinkCounts, getAdjacencyBoosts, supersedingPageSlugs) that whole bag as their policy, and PGLite
 * reads only the page policy out of it (src/core/search/read-policy-sql.ts), so these change nothing here. The list is
 * checked against the two option types below: a new key in either one fails the type check until it is listed.
 */
export const HYBRID_BAG_KEYS = [
  'expansion', 'anyWordFill', 'decide', 'aliasTokenHop', 'onRelationalMeta', 'mode', 'expandFn', 'expansionVariantBudget',
  'keywordArmConfidenceFloor', 'metadataBoostGate', 'rerankGate', 'pageRankCut', 'explainTarget', 'explain', 'rrfK', 'dedupOpts',
  'onMeta', 'onRerankPool', '_queryEmbedDeadline', '_queryPrefix', '_embeddingOptedOut', '_timings', 'queryEmbedFn',
  'onQueryEmbedding', '_telemetryCacheStatus', '_searchModeInput', 'limit', 'offset', 'onVectorPoolMeta', 'vectorLegacyGuard',
  'hnswIterativeScan', 'cjkKeyword', 'onKeywordIncomplete', 'adaptiveReturn', 'autocut', 'type', 'types', 'where',
  'exclude_slugs', 'exclude_slug_prefixes', 'source_boosts', 'include_slug_prefixes', 'detail', 'language', 'symbolKind',
  'nearSymbol', 'walkDepth', 'orFallback', 'orFill', 'recallProbes', 'keywordTimeoutCache', 'visibleKeyword', 'rankQuery', 'keywordPhrase', 'embeddingColumn',
  'afterDate', 'afterDateInclusive', 'beforeDate', 'beforeDateInclusive', 'recencyBoost', 'salience', 'recency', 'since',
  'until', 'tokenBudget', 'useCache', 'intentWeighting', 'reranker', 'floorRatio', 'crossModal', 'graph_signals',
  'relationalRetrieval', 'relationalRetrievalDepth', 'relationalRerankPin', 'relationalPlanner', 'relationalOrientOneHop',
  'relationalChainSlots', 'takesHoldersAllowList', 'applyBacklinks', 'decayMap', 'fallback', 'graphSignalsEnabled',
  'onGraphMeta', 'onScoreDistribution', 'query', 'titleBoost', 'skipMetadataBoosts',
] as const;
type BagKey = Exclude<keyof HybridSearchOpts | keyof PostFusionOpts, keyof PageReadScope>;
// Both directions: every listed key is a key of the bag, and every key of the bag that is not a page policy key is listed.
const HYBRID_BAG_KEYS_CHECKED: readonly BagKey[] = HYBRID_BAG_KEYS;
const HYBRID_BAG_KEYS_COMPLETE: [Exclude<BagKey, (typeof HYBRID_BAG_KEYS)[number]>] extends [never] ? true : never = true;
void HYBRID_BAG_KEYS_CHECKED;
void HYBRID_BAG_KEYS_COMPLETE;
