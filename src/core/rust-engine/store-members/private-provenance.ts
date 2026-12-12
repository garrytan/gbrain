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
 * privateProvenanceFilterUnderPolicy; the other form has none), plus a labelled-only grant (callerReference: the store keeps a fact
 * to the caller's own member page, and with lineage to a provenance page that names it) and a member's lineage read
 * (`provenanceLineage`: the first form's lineage case judges the provenance page by the member's lineage; the second form's
 * provenance part is the plain one, so lineage changes only its labelled-only conjunct and its entity gate; RUST_ENGINE.md row
 * 32e-b-4). An audience of several identities is served only where the member opts in (`audience`, GBRA-231). Any other caller (an
 * audience elsewhere, an owner's lineage read, a relaxed remote read) refuses with `engine_capability_missing`.
 *
 * A page read under `excludePrivate` (pageReadFilter, src/core/search/read-policy-sql.ts) adds the page policy
 * `privatePagesFilterForCaller('p')` instead, which the entity gate of the fact policy applies to its entity page;
 * `storePagePolicy` refuses the same way and sends the same flags (`entityPrivacy` is then the privacy part of `p`).
 * A page family that opts in with `callerReaders` also serves a caller whose record holds only a reader identity
 * (its member id and groups), a private-readable grant, and the folder rules it satisfies and the pending prefixes
 * its record holds: the member renders the page policy for a fresh record of just those, and when the caller's text
 * equals it, the store reads them from the policy (`readers_allowed`, `orPrivateReadableSource` and `FolderAccess` in
 * privacy.rs). An owner record (the local owner reading with privacy off, or a remote owner reading its own lineage)
 * is served when its text equals the same record's rendering with the owner fields: that text has no owner-only test
 * (`ownerOnly` off) and, for the local owner, no privacy part (`entityPrivacy` false, and `provenancePrivacyOff` for a
 * fact policy). A labelled-only grant and a member's lineage read are served through callerReference (the grant and the
 * lineage rule ride in the reference record and in the flags the store reads); relaxed reads still refuse.
 *
 * Every text the store serves ends with the owner-only test (access/owner-only.ts), in the `fn` or the `closed` form
 * by the schema version the context carries; `ownerOnly` sends the form the text holds (owner_only.rs).
 *
 * A remote read on a brain that holds no member restriction (config access.restrictions_present unset, so
 * `CallerAccess.restricted` is false) renders the short member-access form `page_readers IS NULL AND
 * folder_rule_ids IS NULL`: no page that names readers, no origin walk. The member compares such a caller's text with
 * the forms rendered under `restricted: false` and sends `open` (privacy.rs `readers_allowed`). The store's own flag
 * then decides: unset, it applies the short form as written; set (the caller's flag read was stale, or an operator
 * cleared the config row), it applies the short form and the full form's origin walk too, so the read is never wider
 * than either form. The Rust page write sets the flag (access_flag.rs), so a Rust brain that once held a `readable_by`
 * page renders the full form unless the caller's read was stale.
 *
 * The concept-input test is rendered either inline or as a call of `gbrain_concept_inputs_private` (migration v311),
 * by the schema version the context carries. The two forms are the same test, so the comparison reads both as one.
 */
import {
  type CallerAccess,
  callerAccessAllowedSql,
  currentCallerAccess,
  privacyAliasSql,
  privatePagesFilterForCaller,
  privatePagesFilterFragment,
  privateSnapshotFilterFragment,
  withCallerAccess,
  withoutCallerAccess,
  callerAccessRecord,
  privateProvenanceFilterUnderPolicy,
  privateFactFilterForCaller,
  privateFactFilterForReader,
  privacyPartSql,
  remoteProvenanceFloorSql,
  remoteReadFloorSql,
  readPolicyFragment,
  ownerReadPolicyFragment,
  labelledOnlyTerms,
} from '../../search/private-visibility.ts';
import type { ReflexPrivacy } from '../../engine-sql/reflex-reads.ts';
import type { RetirementPrivacy } from '../../engine-sql/entity-reads.ts';
import { MEMBER_PAGE_PREFIX } from '../../access/principals.ts';
import { ownerOnlyFactSql, ownerOnlyPageSql, ownerOnlyTakeSql, ownerOnlyTimelineSql } from '../../access/owner-only.ts';
import type { HybridSearchOpts, PostFusionOpts } from '../../search/hybrid.ts';
import type { PageReadScope } from '../../types.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall } from './common.ts';
import { accessDerivationOn, accessSelfCheckMismatch, selfChecked } from '../access-self-check.ts';
import { onSeededStore } from '../seeded-store.ts';
import { validQualifiedRuleId } from '../../access/folder-rules.ts';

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
  /** The remote floor (`remoteProvenanceFloorSql`): the provenance page only, with no entity or holding-page gate. */
  provenanceOnly?: boolean;
  /** The owner-only test the text ends with (ownerOnlyAllowedSql / ownerOnlyFactAllowedSql), by form; 'off' when it has none. */
  ownerOnly: StoreOwnerOnlyForm;
  /**
   * The caller renders the short member-access form (`CallerAccess.restricted` false); the store's flag
   * (`access.restrictions_present`) decides the rest (`open` in privacy.rs).
   */
  open?: boolean;
  /** The owner read rule (`ownerReadPolicyFragment`): a derived page's origins are judged by `identity`. */
  ownerRead?: boolean;
  /** The folder rules the caller satisfies (`CallerAccess.satisfiedRuleIds`, `source:rule_id`); a page under only these passes. */
  satisfiedRuleIds?: string[];
  /** The prefixes the caller's record reads as nobody (`CallerAccess.folderCoverage`): a page under one is hidden. */
  folderCoverage?: { source_id: string; prefix: string }[];
  /**
   * The text is a caller record's rendering: `folderCoverage` is the whole pending test (`coverageSql` inside a record
   * renders no live conjunct), so a prefix the store holds pending that the record does not name hides nothing.
   */
  callerRecord?: boolean;
  /** A local owner's fact policy with privacy off: the provenance page is judged with no privacy part. */
  provenancePrivacyOff?: boolean;
  /**
   * A member's fact read with `access.members_read_lineage` on. true: the text holds the lineage case of
   * privateProvenanceFilterUnderPolicy (the caller's own member page by its identity, any other `memory/members/` page by the empty
   * identity, every other page by `lineageAccessSql` judged as an origin and the privacy part). false: the plain provenance part
   * (privateFactFilterForCaller). Absent: no lineage (`provenance_lineage` in privacy.rs).
   */
  provenanceLineage?: boolean;
  /**
   * The owner lineage read's fact policy (GST-2490, the opt-in off, no audience): a provenance page that is neither
   * `memberPage` nor another member page is judged by `identity` under the owner read rule (`lineageAccessSql`).
   */
  ownerLineage?: boolean;
  /**
   * The labelled-only conjunct (`labelledOnlySql`): the page names one of `identity` or has a folder rule in `satisfiedRuleIds`
   * (`LabelledOnly` in privacy.rs). `lineage`: access.members_read_lineage is on, so a derived page also passes when every
   * origin names the caller (gbrain_access_origin_labelled_for). `member`: the caller's member id, the one member page a fact
   * is read on (`labelledOnlyFactSql`). A stored write's writer sends neither (no lineage, no facts).
   */
  labelledOnly?: { identity: string[]; satisfiedRuleIds: string[]; lineage?: boolean; member?: string };
  /**
   * GBRA-231 (shared agents): an audience of several identities, one entry per member (`CallerAccess.audienceIdentities`). A page
   * passes the page policy only when its readers meet every entry (`accessAllowedForAllSql`); `identity` is then empty. The
   * provenance page of a fact is judged by the empty identity, as the SQL does.
   */
  audience?: string[][];
}

/** `OwnerOnlyForm` (access/owner-only.ts), plus 'off' for a text with no owner-only test (`OwnerOnlyForm` in owner_only.rs). */
export type StoreOwnerOnlyForm = 'fn' | 'closed' | 'off';

/**
 * The form of the owner-only test in a rendered policy whose row alias is `alias` (`pages` for a page policy, `facts`
 * for a fact policy, `takes` or `timeline_entries` for a row's own test): the v320 function call (or its v328 form with the login's read mode, always the exact lineage in the
 * store), the closed test (any owner-only source or the held flag), or none. The same text never holds two forms (one
 * schema version renders both conjuncts), so the first match decides.
 */
export function ownerOnlyFormIn(sql: string, table: 'pages' | 'facts' | 'takes' | 'timeline_entries', alias: string): StoreOwnerOnlyForm {
  const render = { pages: ownerOnlyPageSql, facts: ownerOnlyFactSql, takes: ownerOnlyTakeSql, timeline_entries: ownerOnlyTimelineSql }[table];
  const rendered = (form: 'mode' | 'fn' | 'closed') => render(alias, form);
  if (sql.includes(rendered('fn')) || sql.includes(rendered('mode'))) return 'fn';
  return sql.includes(rendered('closed')) ? 'closed' : 'off';
}

/**
 * The page fragment a page-text policy renders (`PageFragment` in rust/crates/gbrain-store/src/access_derive.rs):
 * the caller's page policy, the remote read floor, or the no-caller fragment (which `readPolicyFragment('p', [], true)`
 * renders too). Only the self-check reads it; it checks the label against the rendered text first.
 */
export type StorePageFragment = 'caller' | 'floor' | 'plain';
/** The fact fragment a fact policy renders (`FactFragment` in access_derive.rs). */
export type StoreFactFragment = 'under_policy' | 'for_caller' | 'for_reader';

const PAGE_FRAGMENTS: Readonly<Record<StorePageFragment, () => string>> = {
  caller: () => privatePagesFilterForCaller('p'),
  floor: () => remoteReadFloorSql('p'),
  plain: () => privatePagesFilterFragment('p'),
};
const FACT_FRAGMENTS: Readonly<Record<StoreFactFragment, () => string>> = {
  under_policy: () => privateProvenanceFilterUnderPolicy('facts'),
  for_caller: () => privateFactFilterForCaller('facts'),
  for_reader: () => privateFactFilterForReader('facts'),
};

/** Under the self-check: the call site's fragment label renders the call site's own text, or the read refuses. */
function checkFragment(member: string, mode: string, rendered: () => string, labelled: (() => string) | undefined): void {
  if (!labelled) throw accessSelfCheckMismatch(member, mode, '$fragment (no label)');
  if (normalizeConceptInputs(rendered()) !== normalizeConceptInputs(labelled())) throw accessSelfCheckMismatch(member, mode, '$fragment');
}

/** The no-caller page policy's flags (`pagePolicyFlags(privatePagesFilterFragment('p'))`), derived by the store under the multi-user switch. */
export function plainPageFlags(member: string): StorePrivacyPolicy {
  return selfChecked(member, { mode: 'plain_page_flags' }, () => pagePolicyFlags(privatePagesFilterFragment('p')));
}

/** Whether the privacy part honours the aliases (`pagePolicyFlags(privacyPartSql('p')).honorAliases`), derived by the store under the multi-user switch. */
export function privacyPartAliases(member: string): boolean {
  return selfChecked(member, { mode: 'privacy_part_aliases' }, () => pagePolicyFlags(privacyPartSql('p')).honorAliases);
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
 * member-page case. The caller is judged by judgeWidenedCaller, so a caller on a brain that never named readers
 * (`restricted` false), anonymous or with a member identity, is also served under the restricted rendering. A caller
 * that renders the short member-access form (`restricted` false) is compared with references in that form, and its
 * policy carries `open`, so the store hides every page that names readers whoever the caller is, as the short form
 * does; a member identity retried under the restricted rendering keeps `open` too. Any other caller refuses.
 */
export function storePrivacyPolicy(
  member: string,
  excludePrivate: unknown,
  rendered: () => string,
  opts: { callerReaders?: boolean; fragment?: StoreFactFragment; audience?: boolean } = {},
): StorePrivacyPolicy | undefined {
  if (!accessDerivationOn()) return storePrivacyPolicyRendered(member, excludePrivate, rendered, opts);
  checkFragment(member, 'fact', rendered, opts.fragment ? FACT_FRAGMENTS[opts.fragment] : undefined);
  return selfChecked(member, { mode: 'fact', excludePrivate: excludePrivate === true, fragment: opts.fragment!, callerReaders: opts.callerReaders === true, ...(opts.audience ? { audience: true } : {}) },
    () => storePrivacyPolicyRendered(member, excludePrivate, rendered, opts));
}

function storePrivacyPolicyRendered(
  member: string,
  excludePrivate: unknown,
  rendered: () => string,
  opts: { callerReaders?: boolean; audience?: boolean },
): StorePrivacyPolicy | undefined {
  if (excludePrivate !== true) return undefined;
  const openFlag = currentCallerAccess().restricted === false ? { open: true } : {};
  const policy = judgeWidenedCaller<StorePrivacyPolicy>(readers => {
    const open = currentCallerAccess().restricted === false;
    const text = normalizeConceptInputs(rendered());
    for (const form of FACT_FORMS) {
      const base = open ? { restricted: false } : {};
      const baseline = renderForStoreCaller(base, () => form.sql('facts'));
      if (text === normalizeConceptInputs(baseline)) return { ...factPolicyFlags(baseline), ...recordRenderingFlag(base) };
    }
    // An audience of several identities, for a member that judges the policy through `PrivacyPolicy.audience` (access_derive.rs
    // `audience_fact_policy` derives the same policy, so the self-check and a principal session agree).
    if (opts.audience) {
      const audience = audienceFactPolicyRendered(text, readers, open);
      if (audience) return audience;
    }
    if (!opts.callerReaders) return undefined;
    const own = readers.identity.find(p => p.startsWith('member:'))?.slice('member:'.length);
    // The reader record, then (for an owner) the same record with the owner fields; each compared by its exact text.
    const access = currentCallerAccess();
    // The caller's own folder rules and pending prefixes ride in its record, as storePageTextPolicy's do; the store
    // judges a held fact under a satisfied rule by them.
    const folders = {
      satisfiedRuleIds: [...access.satisfiedRuleIds],
      folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })),
    };
    // sharedHeldRuledSql renders no satisfied rule unless every id is a valid qualified id; the store is sent none then.
    const validRules = folders.satisfiedRuleIds.every(validQualifiedRuleId);
    const stored = {
      ...(folders.satisfiedRuleIds.length && validRules ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
      ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
    };
    // A labelled-only grant and a member's lineage read ride in the reference record and the flags (callerReference): the canonical
    // text is rendered under the same lineage record as the caller's own, so a text match is the proof (row 32e-b-4).
    const reference = callerReference();
    if (!reference) return undefined;
    const records: Array<Partial<CallerAccess>> = [{ ...readers, ...reference.record, hidePrivate: true, restricted: !open }];
    if (folders.satisfiedRuleIds.length || folders.folderCoverage.length) records.push({ ...readers, ...folders, ...reference.record, hidePrivate: true, restricted: !open });
    if (access.owner) {
      records.push({ ...readers, hidePrivate: access.hidePrivate, restricted: !open, owner: true, ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) });
      if (access.lineage && !access.ownerReadsRestricted && access.audienceKindMembers.length === 0) {
        records.push({ ...readers, ...folders, hidePrivate: access.hidePrivate, restricted: !open, owner: true, lineage: true, ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) });
      }
    }
    for (const record of records) {
      for (const form of FACT_FORMS) {
        const canonical = renderForStoreCaller(record, () => form.sql('facts'));
        if (text !== normalizeConceptInputs(canonical)) continue;
        const memberPage = own === undefined ? undefined : `${MEMBER_PAGE_PREFIX}${own}`;
        const judged = form.memberCase && memberPage !== undefined && canonical.includes(`pp.slug = '${memberPage}'`);
        // A local owner reading with privacy off renders no privacy part on the provenance page either.
        const provenancePrivacyOff = record.owner === true && !canonical.includes(privateSnapshotFilterFragment('pp'));
        const withFolders = 'satisfiedRuleIds' in record || 'folderCoverage' in record;
        // A member's lineage read (never an owner record: its text holds no lineage reference). The lineage case of the first form
        // is read off the canonical text; the second form has none.
        const lineage = record.lineage === true && record.owner !== true;
        const lineageCase = form.memberCase && canonical.includes(`CASE WHEN starts_with(pp.slug, '${MEMBER_PAGE_PREFIX}') THEN`);
        const lineageFlags = lineage ? { provenanceLineage: lineageCase, callerRecord: true } : {};
        // The owner's own lineage read (the owner record with lineage, GST-2490). The first form judges the provenance page by
        // the owner read rule, served as `ownerLineage`. The second form's provenance part is the plain no-caller fragment:
        // only its entity gate reads the owner's lineage, so it is served as `ownerRead` with `provenanceLineage` false
        // (the provenance page judged with no identity), never `ownerLineage`.
        const ownerLineageFlags = record.lineage === true && record.owner === true
          ? (form.memberCase ? { ownerRead: true, ownerLineage: true, callerRecord: true } : { ownerRead: true, provenanceLineage: false, callerRecord: true })
          : {};
        const recordFlags = recordRenderingFlag(record);
        return { ...factPolicyFlags(canonical), ...readers, ...(withFolders ? stored : {}), ...(judged ? { memberPage } : {}), ...(provenancePrivacyOff ? { provenancePrivacyOff: true } : {}), ...reference.flags, ...recordFlags, ...lineageFlags, ...ownerLineageFlags };
      }
    }
    return undefined;
  });
  if (policy) return { ...policy, ...openFlag };
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * The store policy for the remote provenance floor, remoteProvenanceFloorSql('facts'): the provenance page judged by
 * the plain page fragment (alias pp, world flag on), which reads no caller identity, plus the owner-only conjunct. The
 * store serves the no-caller rendering, and the rendering for a fresh record of the caller's `restricted` and `owner`
 * settings and remote policy: a caller record has no live pending-coverage test, an owner read drops the owner-only
 * test, and `restricted: false` renders the short member-access form (the store's `open`). A labelled-only caller, folder
 * coverage or a relaxed privacy setting renders other text and refuses.
 */
export function storeFloorPolicy(member: string): StorePrivacyPolicy {
  return selfChecked(member, { mode: 'floor_policy' }, () => storeFloorPolicyRendered(member));
}

function storeFloorPolicyRendered(member: string): StorePrivacyPolicy {
  const text = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
  const floor = (sql: string, open: boolean): StorePrivacyPolicy =>
    ({ ...factPolicyFlags(sql), entityPrivacy: false, provenanceOnly: true, ...(open ? { open: true } : {}) });
  const unscoped = withoutCallerAccess(() => remoteProvenanceFloorSql('facts'));
  if (text === normalizeConceptInputs(unscoped)) return floor(unscoped, false);
  const { restricted, owner } = currentCallerAccess();
  const fresh = renderForStoreCaller({ restricted, owner }, () => remoteProvenanceFloorSql('facts'));
  if (text === normalizeConceptInputs(fresh)) return floor(fresh, !restricted);
  const record = floorRecordRendered(text);
  if (record) return { ...floor(record.sql, !restricted), ...record.flags };
  refuseMember(member, 'the remote provenance floor for a caller whose labelled-only audience, relaxed privacy or other grants change it');
}

/**
 * The remote provenance floor of a caller that is labelled-only (its member pages and lineage, `labelledOnlyFactSql`) or whose record
 * holds pending folder prefixes (`coverageSql`), when the caller's own text equals the floor rendered for a fresh record of exactly
 * those grants: the caller's `restricted` and `owner` flags, its folder coverage, and for a labelled-only caller its identity,
 * satisfied folder rules, actor and lineage read (`callerReference`). The text match is the proof: a floor text this does not
 * reproduce is not one the store models. Undefined for any other caller (the plain floors above decide), for a labelled-only
 * audience of several identities (`callerReference` is null) and for an owner that is also labelled-only. `flags` is what the store
 * policy and the remote floor hold; the floor never reads the caller's identity except through the labelled-only terms, and a
 * record's folder rules are read by those terms alone, so a labelled-only floor is always sent as a caller record.
 */
export function floorRecordRendered(text: string): { sql: string; flags: Pick<StorePrivacyPolicy, 'labelledOnly' | 'folderCoverage' | 'callerRecord'> } | undefined {
  const access = currentCallerAccess();
  const labelled = access.labelledOnly === true;
  const folderCoverage = access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix }));
  if (!labelled && folderCoverage.length === 0) return undefined;
  if (labelled && access.owner) return undefined;
  const reference = callerReference();
  if (!reference) return undefined;
  const record: Partial<CallerAccess> = {
    restricted: access.restricted, owner: access.owner, ...(folderCoverage.length ? { folderCoverage } : {}),
    ...(labelled ? { identity: [...access.identity], satisfiedRuleIds: [...access.satisfiedRuleIds], ...(access.actor ? { actor: access.actor } : {}), ...reference.record } : {}),
  };
  const sql = renderForStoreCaller(record, () => remoteProvenanceFloorSql('facts'));
  if (text !== normalizeConceptInputs(sql)) return undefined;
  const labelledOnly = labelled ? reference.flags.labelledOnly : undefined;
  return {
    sql,
    flags: { ...(labelledOnly ? { labelledOnly } : {}), ...(folderCoverage.length ? { folderCoverage } : {}), callerRecord: true },
  };
}

/**
 * The store policy for the page policy of a page's member, `readPolicyFragment('pp', identity, true, satisfied)`: what
 * `readMemberPageWithdrawal` judges the provenance and entity pages by, for the member whose page a save lands on (not
 * the caller's own record). The store serves it for a member that meets no folder rule: a satisfied folder rule is not
 * modelled, so it refuses. For the brain owner it is the owner read rule ({@link storeOwnerReadPolicy}).
 * The text is compared with the same fragment for a fresh record of the caller's remote policy (the one that picks the
 * owner-only and concept-input forms), under the short member-access form when the caller renders it (`open`). An
 * identity the fragment drops as invalid (`validIdentity`) refuses, as the store would apply it as written.
 */
export function storeMemberReadPolicy(member: string, q: { owner: boolean; identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  return selfChecked(member, { mode: 'member_read', owner: q.owner, identity: [...q.identity], satisfied: [...q.satisfied] },
    () => storeMemberReadPolicyRendered(member, q));
}

function storeMemberReadPolicyRendered(member: string, q: { owner: boolean; identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  if (q.satisfied.length > 0) refuseMember(member, 'a member page whose reader meets a folder rule');
  if (q.owner) return storeOwnerReadPolicyRendered(member, q.identity);
  const text = normalizeConceptInputs(readPolicyFragment('p', q.identity, true, q.satisfied));
  const open = currentCallerAccess().restricted === false;
  const reference = renderForStoreCaller(open ? { restricted: false } : {}, () => readPolicyFragment('p', q.identity, true, []));
  const named = open || q.identity.every(id => text.includes(`'${id}'`));
  if (text === normalizeConceptInputs(reference) && named) {
    return { ...pagePolicyFlags(reference), identity: [...q.identity], ...(open ? { open: true } : {}) };
  }
  refuseMember(member, 'a member page read whose policy is not the one the store models');
}

/**
 * The store policy for what `ownerReachesFact` judges each page of a fact by, for an owner bound to a member:
 * `ownerReadPolicyFragment('pp', identity, satisfied)` (GST-2490's owner read rule with the opt-in off) AND
 * `readPolicyFragment('pp', identity, true, satisfied)` (`owner_reads_page` in privacy.rs). Both texts must equal the
 * same two fragments rendered for a reference caller, and the store reads the form off the reference that matches:
 * outside any caller record (the live pending prefixes), inside a caller record that holds the caller's folder coverage
 * (`callerRecord`, whose coverage replaces the live prefixes), and inside such a record for an owner (whose
 * readPolicyFragment has no owner-only test, `ownerOnly` off). The short member-access form of a brain with no
 * restriction (`restricted` false) is the same record with `open`. Any other ambient caller (a labelled-only or audience
 * record, a text that differs in any other way) matches none of them and refuses. The identity and the satisfied rule
 * ids must appear in the owner text as written: the fragments drop every one of them when one is not valid
 * (`validIdentity`, `validQualifiedRuleId`), which the store would not, so a set the text dropped refuses; the owner
 * text always renders the full form, so it decides this when the other is the short form.
 */
export function storeOwnerReachPolicy(member: string, q: { identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  return selfChecked(member, { mode: 'owner_reach', identity: [...q.identity], satisfied: [...q.satisfied] }, () => storeOwnerReachPolicyRendered(member, q));
}

function storeOwnerReachPolicyRendered(member: string, q: { identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  const access = currentCallerAccess();
  const open = access.restricted === false;
  const folderCoverage = access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix }));
  const owner = () => ownerReadPolicyFragment('pp', q.identity, q.satisfied);
  const readable = () => readPolicyFragment('pp', q.identity, true, q.satisfied);
  const ownerText = normalizeConceptInputs(owner());
  const readableText = normalizeConceptInputs(readable());
  const named = [...q.identity, ...q.satisfied].every(id => ownerText.includes(`'${id}'`));
  const inRecord: Partial<CallerAccess> = { folderCoverage, restricted: !open };
  const references: Array<{ record: Partial<CallerAccess>; callerRecord: boolean }> = [
    { record: open ? { restricted: false } : {}, callerRecord: open },
    { record: inRecord, callerRecord: true },
    { record: { ...inRecord, owner: true }, callerRecord: true },
  ];
  if (named) {
    for (const { record, callerRecord } of references) {
      const ownerReference = renderForStoreCaller(record, owner);
      const readableReference = renderForStoreCaller(record, readable);
      const honorAliases = readableReference.includes(privacyAliasSql('pp'));
      if (ownerText !== normalizeConceptInputs(ownerReference) || readableText !== normalizeConceptInputs(readableReference)) continue;
      // The owner text holds no owner-only test, and both apply the same process setting.
      if (ownerOnlyFormIn(ownerReference, 'pages', 'pp') !== 'off' || ownerReference.includes(privacyAliasSql('pp')) !== honorAliases) continue;
      return {
        honorAliases,
        entityPrivacy: true,
        ownerOnly: ownerOnlyFormIn(readableReference, 'pages', 'pp'),
        identity: [...q.identity],
        ...(q.satisfied.length ? { satisfiedRuleIds: [...q.satisfied] } : {}),
        ...(open ? { open: true } : {}),
        ...(callerRecord ? { callerRecord: true, ...(folderCoverage.length ? { folderCoverage } : {}) } : {}),
      };
    }
  }
  refuseMember(member, 'an owner read of a fact\'s pages whose policy is not one the store models');
}

/**
 * The owner read rule, `ownerReadPolicyFragment('pp', identity, [])` (GST-2346, GST-2490 with the opt-in off): the
 * owner's readers and the privacy part, with a derived page's origins judged by the owner's identity
 * (`gbrain_access_origin_hidden_for`, the store's `ownerRead`) and no owner-only test. The text is compared with the
 * same fragment for a fresh record of the caller's remote policy. An identity with no valid member principal renders
 * `FALSE` (the owner reads no page but its own) and refuses, and so does an identity the fragment drops as invalid.
 */
function storeOwnerReadPolicyRendered(member: string, identity: readonly string[]): StorePrivacyPolicy {
  const text = normalizeConceptInputs(ownerReadPolicyFragment('p', identity, []));
  const reference = normalizeConceptInputs(renderForStoreCaller({}, () => ownerReadPolicyFragment('p', identity, [])));
  const named = identity.every(id => text.includes(`'${id}'`));
  if (text !== 'FALSE' && text === reference && named) {
    const flags = pagePolicyFlags(reference);
    if (flags.ownerOnly === 'off') return { ...flags, identity: [...identity], ownerRead: true };
  }
  refuseMember(member, 'an owner read of a member page whose policy is not the one the store models');
}

/** The process-setting flags of a rendered fact policy, and its owner-only form. */
function factPolicyFlags(sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('pp')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('entity_pp')),
    ownerOnly: ownerOnlyFormIn(sql, 'facts', 'facts'),
  };
}

/**
 * How a page family opts in to callers. `callerReaders` serves a reader identity and a private-readable grant.
 * `callerRecord` and `pageRows` name the shadow-compared reads, and change anything only on a seeded store
 * (seeded-store.ts). There `callerRecord` serves a remote caller's record only on an unrestricted brain: the seed does
 * not copy folder rules or the pages' folder-rule stamps, so on a restricted brain the store would show a member a page
 * the primary hides (any caller record refuses there, `folder_rules_unseeded`). `pageRows` marks a read whose rows are
 * pages: the shadow judges a returned `visibility: private` page as a leak, so a caller with a private-readable grant
 * refuses (`private_grant`) instead of pausing the shadow on a page the grant lets it read. A store that holds its brain
 * as the primary has its own folder rules and stamps and serves these callers as every other page family does: the
 * Rust arm of test/engine-parity (pages, timeline, link-read-options, keyword-visibility, remote-access-matrix and
 * others) holds those reads to PGLite's bytes.
 */
export interface PagePolicyOpts {
  callerReaders?: boolean;
  callerRecord?: boolean;
  pageRows?: boolean;
  /** The fragment never reads the caller's readers (the no-caller policy a `world` mark reports): see storePageTextPolicy. */
  noReaders?: boolean;
  fragment?: StorePageFragment;
  renderedIn?: { record: CallerAccess | null };
  /**
   * The store the read runs on holds no folder rules of its own: a shadow store seeded from a primary (the seed copies no
   * folder rules, pending coverage or folder-rule stamps; see `storeFoldersUnseeded`). With it set, `callerRecord` and
   * `pageRows` refuse as described above. A brain whose folder rules are the store's own (a served Rust brain) leaves it
   * unset and serves those callers from the store's flag and rules.
   */
  unseeded?: boolean;
  /**
   * Serves an audience of several identities ({@link audienceReference}). Only a read whose store member judges the page policy
   * through `PrivacyPolicy.audience` (privacy.rs `caller_access_allows`) opts in; every other member refuses the audience.
   */
  audience?: boolean;
}

/**
 * Whether `brain` is a store seeded from a primary that holds none of the primary's folder rules: the shadow's store sets
 * `foldersUnseeded` when it opens one, and a served call of a seeded engine runs inside the seeded-store scope
 * (seeded-store.ts); either says the store is a seed. Any other store (the primary Rust brain, served or not) keeps its
 * own rules.
 */
export function storeFoldersUnseeded(brain: object): boolean {
  return (brain as { foldersUnseeded?: unknown }).foldersUnseeded === true || onSeededStore();
}

/** `base` with the unseeded gate of `brain` (a read that opts in to `callerRecord` or `pageRows` passes it to storePagePolicy). */
export function pageReadOpts(brain: object, base: PagePolicyOpts): PagePolicyOpts {
  return storeFoldersUnseeded(brain) ? { ...base, unseeded: true } : base;
}

/** The opt-in of the shadow-compared page reads (getPage, listPages): readers, records, and page rows. */
export const PAGE_ROWS_CALLER: PagePolicyOpts = { callerReaders: true, callerRecord: true, pageRows: true };
/** The opt-in of the shadow-compared reads that return no page rows (links, timeline, keyword counts). */
export const CALLER_RECORD: PagePolicyOpts = { callerReaders: true, callerRecord: true };

/**
 * Refuses a read under the lineage form of the owner-only rule (`ownerOnly: 'fn'`, the `gbrain_owner_only_lineage` call)
 * when the store cannot judge it the way the SQL does. A global `('*', 'unguarded')` or `('*', 'row_security')` mark
 * (copied by the shadow seed) makes the SQL read every derived row and synthesized concept or question as owner-only,
 * which the store does not do (`owner_only_closed`). `rowLineage` reads also need each row's own recorded inputs (timeline
 * rows), which a seeded store keeps for no row (the seed drops them), so there they serve only a brain that never held
 * owner-only data (`owner_only_lineage`); a store that holds its brain as the primary keeps them (owner_only.rs,
 * owner_only_marks.rs) and serves the read. The closed form hides every page while the guard is on, the store included, so it needs
 * neither. The state is one read before the member's own read: a mark or owner-only source added between the two can
 * only make the primary hide more, a diff, never a false match.
 */
export async function refuseUnmodelledLineage(
  brain: StoreBrain,
  member: string,
  policy: StorePrivacyPolicy | undefined,
  opts: { slug?: string; rowLineage?: boolean } = {},
): Promise<void> {
  if (policy?.ownerOnly !== 'fn') return;
  const state: { closed?: boolean; rowSecurity?: boolean; held?: boolean; mirrorGap?: string | null } =
    await storeCall({ member, slug: opts.slug }, () => brain.ownerOnlyMarkState());
  // A copy an older seed wrote reports closed and held because it cannot know, not because of a mark: the store's own
  // read would refuse it with `shadow_reseed_required`, so this refusal names that code and the way out too.
  if (typeof state.mirrorGap === 'string') throw reseedRequired(member, state.mirrorGap);
  if (state.closed !== false || state.rowSecurity !== false) {
    refuseMember(member, 'excludePrivate while a global owner-only mark closes lineage: the store does not read lineage closed', 'owner_only_closed');
  }
  if (opts.rowLineage && storeFoldersUnseeded(brain) && state.held !== false) {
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
 * True inside a non-owner member's session: the store built the current caller record for a remote request (it carries the
 * fresh remote policy) and the caller is not the brain owner. A page read there always applies the caller's page policy,
 * whatever `excludePrivate` the call carries. Outside a record (the local CLI, jobs) and for the owner it is false, so those
 * reads keep the policy they ask for.
 */
export function inNonOwnerMemberSession(): boolean {
  const access = currentCallerAccess();
  return access.remotePolicy !== null && !access.owner;
}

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
  return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { ...opts, fragment: 'caller' });
}

/**
 * The store page policy for a read whose page fragment over `p` is `rendered` in the current context: the caller's
 * page policy, or the remote read floor (`remoteReadFloorSql('p')`, which with no labelled-only caller is the
 * no-caller page policy). A family that opts in with `callerReaders` also serves the caller's reader identities,
 * private-readable sources, satisfied folder rules and folder coverage when the fragment is the canonical one for them.
 * A family whose fragment never reads the caller's readers (`privatePagesFilterFragment`, the no-caller policy a
 * `world` mark reports) opts in with `noReaders`: inside a caller record that fragment renders as the canonical policy
 * of a record with no readers, which it is served as. The caller is judged by judgeWidenedCaller. A caller that renders
 * the short member-access form (`restricted` false) is compared with references in that form, and its policy carries
 * `open` (storePrivacyPolicy). Any other fragment refuses.
 */
export function storePageTextPolicy(
  member: string,
  rendered: () => string,
  opts: PagePolicyOpts = {},
): StorePrivacyPolicy {
  // A store seeded without folder rules (a shadow's) is judged here, never by the store's derivation: the derivation does
  // not know the store holds none of the primary's rules, so it would serve a caller record this file refuses. `unseeded`
  // covers a store read inside the seeded-store scope too: every caller-record read sets it through pageReadOpts.
  if (!accessDerivationOn() || opts.unseeded) return storePageTextPolicyRendered(member, rendered, opts);
  const labelled = opts.fragment ? PAGE_FRAGMENTS[opts.fragment] : undefined;
  const at = opts.renderedIn;
  checkFragment(member, 'page_text', rendered, labelled && at
    ? () => withoutCallerAccess(() => at.record ? withCallerAccess(at.record, labelled) : labelled())
    : labelled);
  const renderedIn = at ? { renderedIn: { record: at.record ? JSON.parse(JSON.stringify(at.record)) : null } } : {};
  return selfChecked(member, { mode: 'page_text', fragment: opts.fragment!, callerReaders: opts.callerReaders === true, noReaders: opts.noReaders === true, ...renderedIn, ...(opts.audience ? { audience: true } : {}) },
    () => storePageTextPolicyRendered(member, rendered, opts));
}
function storePageTextPolicyRendered(
  member: string,
  rendered: () => string,
  opts: PagePolicyOpts,
): StorePrivacyPolicy {
  const openFlag = currentCallerAccess().restricted === false ? { open: true } : {};
  const outerAccess = currentCallerAccess();
  // On a seeded store, a caller record on a restricted brain refuses before the no-caller comparison below: an unbound
  // remote record renders that same text under its remote policy, yet the primary judges it by folder rules and
  // folder-rule stamps the seed never copies. A read with no caller record (the CLI, a callerless shadow sample) still
  // compares.
  const seeded = opts.callerRecord === true && (opts.unseeded === true || onSeededStore());
  if (seeded && callerAccessRecord() !== null && outerAccess.restricted !== false) {
    refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
  const policy = judgeWidenedCaller<StorePrivacyPolicy>(callerReaders => {
    const access = currentCallerAccess();
    const open = access.restricted === false;
    const text = normalizeConceptInputs(rendered());
    const baseline = renderForStoreCaller(open ? { restricted: false } : {}, () => privatePagesFilterForCaller('p'));
    if (text === normalizeConceptInputs(baseline)) return pagePolicyFlags(baseline);
    // The six shadow-compared page reads opt in with `callerRecord` (and `pageRows`). On a seeded store, which holds no
    // folder rules, folder-rule stamps or non-page owner-only marks, each of these refuses by name here whatever the
    // caller's record, and never serves an answer the primary would hide. The check reads the caller as it arrived, not
    // the restricted retry's rendering of it. Off a seeded store the read goes on to the judgement below.
    if (seeded) {
      if (outerAccess.restricted !== false) {
        refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
      }
      if (opts.pageRows && outerAccess.privateReadableSources.length > 0) {
        refuseMember(member, 'excludePrivate for a caller with a private-readable grant: the shadow reads its private pages as a leak', 'private_grant');
      }
      // Only a plain non-owner record is served: an owner read, a lineage or labelled-only grant, an audience or a relaxed
      // privacy setting refuses on a seeded store, although a primary store serves them.
      if (!callerStoreRecord(outerAccess)) {
        refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
      }
    }
    // The remote read floor (remoteReadFloorSql for a caller with no labelled-only record) is the no-caller page policy
    // without its pending-coverage and unreadable-state clauses. The store judges it as a caller record with no readers,
    // grants or coverage: a page that names readers fails, and a pending prefix hides nothing (privacy.rs caller_record).
    const floor = renderForStoreCaller({ hidePrivate: true, ...(open ? { restricted: false } : {}) }, () => privatePagesFilterFragment('p'));
    if (text === normalizeConceptInputs(floor)) return { ...pagePolicyFlags(floor), identity: [], privateReadableSources: [], callerRecord: true };
    // The remote owner's read floor (an unbound owner connection's sources_not_readable test, remoteReadFloorSql): the same
    // floor without the owner-only test, since the owner reads its own owner-only pages. The flags read off it carry
    // `owner_only` off, which is what the text applies.
    if (access.owner) {
      const ownerFloor = renderForStoreCaller({ hidePrivate: true, owner: true, restricted: !open,
        ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) }, () => privatePagesFilterFragment('p'));
      if (text === normalizeConceptInputs(ownerFloor)) return { ...pagePolicyFlags(ownerFloor), identity: [], privateReadableSources: [], callerRecord: true };
    }
    // The remote read floor under a caller record that holds pending folder prefixes, and that of a labelled-only caller: the plain
    // fragment (ANDed, for a labelled-only caller, with its conjunct: remoteReadFloorSql), which reads no identity of the member-access
    // part. Rendered with the caller's record, it hides a page under a pending prefix of the record, so the prefixes are sent with
    // the labelled-only terms; the store reads the record's coverage, never its own live pending prefixes, for a record caller.
    if (!access.owner && access.audienceIdentities.length === 0 && (access.labelledOnly || access.folderCoverage.length > 0)) {
      const terms = access.labelledOnly ? callerReference()?.flags.labelledOnly : undefined;
      const folders = callerFolders();
      const record = { ...callerReaders, ...folders, ...(access.labelledOnly ? { labelledOnly: true } : {}), ...(access.labelledOnly && access.lineage ? { lineage: true } : {}), hidePrivate: true, restricted: !open };
      const callerFloor = renderForStoreCaller(record, () => remoteReadFloorSql('p'));
      if ((terms || !access.labelledOnly) && text === normalizeConceptInputs(callerFloor)) {
        return {
          ...pagePolicyFlags(callerFloor), identity: [], privateReadableSources: [], callerRecord: true,
          ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
          ...(terms ? { labelledOnly: terms } : {}),
        };
      }
    }
    // An audience of several identities, for a member that judges the policy through `PrivacyPolicy.audience` (access_derive.rs
    // `audience_page_policy` derives the same policy, so the self-check and a principal session agree).
    if (opts.audience) {
      const audience = audiencePagePolicyRendered(text, callerReaders, open);
      if (audience) return audience;
    }
    if (!opts.callerReaders && !opts.noReaders) return undefined;
    if (opts.noReaders) {
      const none = { identity: [], privateReadableSources: [] };
      const canonical = renderForStoreCaller({ ...none, hidePrivate: true, restricted: !open }, () => privatePagesFilterForCaller('p'));
      return text === normalizeConceptInputs(canonical) ? { ...pagePolicyFlags(canonical), ...none } : undefined;
    }
    const folders = {
      satisfiedRuleIds: [...access.satisfiedRuleIds],
      folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })),
    };
    // The caller's labelled-only grant and lineage read ride in the reference record and in the flags the store reads (callerReference).
    const reference = callerReference();
    const canonical = renderForStoreCaller({ ...callerReaders, ...folders, ...reference?.record, hidePrivate: true, restricted: !open }, () => privatePagesFilterForCaller('p'));
    const stored = {
      ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
      ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
    };
    if (reference && text === normalizeConceptInputs(canonical)) return { ...pagePolicyFlags(canonical), ...callerReaders, ...stored, ...reference.flags, callerRecord: true };
    // An owner record (the local owner, or a remote owner reading its own lineage): the same record with the owner
    // fields, compared by its exact text. Its text holds no owner-only test, and the local owner's no privacy part, so
    // the flags read off it (`owner_only` off, `entity_privacy` false) are what the text applies.
    if (opts.callerReaders && access.owner) {
      const owner = renderForStoreCaller({ ...callerReaders, ...folders, hidePrivate: access.hidePrivate, restricted: !open, owner: true,
        ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) }, () => privatePagesFilterForCaller('p'));
      if (text === normalizeConceptInputs(owner)) return { ...pagePolicyFlags(owner), ...callerReaders, ...stored, callerRecord: true };
      // The remote owner's lineage read (GST-2490, the opt-in off, no audience): the owner read rule, served as `ownerRead`.
      if (access.lineage && !access.ownerReadsRestricted && access.audienceKindMembers.length === 0) {
        const lineage = renderForStoreCaller({ ...callerReaders, ...folders, hidePrivate: access.hidePrivate, restricted: !open, owner: true, lineage: true,
          ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) }, () => privatePagesFilterForCaller('p'));
        if (text === normalizeConceptInputs(lineage)) return { ...pagePolicyFlags(lineage), ...callerReaders, ...stored, callerRecord: true, ownerRead: true };
      }
    }
    return undefined;
  });
  if (policy) return { ...policy, ...openFlag };
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * What the caller's own grants add to a fresh reference record (`renderForStoreCaller`) and to the policy the store reads:
 * the labelled-only grant (`labelledOnly`, with the member a fact is read on) and a member's lineage read (`lineage`, which the
 * store reads as `ownerRead` and, with the grant, `labelledOnly.lineage`). `record` goes into the reference the caller's text is
 * compared with; `flags` go into the policy served when it matches. An empty reference is an ordinary caller: nothing changes.
 * Null when the caller's grants are not modelled: a labelled-only audience of several identities (the rest of its policy is
 * `accessAllowedForAllSql` per identity). The owner's own lineage is the owner record's (storePageTextPolicy), never this.
 */
export interface CallerReference { record: Partial<CallerAccess>; flags: Partial<StorePrivacyPolicy> }

export function callerReference(): CallerReference | null {
  const access = currentCallerAccess();
  if (access.owner) return { record: {}, flags: {} };
  if (access.labelledOnly && access.audienceIdentities.length > 0) return null;
  const lineage = access.lineage === true;
  const lone = access.identity.find(p => p.startsWith('member:'))?.slice('member:'.length);
  const member = access.actor?.member ?? lone;
  return {
    record: { ...(access.labelledOnly ? { labelledOnly: true } : {}), ...(lineage ? { lineage: true } : {}) },
    flags: {
      ...(lineage ? { ownerRead: true } : {}),
      ...(access.labelledOnly ? { labelledOnly: { ...labelledOnlyTerms(access), ...(lineage ? { lineage: true } : {}), ...(member ? { member } : {}) } } : {}),
    },
  };
}

/**
 * An audience of several identities as the store reads it (GBRA-231, `PrivacyPolicy.audience`): the fresh record the caller's text is
 * compared with (`record`, which holds the audience, its labelled-only grant and nothing else of the caller) and the flags the store
 * policy carries when the text matches (`flags`). Null for any caller the store does not model as an audience, which then refuses:
 * fewer than two identities (`withCallerAccess` reads an audience of one as that identity), an owner read, an attested actor (its
 * member page would be the one a labelled-only fact may sit on), a lineage read, the owner's opt-in or an audience of audience-kind
 * members (`lineageReads` turns each of them off for an audience of several, so a record that still holds one is not the one the
 * text was rendered for).
 *
 * The identity is empty, as the SQL reads it (`identity: []`), and the labelled-only terms hold the union of the entries
 * (`labelledOnlyTerms`) with no member: `labelledOnlyFactSql` renders `AND FALSE` for it, so a labelled-only audience reads no fact,
 * on the store as on PGLite. A record that does not render the canonical text is never served (the text match is the proof).
 */
export function audienceReference(): CallerReference | null {
  const access = currentCallerAccess();
  if (access.audienceIdentities.length < 2) return null;
  if (access.owner || access.actor || access.lineage || access.ownerReadsRestricted || access.audienceKindMembers.length > 0) return null;
  return {
    record: {
      identity: [], audience: access.audience, audienceIdentities: access.audienceIdentities.map(entry => [...entry]),
      ...(access.labelledOnly ? { labelledOnly: true } : {}),
    },
    flags: {
      identity: [], audience: access.audienceIdentities.map(entry => [...entry]),
      ...(access.labelledOnly ? { labelledOnly: labelledOnlyTerms(access) } : {}),
    },
  };
}

/** The folder rules and pending prefixes of an audience record, as the store reads them (the satisfied set only when every id is valid, as the SQL does). */
function audienceFolders(): Pick<StorePrivacyPolicy, 'satisfiedRuleIds' | 'folderCoverage'> {
  const { satisfiedRuleIds, folderCoverage } = callerFolders();
  return {
    ...(satisfiedRuleIds.length && satisfiedRuleIds.every(validQualifiedRuleId) ? { satisfiedRuleIds } : {}),
    ...(folderCoverage.length ? { folderCoverage } : {}),
  };
}

/**
 * The page policy of an audience of several identities when `text` is `privatePagesFilterForCaller('p')` rendered for a fresh record
 * of that audience, its folder rules and prefixes (audienceReference): the store judges every page by each entry
 * (`caller_access_allows` in privacy.rs). Undefined when the caller is no such audience or the text differs.
 */
function audiencePagePolicyRendered(text: string, readers: StoreCallerReaders, open: boolean): StorePrivacyPolicy | undefined {
  const reference = audienceReference();
  if (!reference) return undefined;
  const folders = callerFolders();
  const canonical = renderForStoreCaller({ ...reference.record, privateReadableSources: readers.privateReadableSources, ...folders, hidePrivate: true, restricted: !open },
    () => privatePagesFilterForCaller('p'));
  if (text !== normalizeConceptInputs(canonical)) return undefined;
  return { ...pagePolicyFlags(canonical), ...readers, ...audienceFolders(), ...reference.flags, callerRecord: true };
}

/**
 * The fact policy of an audience of several identities when `text` equals either fact form rendered for a fresh record of that
 * audience (audienceReference): the entity and holding pages are judged by the audience, the provenance page by the empty identity
 * (as the text does), and a labelled-only audience reads no fact. Undefined when the caller is no such audience or no form matches.
 */
function audienceFactPolicyRendered(text: string, readers: StoreCallerReaders, open: boolean): StorePrivacyPolicy | undefined {
  const reference = audienceReference();
  if (!reference) return undefined;
  const record: Partial<CallerAccess> = { ...reference.record, privateReadableSources: readers.privateReadableSources, ...callerFolders(), hidePrivate: true, restricted: !open };
  for (const form of FACT_FORMS) {
    const canonical = renderForStoreCaller(record, () => form.sql('facts'));
    if (text !== normalizeConceptInputs(canonical)) continue;
    return { ...factPolicyFlags(canonical), ...readers, ...audienceFolders(), ...reference.flags, callerRecord: true };
  }
  return undefined;
}

/** The reader record a store policy carries for a widening caller (`identity` and `privateReadableSources` in privacy.rs). */
export interface StoreCallerReaders {
  identity: string[];
  privateReadableSources: string[];
}

/**
 * The widened-caller step of the member-access policy (page-visibility.ts), which the page and fact policies above do
 * without: they send the short form as `open` and the store's flag decides. `judge` compares
 * the caller's rendered text with reference renderings (renderForStoreCaller) and returns the store policy for the
 * one it equals, or undefined. It runs with the caller's reader record (its reader identities and private-readable
 * sources), in the caller's context.
 *
 * When nothing matches and the caller is on a brain whose config holds no member-access restriction (restricted:
 * false, the short member-access form the MCP stdio server's caller renders), anonymous or with a reader identity,
 * `judge` runs again under the restricted rendering. The restricted rendering only adds conditions that need a page
 * with readers, a folder rule or a pending folder prefix; each of those sets the store's sticky restriction flag
 * (access.restrictions_present), which restricted: false says is unset, so it hides the same pages and rows. The
 * identity reaches a policy only through a page's readers (readersAllowedSql, the member-page case of
 * privateProvenanceFilterUnderPolicy, memberFactAdmitSql), and no page names readers there, so the restricted
 * rendering with that identity hides what the short form, which reads no identity, hides. Undefined when neither run
 * matches: the member refuses.
 */
export function judgeWidenedCaller<T>(judge: (readers: StoreCallerReaders) => T | undefined): T | undefined {
  const access = currentCallerAccess();
  const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
  const served = judge(readers);
  if (served !== undefined) return served;
  if (access.restricted) return undefined;
  return withCallerAccess({ restricted: true }, () => judge(readers));
}

/**
 * The page policy the store judges a page by for a fresh caller record of just `readers` (privatePagesFilterForCaller
 * with hidePrivate on): the reference storePageTextPolicy serves a `callerReaders` family under, as `page_hidden` in
 * privacy.rs reads it.
 */
export function callerReadersPagePolicy(readers: StoreCallerReaders): StorePrivacyPolicy {
  const canonical = renderForStoreCaller({ ...readers, hidePrivate: true }, () => privatePagesFilterForCaller('p'));
  return { ...pagePolicyFlags(canonical), ...readers };
}

/** The caller's own folder rules and pending prefixes, as a caller record holds them and the store reads them. */
export function callerFolders(): { satisfiedRuleIds: string[]; folderCoverage: Array<{ source_id: string; prefix: string }> } {
  const access = currentCallerAccess();
  return {
    satisfiedRuleIds: [...access.satisfiedRuleIds],
    folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })),
  };
}

/**
 * callerReadersPagePolicy for a record that also holds the caller's folder rules and pending prefixes (callerFolders):
 * the reference storePageTextPolicy serves such a caller under, with the folders it sends the store.
 */
export function callerFoldersPagePolicy(readers: StoreCallerReaders, folders: ReturnType<typeof callerFolders>): StorePrivacyPolicy {
  const canonical = renderForStoreCaller({ ...readers, ...folders, hidePrivate: true }, () => privatePagesFilterForCaller('p'));
  return {
    ...pagePolicyFlags(canonical), ...readers, callerRecord: true,
    ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
    ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
  };
}

/**
 * The remote owner's records a member-page admission is compared with (memberFactAdmitSql inside a fact list's visibility or
 * `readOwnMemberFactIds`): the owner record, and for the owner's lineage read (GST-2490, the opt-in off, no audience) the same
 * record with `lineage`. `record` is what the caller's text is rendered from, `policy` the page policy the store judges the member
 * page by, as storePageTextPolicy serves an owner (`callerRecord`, and `ownerRead` for the lineage read). Empty for a caller that
 * is not the owner.
 */
export function ownerMemberRecordsRendered(readers: StoreCallerReaders): Array<{ record: Partial<CallerAccess>; policy: StorePrivacyPolicy }> {
  const access = currentCallerAccess();
  if (!access.owner) return [];
  const folders = callerFolders();
  const stored = {
    ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
    ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
  };
  const base: Partial<CallerAccess> = { ...readers, ...folders, hidePrivate: access.hidePrivate, restricted: access.restricted !== false, owner: true,
    ...(access.ownerReads ? { ownerReads: access.ownerReads } : {}) };
  const records: Array<{ record: Partial<CallerAccess>; ownerRead: boolean }> = [{ record: base, ownerRead: false }];
  if (access.lineage && !access.ownerReadsRestricted && access.audienceKindMembers.length === 0) records.push({ record: { ...base, lineage: true }, ownerRead: true });
  return records.map(({ record, ownerRead }) => {
    const canonical = renderForStoreCaller(record, () => privatePagesFilterForCaller('p'));
    return { record, policy: { ...pagePolicyFlags(canonical), ...readers, ...stored, callerRecord: true, ...(ownerRead ? { ownerRead: true } : {}) } };
  });
}

/**
 * `render` for a fresh caller record of just `record`, as a reference the caller's text is compared with. The record
 * keeps the caller's remote policy, whose schema version picks the owner-only and concept-input forms
 * (readSchemaVersion), so a request whose engine scope has not recorded the version renders its reference in the
 * same forms as its own text. The store reads the owner-only form off the matched text. An empty record with no
 * remote policy renders outside any caller record, as the no-caller baseline always has.
 */
export function renderForStoreCaller<T>(record: Partial<CallerAccess>, render: () => T): T {
  const fresh = storeCallerRecord(record);
  return withoutCallerAccess(() => Object.keys(fresh).length === 0 ? render() : withCallerAccess(fresh, render));
}
/**
 * Whether `access` is a plain non-owner caller record the store models (privacy.rs `caller_record`): no owner read, no
 * audience, no actor, no lineage or labelled-only grant, privacy not relaxed. Any other record refuses.
 */
function callerStoreRecord(access: ReturnType<typeof currentCallerAccess>): boolean {
  return !access.owner && !access.lineage && !access.labelledOnly && !access.ownerReadsRestricted && access.hidePrivate
    && access.audience === null && access.audienceIdentities.length === 0 && access.audienceKindMembers.length === 0 && access.actor === null;
}

function storeCallerRecord(record: Partial<CallerAccess>): Partial<CallerAccess> {
  const remotePolicy = currentCallerAccess().remotePolicy;
  return { ...(remotePolicy ? { remotePolicy } : {}), ...record };
}

/**
 * `callerRecord` for a policy whose text renderForStoreCaller(record) rendered: set when it renders inside a caller record. There
 * `coverageSql` reads the record's own folder coverage (empty when it holds none) and never the live pending prefixes, so the store
 * must judge folder state by the record that the request captured, not by a narrowing that became pending after it.
 */
export function recordRenderingFlag(record: Partial<CallerAccess>): { callerRecord?: true } {
  return Object.keys(storeCallerRecord(record)).length > 0 ? { callerRecord: true } : {};
}

/** The process-setting flags of a rendered page policy, and its owner-only form. */
export function pagePolicyFlags(sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('p')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('p')),
    ownerOnly: ownerOnlyFormIn(sql, 'pages', 'p'),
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
  'nearSymbol', 'walkDepth', 'orFallback', 'orFill', 'recallProbes', 'keywordTimeoutCache', 'rankQuery', 'keywordPhrase', 'embeddingColumn',
  'afterDate', 'afterDateInclusive', 'beforeDate', 'beforeDateInclusive', 'recencyBoost', 'salience', 'recency', 'since',
  'until', 'tokenBudget', 'useCache', 'intentWeighting', 'reranker', 'floorRatio', 'crossModal', 'graph_signals',
  'relationalRetrieval', 'relationalRetrievalDepth', 'relationalRerankPin', 'relationalPlanner', 'relationalOrientOneHop',
  'relationalChainSlots', 'takesHoldersAllowList', 'applyBacklinks', 'decayMap', 'fallback', 'graphSignalsEnabled',
  'onGraphMeta', 'onScoreDistribution', 'query', 'titleBoost', 'skipMetadataBoosts',
] as const;
/** `WhoknowsOpts` keys whoknows passes with its read policy (src/commands/whoknows.ts) beyond the hybrid bag; the page reads never read them. */
export const WHOKNOWS_KEYS = ['topic'] as const;
type BagKey = Exclude<keyof HybridSearchOpts | keyof PostFusionOpts, keyof PageReadScope>;
// Both directions: every listed key is a key of the bag, and every key of the bag that is not a page policy key is listed.
const HYBRID_BAG_KEYS_CHECKED: readonly BagKey[] = HYBRID_BAG_KEYS;
const HYBRID_BAG_KEYS_COMPLETE: [Exclude<BagKey, (typeof HYBRID_BAG_KEYS)[number]>] extends [never] ? true : never = true;
void HYBRID_BAG_KEYS_CHECKED;
void HYBRID_BAG_KEYS_COMPLETE;
/**
 * The store page policy of a reflex or brief page read (reflex-reads.ts, brief-reads.ts): none, the caller's page
 * policy, or the remote read floor, each through storePageTextPolicy. It lives here, not in a member module, because
 * the store-members index serves every export of a member module as a member.
 */
export function reflexPolicy(member: string, privacy: ReflexPrivacy): StorePrivacyPolicy | null {
  if (privacy === 'none') return null;
  if (privacy === 'caller') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, fragment: 'caller' });
  if (privacy === 'floor') return storePageTextPolicy(member, () => remoteReadFloorSql('p'), { callerReaders: true, fragment: 'floor' });
  refuseMember(member, `privacy ${String(privacy)}`);
}

/**
 * The store page policy a retirement hop applies: the caller's page policy and the remote read floor through
 * storePageTextPolicy; member access alone (privacy off) when the caller's `callerAccessAllowedSql` is the no-caller
 * text or the canonical one for its reader identities, as the page visibility guards serve it (page-visibility.ts).
 * Any other caller refuses before the read. The entity retirement hops and the admin slug filter
 * (admin-reads.ts listVisiblePageSlugs) share it.
 */
export function retirementHopPolicy(privacy: RetirementPrivacy, member = 'readRetirementHop'): StorePrivacyPolicy | undefined {
  if (privacy === 'none') return undefined;
  if (privacy === 'caller') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, fragment: 'caller' });
  // The floor never reads the caller's readers (remoteReadFloorSql is privatePagesFilterFragment for a caller that is not
  // labelled-only), so it is served as the policy of a record with no readers, as brief-reads.ts serves it.
  if (privacy === 'floor') return storePageTextPolicy(member, () => remoteReadFloorSql('p'), { noReaders: true, fragment: 'floor' });
  return selfChecked(member, { mode: 'access_part_plain' }, () => accessPartPlainRendered(member));
}

/** retirementHopPolicy's `access` branch: member access alone, as the TypeScript renderers decide it. */
function accessPartPlainRendered(member: string): StorePrivacyPolicy {
  const text = callerAccessAllowedSql('p');
  const off = { honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyFormIn(text, 'pages', 'p') };
  if (text === withoutCallerAccess(() => callerAccessAllowedSql('p'))) return off;
  const access = currentCallerAccess();
  const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
  const canonical = withoutCallerAccess(() => withCallerAccess({ ...readers, hidePrivate: true }, () => callerAccessAllowedSql('p')));
  if (text === canonical) return { ...off, ...readers };
  refuseMember(member, 'a caller whose member pages, grants or lineage widen the member-access policy');
}
