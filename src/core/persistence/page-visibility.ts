import { OperationError, opError, type OperationContext } from '../ops/contract.ts';
import { admitsTrust, isTrustTier, type TrustTier } from '../trust/tier.ts';
import { remotePrivacyRelaxed, requestRemotePolicy, type FolderCoverage } from '../search/private-visibility.ts';
import { callerAccessAllowedSql, callerIdentities, currentCallerAccess, labelledOnlyForSql, OWNER_MEMBER_KEY, privacyPartSql, privatePagesFilterForCaller, readHonorAliases, readPolicyFragment, readRemotePolicyNow, resolveExcludePrivatePages, withCallerAccess, withoutCallerAccess } from '../search/private-visibility.ts';
import { anyLabelledOnlyMember, labelledOnlyFor } from '../access/labelled-only.ts';
import { audienceMemberIds } from '../access/members.ts';
import { ownerSpeaksForItself } from '../access/member-facts.ts';
import { hostFix } from '../ops/op-fix.ts';
import { parseMarkdown } from '../markdown.ts';
import { folderAccessForAll, memberIdentityFor, resolveAudienceIdentities } from '../access/caller.ts';
import { appliedRules } from '../access/policy.ts';
import { folderRulesAllow, ruleCovers } from '../access/folder-rules.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { FILTER_POLICY_FLOOR, loadTrustReadConfig, resolveReadEligibility, strictestFloor } from '../eligibility/policy.ts';
import { singleMemberAudience, type AudiencePrincipal } from '../access/audience.ts';
import { parseStoredActor, storedActorIdentity } from '../access/actor.ts';
import { grantFromClient, grantFromRow, grantFromTokenRow, privatePagesSources, type PrincipalGrant } from '../grants/model.ts';
import { ACCESS_ID_RE, hasReaders, normalizePrincipal, normalizeReaders, readersAllow, NOBODY } from '../access/principals.ts';
import { catalogueError } from '../error-catalogue.ts';
import { authorizedSlug, type SqlEngine, type WriteAuthority } from './model.ts';
import type { BrainEngine } from '../engine.ts';
import { readConfigMap, type ConfigReader } from '../config-values.ts';
import { localFederatedSourceIds, noGrantFloorReads } from '../source-resolver.ts';
import { boundMemberId, memberFloorScope } from '../access/member-sources.ts';
import { hasScope } from '../scope.ts';
import { viewedEngine } from './switches.ts';
import { ownerOnlyPresentSql, ownerOnlySourceSql, ownerOnlySourcesPresent, sourceIsOwnerOnly } from '../access/owner-only.ts';
import { renderWriterReadPolicy, type WriterReadPolicy } from '../engine-sql/remote-links.ts';

/** An engine that also reads a stored writer's slug fence (storedOwnerSpeaksForItself and the checks that call it). */
/** An engine that resolves a writer's live member identity (access/caller.ts memberIdentityFor). */
export type MemberEngine = SqlEngine & Pick<BrainEngine, 'readLiveMember' | 'hasLabelledOnlyMember' | 'getConfig' | 'readLinkedMember'>;
export type FenceEngine = MemberEngine & Pick<BrainEngine, 'readWriterSlugFence'>;

/** An engine that also runs the opening probe of a page write's visibility check (authorizePageVisibility). */
export type VisibilityEngine = FenceEngine & Pick<BrainEngine, 'readWriteVisibilityProbe'>;

/** Publication uses fresh policy, independent of the read-side telemetry cache (read through the resolver). */
export async function excludesPrivateWrites(engine: SqlEngine, remote: boolean): Promise<boolean> {
  if (!remote) return false;
  return !(await readRemotePolicyNow(engine)).privacyRelaxed;
}

/**
 * excludesPrivateWrites for a write's admission: reuses the fresh policy this remote request read when it started
 * (remoteCallerAccess) instead of reading it again. A false result is rechecked fresh at publication.
 */
export async function excludesPrivateWritesAtAdmission(engine: SqlEngine, remote: boolean): Promise<boolean> {
  if (!remote) return false;
  return !(currentCallerAccess().remotePolicy ?? await readRemotePolicyNow(engine)).privacyRelaxed;
}

/**
 * Recheck after page guards at publication; also hide inaccessible receipt targets. GBRA-218: on a brain with
 * member-access restrictions the writer's identity is re-resolved from the stored principal on every check, so a
 * member disabled or unbound after submission (a queued job, a replay) loses the page before commit, and the
 * member-access part applies even when an operator relaxed privacy.
 */
export function authorizePageVisibility(engine: VisibilityEngine, authority: WriteAuthority, page: string): Promise<void> {
  // Capy 01M9G10Y20CPJ7P8C9703J1GZV, carbon r11: the gate runs outside every caller record, never under the ambient
  // one — a partial withCallerAccess keeps the caller's hidePrivate, owner, folder coverage and grant, so a stored
  // publication answers the same under no caller scope (consumer.ts, effect-recovery.ts) and under a foreign
  // caller's dispatch, and the readers test stays the gate's rule. The writer's own read grades keep its grant
  // (writerReadPolicyForReads gathers the credential's private-pages grant separately).
  return withoutCallerAccess(() => authorizePageVisibilityInner(engine, authority, page));
}

async function authorizePageVisibilityInner(engine: VisibilityEngine, authority: WriteAuthority, page: string): Promise<void> {
  if (!authority.remote) return;
  const slug = authorizedSlug(authority, page);
  // GBRA-108 design 1: a labelled-only writer reads only pages that name it, so the empty-identity shortcut (a page every
  // caller reads) does not apply to it.
  // The grant probe rides on the empty-identity read, so a write on a brain with no labelled-only member costs no extra
  // statement; an unreadable probe counts as yes, as anyLabelledOnlyMember does.
  const excludePrivate = authority.excludePrivate ?? true;
  const hiddenSql = `SELECT (page_readers IS NOT NULL OR folder_rule_ids IS NOT NULL) FROM pages
      WHERE source_id=$1 AND slug=$2 AND NOT (${readPolicyFragment('pages', [], true)}) LIMIT 1`;
  // The owner-only tests (access/owner-only.ts) ride on the same read, so a write on a brain with no owner-only source
  // costs no extra statement; an unreadable probe reads them live, and an unreadable live read counts as owner-only.
  let probe: { any_labelled?: boolean; identity_may_open: boolean | null; owner_only_source?: boolean; owner_only_any?: boolean } | undefined;
  if (excludePrivate) {
    try {
      probe = await engine.readWriteVisibilityProbe(authority.sourceId, slug);
    } catch { // silent-read-ok: the probe is one optimization read; a brain that cannot answer it keeps the gate's own fail-closed per-page reads
      probe = undefined;
    }
  }
  // An owner-only source takes remote writes only from the owner speaking for itself, so no other credential plants,
  // rewrites or probes a page there; the refusal reads like any page it may not see.
  if ((probe?.owner_only_source ?? await sourceIsOwnerOnly(engine, authority.sourceId)) && !await storedOwnerSpeaksForItself(engine, authority)) {
    throw pageNotVisibleError();
  }
  const ownerOnlyPresent = probe?.owner_only_any;
  const anyLabelled = excludePrivate ? probe?.any_labelled ?? true : await anyLabelledOnlyMember(engine);
  const labelled = anyLabelled && await writerLabelledOnly(engine, authority, await writerIdentities(engine, authority));
  // GST-2091: the owner's own page write (storedOwnerWrite) to a live page is held to member access without the privacy
  // part. It is judged only for a page the privacy part hides, so every other write costs no extra lookup; a soft-deleted
  // private page stays refused as before, so a write there never republishes it or opens its version history.
  let owner: boolean | undefined;
  const ownerOnLivePage = async () => await storedOwnerWrite(engine, authority)
    && (await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL LIMIT 1', [authority.sourceId, slug])).length > 0;
  if (!labelled && excludePrivate) {
    // Privacy is hidden whatever the policy says, and an empty identity is the strictest reading (an identity only
    // opens a page that names readers or sits under a folder rule), so a page visible with none needs no policy read
    // or member lookup.
    probe ??= (await engine.executeRaw<{ identity_may_open: boolean | null }>(`SELECT (${hiddenSql}) AS identity_may_open`, [authority.sourceId, slug]))[0];
    if (probe?.identity_may_open == null) return;
    if (!probe.identity_may_open && !(owner = await ownerOnLivePage())) throw pageNotVisibleError();
  }
  const policy = await readRemotePolicyNow(engine);
  const hidePrivate = excludePrivate || !policy.privacyRelaxed;
  if (!hidePrivate && !policy.restricted && !labelled) return;
  const hiddenUnder = async (hide: boolean) => (await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2
    AND NOT (${await writerReadPolicySql(engine, authority, 'pages', hide, policy.restricted, ownerOnlyPresent)}) LIMIT 1`, [authority.sourceId, slug])).length > 0;
  if (!await hiddenUnder(hidePrivate && owner !== true)) return;
  if (hidePrivate && owner === undefined && await ownerOnLivePage() && !await hiddenUnder(false)) return;
  throw pageNotVisibleError();
}

/**
 * The read policy a stored remote write's writer is held to, re-resolved live: the member-access part always (an
 * empty identity, the strictest reading, when the brain has no restrictions), then the privacy part when
 * `hidePrivate`. No operator hatch relaxes the member-access part. GBRA-108 design 1: a labelled-only writer is held to
 * pages that name it too, the same rule its reads follow.
 */
export async function writerReadPolicySql(engine: FenceEngine, authority: WriteAuthority, pageAlias: string, hidePrivate: boolean,
  restricted?: boolean, ownerOnlyPresent?: boolean): Promise<string> {
  return renderWriterReadPolicy(await writerReadPolicy(engine, authority, restricted, ownerOnlyPresent), pageAlias, hidePrivate);
}

/** What writerReadPolicySql renders, gathered: the writer's identities, folder access, owner record and labelled-only grant. */
export async function writerReadPolicy(engine: FenceEngine, authority: WriteAuthority, restricted?: boolean, ownerOnlyPresent?: boolean): Promise<WriterReadPolicy> {
  restricted ??= (await readRemotePolicyNow(engine)).restricted;
  const identities = restricted ? await writerIdentities(engine, authority) : [[]];
  const folder = restricted ? await folderAccessForAll(engine, identities) : { satisfiedRuleIds: [], folderCoverage: [] };
  const owner = (ownerOnlyPresent ?? await ownerOnlySourcesPresent(engine)) && await storedOwnerSpeaksForItself(engine, authority);
  const labelledOnly = restricted && await anyLabelledOnlyMember(engine) && await writerLabelledOnly(engine, authority, identities);
  // Carbon r10 (full-CI MUST 2): the publication gate's readers test must not widen with the credential's
  // private-pages grant — a granted reader stays a reader (member-read-access: a granted member could publish a
  // private page). The grant still widens the writer's own READ grades, which gather it separately
  // (writerReadPolicyForReads → credentialGrant).
  return { identities, satisfiedRuleIds: folder.satisfiedRuleIds, folderCoverage: folder.folderCoverage, owner, labelledOnly };
}

/**
 * MUST 5 (carbon r2): the read policy the writer's own get_page applies, as a page-alias predicate, recomputed
 * ALS-free for a stored authority. It is the ONE shared helper for every stored-writer read judgment (the citation
 * guard, the digest guard, the receipt-diff redaction): the flags remoteCallerAccess gives a read — the owner's
 * privacy relaxation (hidePrivate false for the owner), the owner's lineage and access.owner_reads_restricted
 * opt-in, an audience's member pages, the credential's private-pages grant — recomputed from the engine and the
 * authority, never from the ambient caller record, so a background publication judges by its writer's reads. No
 * resolveExcludePrivatePages call: it reads the ambient caller record, which a worker context does not hold.
 */
export async function writerReadPolicyForReads(engine: BrainEngine, authority: WriteAuthority): Promise<(pageAlias: string) => string> {
  const [relaxed, remotePolicy] = await Promise.all([remotePrivacyRelaxed(engine), requestRemotePolicy(engine)]);
  const identities = await writerIdentities(engine, authority);
  const owner = await storedWriterReadsAsOwner(engine, authority, identities);
  // MUST B (carbon r3): the record mirrors what the writer's own reads answer, entry for entry. An on_behalf_of
  // audience reads by the INTERSECTION of its entries (audienceIdentities, one conjunct each — never flat, which
  // would read as a union), its private-pages grant applies only to a single-member audience, its labelled-only
  // conjunct keeps the bound credential's own restriction (writerLabelledOnly reads the stored authority, so a
  // labelled-only credential writing for another member stays labelled-only), and an audience of several entries
  // never reads without the privacy part. A caller for itself keeps the direct record: one identity, its grant.
  const audience = Array.isArray(authority.actingFor) ? [...authority.actingFor] : null;
  const single = audience === null || singleMemberAudience(audience);
  const identity = identities.length === 1 ? identities[0]! : [];
  const lineage = single && identities.length === 1 && identity.some(p => p.startsWith('member:')) && (owner || remotePolicy.membersReadLineage === true);
  const ownerReadsRestricted = owner && lineage && remotePolicy.ownerReadsRestricted === true;
  const audienceKindMembers = owner && lineage ? await audienceMemberIds(engine) : [];
  const folder = remotePolicy.restricted ? await folderAccessForAll(engine, identities) : { satisfiedRuleIds: [] as string[], folderCoverage: [] as FolderCoverage[] };
  const labelledOnly = !owner && remotePolicy.restricted && await anyLabelledOnlyMember(engine) && await writerLabelledOnly(engine, authority, identities);
  const grant = single ? await credentialGrant(engine, authority.principal) : null;
  const privateReadableSources = grant ? privatePagesSources(grant) : [];
  // Carbon r11: built from the writer alone and rendered outside every caller record, so no field of the caller
  // that later calls the filter (applyRemoteReadPolicy, ownerReads) carries into the writer's read grades.
  const access = {
    identity, audience, audienceIdentities: identities.length > 1 ? identities : [], actor: null,
    satisfiedRuleIds: folder.satisfiedRuleIds, folderCoverage: folder.folderCoverage,
    privateReadableSources, hidePrivate: single ? !relaxed && !owner : true, owner, lineage, ownerReadsRestricted,
    audienceKindMembers, labelledOnly, restricted: remotePolicy.restricted, remotePolicy,
  };
  return (pageAlias: string) => withoutCallerAccess(() => withCallerAccess(access, () => privatePagesFilterForCaller(pageAlias)));
}

/** The stored credential's live grant row (GBRA-156: its private-pages sources widen a stored writer's read policy
 * exactly as its own token-verified reads; review m1 finding 4: its read sources bound which other source a citation
 * may be judged in). A credential row that cannot be read, or another principal kind, grants nothing. */
async function credentialGrant(engine: Pick<BrainEngine, 'executeRaw'>, principal: WriteAuthority['principal']): Promise<PrincipalGrant | null> {
  if (principal.kind === 'legacy_token') {
    const [row] = await engine.executeRaw('SELECT * FROM access_tokens WHERE id = $1::uuid AND revoked_at IS NULL', [principal.id]);
    return row ? grantFromTokenRow(row) : null;
  }
  if (principal.kind === 'oauth_client') {
    // Carbon r12 MUST 3.3: a deleted client grants nothing, as its token verification refuses it.
    const [row] = await engine.executeRaw('SELECT * FROM oauth_clients WHERE client_id = $1 AND deleted_at IS NULL', [principal.id]);
    return row ? grantFromClient(grantFromRow(row)) : null;
  }
  return null;
}

/** The sources a stored remote writer's reads reach now (credentialReadSources over its live grant and bound member):
 * a citation of a page in another source is judged there only when this set holds that source. */
async function writerReadSources(engine: BrainEngine, authority: WriteAuthority): Promise<string[]> {
  if (authority.principal.kind === 'local_stdio') return localWriterReadSources(engine, authority);
  const grant = await credentialGrant(engine, authority.principal);
  if (!grant) return [];
  const { credentialReadSources } = await import('../grants/shared-exposure.ts');
  const member = (await memberIdentityFor(engine, authority)).find(p => p.startsWith('member:'))?.slice('member:'.length) ?? null;
  return credentialReadSources(engine, grant, member);
}

/** Carbon r12 MUST 3.2: a stored stdio writer's reads reach the federated set of its source, as an unbound stdio
 * serve's unqualified reads span it (localFederatedSourceIds), within its live registration's grant ceiling. A
 * revoked or missing registration, or one without the read scope, reads no other source. The authority does not
 * record a `--source` flag binding, so a flag-bound serve's scalar reads are judged by this wider set. */
async function localWriterReadSources(engine: BrainEngine, authority: WriteAuthority): Promise<string[]> {
  const row = await engine.readLocalWriterRow(authority.principal.id);
  if (!row || row.revoked_at || !row.grant_ceiling.scopes.includes('read')) return [];
  const ceiling = row.grant_ceiling.sourceIds;
  const federated = await localFederatedSourceIds(engine, authority.sourceId, 'seed_default') ?? [authority.sourceId];
  const read = ceiling.includes('*') ? federated : federated.filter(id => ceiling.includes(id));
  // Carbon r13 MUST B: a writer bound to a member reads the floor minus other members' personal sources, as its
  // get_page does (dispatch's memberFloorScope, credentialReadSources).
  const scoped = await memberFloorScope(engine, { sourceId: authority.sourceId, localFederatedSourceIds: read }, async () => boundMemberId(await memberIdentityFor(engine, authority)));
  return scoped.localFederatedSourceIds ?? read;
}

/** Carbon r12 MUST 3.3: an archived (or unknown) source reads nothing, as get_page refuses its pages. */
export async function sourceUnreadable(engine: Pick<BrainEngine, 'readSourceRow'>, sourceId: string): Promise<boolean> {
  const row = await engine.readSourceRow(sourceId);
  return !row || row.archived === true;
}

/**
 * GBRA-108 design 1: a stored write is labelled-only when its credential's member, or a member it writes for, carries
 * the grant (labelledOnlyFor); never the owner. The members it writes for are taken from the stored authority (the
 * audience's member entries, the attested actor's member) as well as from their re-resolved identities, so a
 * re-resolution that reads as the guest identity never makes a labelled-only member's write unlabelled.
 */
async function writerLabelledOnly(engine: MemberEngine, authority: WriteAuthority, identities: readonly (readonly string[])[]): Promise<boolean> {
  const attested = authority.actingFor && !Array.isArray(authority.actingFor);
  const bound = attested ? [] : await memberIdentityFor(engine, authority);
  const actor = attested ? parseStoredActor(authority.actingFor) : null;
  const stored = actor ? [`member:${actor.member}`] : Array.isArray(authority.actingFor) ? authority.actingFor.filter(p => p.startsWith('member:')) : [];
  const [owner] = await engine.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [OWNER_MEMBER_KEY]);
  const ownerId = owner?.value?.trim();
  const members = [...identities, bound, ...stored.map(p => [p])].filter(id => !(ownerId && id.includes(`member:${ownerId}`)));
  return labelledOnlyFor(engine, members);
}

/**
 * GBRA-108 design 1: a labelled-only writer may create a page only when the page names it: its readable_by holds the
 * member or one of its groups (or an audience entry it writes for), or a folder or page rule over the slug lists them.
 * Otherwise it would write a page it could never read back. An update is held to the readers check
 * (authorizePageVisibility), so only a slug with no live page is checked here. Refused with the readers line to add and
 * the page rule the operator could add instead.
 */
export async function assertLabelledOnlyCreate(engine: MemberEngine, authority: WriteAuthority, slug: string,
  stored: { deleted_at?: unknown } | null | undefined, frontmatter: unknown): Promise<void> {
  if (!authority.remote || (stored && stored.deleted_at == null)) return;
  if (!await anyLabelledOnlyMember(engine)) return;
  const identities = await writerIdentities(engine, authority);
  if (!await writerLabelledOnly(engine, authority, identities)) return;
  const named = new Set(identities.flat());
  const folder = await folderAccessForAll(engine, identities);
  // GST-3989: under folder rules a page is read only by whom every covering rule lists, so naming the writer in readable_by cannot let it read the page back.
  const [row] = await engine.executeRaw<{ covered: boolean; held: boolean }>('SELECT cardinality(r) > 0 AS covered, r <@ $3::text[] AS held FROM (SELECT COALESCE(gbrain_access_folder_rules($1, $2), ARRAY[]::text[]) AS r) x',
    [authority.sourceId, slug, folder.satisfiedRuleIds]);
  if (row?.covered === true ? row.held === true : (normalizeReaders(frontmatter) ?? []).some(r => named.has(r))) return;
  if (row?.covered === true) {
    throw opError('access_labelled_only_unnamed', `This connection is labelled-only, and a folder rule over ${slug} leaves it out, so it could never read a page it creates there; nothing was written.`,
      'Write the page under a folder this connection reads, or ask the user to add it to that folder rule on the brain host.');
  }
  const reader = [...named].sort().find(p => p.startsWith('member:'))?.slice('member:'.length) ?? [...named].sort()[0] ?? 'alice-example';
  const [owner] = await engine.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [OWNER_MEMBER_KEY]).catch(() => []);
  const ownerId = owner?.value?.trim();
  const ruleReaders = ownerId && ACCESS_ID_RE.test(ownerId) && ownerId !== reader ? `${reader},${ownerId}` : reader;
  throw opError('access_labelled_only_unnamed', `This connection is labelled-only, so a page it creates must name it: add readable_by: [${reader}] (or one of its groups) to the frontmatter of ${slug}, or ask the user for a page or folder rule over it that lists them; nothing was written.`,
    `Add readable_by: [${reader}] (or one of its groups) to the frontmatter and submit again with a new request_id, or ask the user to add a page or folder rule that lists it on the brain host.`,
    { fix: hostFix({ remote: true, transport: 'http' }, ['gbrain', 'access', 'rule', 'add', '--slug', slug, '--readers', ruleReaders, '--source', authority.sourceId],
      'A page rule over this slug that lists the labelled-only member, so the page it creates names it. Adding readable_by to the page itself needs no operator.') });
}

/** The readers check (remoteReadersChecked) and the labelled-only create check (assertLabelledOnlyCreate) of one remote page write. */
export async function remoteLabelsChecked<T extends { parsedPage: { frontmatter: unknown } }>(engine: MemberEngine, authority: WriteAuthority, slug: string,
  stored: { frontmatter?: unknown; deleted_at?: unknown } | null | undefined, prepared: T): Promise<T> {
  const ready = await remoteReadersChecked(engine, authority, stored?.frontmatter, prepared);
  await assertLabelledOnlyCreate(engine, authority, slug, stored, ready.parsedPage.frontmatter);
  return ready;
}

/**
 * The identities a stored write is checked under, re-resolved live: the principal's member, or (GBRA-231) every entry
 * of the audience it was accepted for, bounded by the principal's live may_act_for. An audience no longer permitted,
 * naming a disabled member or an actor no longer covered (a coded refusal) resolves to the guest identity, which reads
 * no restricted page (fail closed; writerLabelledOnly still reads the stored members). A database failure is rethrown,
 * so the write is retried or fails instead of being checked as the guest.
 */
async function writerIdentities(engine: MemberEngine, authority: WriteAuthority): Promise<string[][]> {
  const refusedAsGuest = (error: unknown): string[] => { if (error instanceof OperationError) return []; throw error; };
  if (authority.actingFor && !Array.isArray(authority.actingFor)) {
    // GST-359 C1: an attested write reads as its member only while actorCoverage still covers the same member.
    const actor = parseStoredActor(authority.actingFor);
    return [actor ? await storedActorIdentity(engine, authority.principal, actor).catch(refusedAsGuest) : []];
  }
  if (!authority.actingFor?.length) return [await memberIdentityFor(engine, authority)];
  try {
    return await resolveAudienceIdentities(engine, { principal: authority.principal, transport: authority.principal.kind === 'local_stdio' ? 'stdio' : 'http' },
      authority.actingFor as AudiencePrincipal[]);
  } catch (error) {
    return [refusedAsGuest(error)];
  }
}

/**
 * The read policy a remote caller's get_page applies, as a predicate on `pageAlias`: the member-access part, then the
 * privacy part with its grant and hatch; the member-access part alone where get_page applies no policy (an operator
 * relaxed privacy and the brain holds no member-access restriction). Call inside the caller's access record.
 */
export async function remoteReadPolicySql(engine: BrainEngine, pageAlias: string): Promise<string> {
  return await resolveExcludePrivatePages(engine, true) ? privatePagesFilterForCaller(pageAlias) : callerAccessAllowedSql(pageAlias);
}

/**
 * Whether an existing page is hidden from the current remote caller (never for a trusted local caller). GBRA-431: the
 * full read policy, so a `visibility: private` page answers like a missing one as well as a page whose readers omit
 * the caller; `memberAccessOnly` keeps the member-access part alone for a caller that refuses privacy itself.
 */
export async function remoteTargetHidden(engine: BrainEngine, remote: boolean | undefined, sourceId: string, slug: string, memberAccessOnly = false): Promise<boolean> {
  if (remote === false) return false;
  const policy = memberAccessOnly ? callerAccessAllowedSql('pages') : await remoteReadPolicySql(engine, 'pages');
  const rows = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND NOT ${policy} LIMIT 1`, [sourceId, slug]);
  return rows.length > 0;
}

/**
 * Whether an existing page is hidden from the current remote caller by the full read policy its own get_page applies:
 * the member-access and privacy part (remoteReadPolicySql), the re-derivation hold (a marked page never surfaces),
 * and the caller's effective trust floor (its credential's floor, the admission floor and trust.read_policy's
 * filter floor, as resolveReadEligibility stricts them). A page the caller's get_page would refuse must read as
 * hidden wherever a digest or a citation is graded against it, or that grade is a guessing oracle. A slug no live
 * row names reads the same as a refused page for every caller except the member who speaks for itself (Capy, PR
 * 11321): the owner's grades keep treating a dangling citation as its reads do, and no other grade can probe
 * whether an inaccessible slug exists. Call inside the caller's access record.
 */
export async function remoteTargetHiddenForRead(engine: BrainEngine, remote: boolean | undefined, auth: { minTrust?: TrustTier } | undefined, sourceId: string, slug: string, ownerSpeaksForItself?: () => Promise<boolean>): Promise<boolean> {
  if (remote === false) return false;
  if (await sourceUnreadable(engine, sourceId)) return true;
  const policy = await remoteReadPolicySql(engine, 'pages');
  const [row] = await engine.executeRaw<{ trust_tier: string | null }>(
    `SELECT trust_tier FROM pages WHERE source_id=$1 AND slug=$2 AND (NOT (${policy}) OR NOT ${rederiveHiddenSql('pages', 'pages')}) LIMIT 1`, [sourceId, slug]);
  if (row) return true;
  const [live] = await engine.executeRaw<{ trust_tier: string | null }>(`SELECT trust_tier FROM pages WHERE source_id=$1 AND slug=$2`, [sourceId, slug]);
  // Capy (PR 11321): a slug no live page row answers now reads like an unreadable one — a graded digest or a
  // citation filter that answers differently for the two would let a remote writer's own tail probe whether an
  // inaccessible slug exists — except for the member who speaks for itself (below), whose grades keep treating a
  // dangling citation exactly as its reads do.
  if (!live) return !(ownerSpeaksForItself ? await ownerSpeaksForItself() : false);
  const floor = (await resolveReadEligibility({ engine, auth })).floor;
  if (floor === undefined) return false;
  return !admitsTrust(isTrustTier(live.trust_tier) ? live.trust_tier : 'unknown', floor);
}

/**
 * Capy (PR 11321, carbon r7 MUST 2): the caller a read-side grade — a get_page tail digest, a receipt's
 * hidden-citation diff — treats as the member who speaks for itself, the one caller whose dangling-citation grades
 * keep master's answer (its own reads never distinguish a missing page from an unreadable one on this caller's
 * behalf). That caller is the canonical ownerSpeaksForItself (access/member-facts.ts) answered over the
 * caller-access record the dispatch established, so every on-behalf-of form reaches it through the record — the
 * X-Gbrain-On-Behalf-Of header and the request-level _meta.on_behalf_of audience, an attested actor, an enforced
 * member: the record's owner, actor and audience — and a room the call declared reads as a call whose answer is
 * for the room. Nothing re-derives the owner from the auth binding (the shape readAudienceOf read exists on no
 * dispatched context), so no form of "this call is for someone else" keeps the exception that lets a missing slug
 * and an existing unreadable one answer differently, and nothing can probe page existence through a grade.
 */
export function ownerSpeaksForItselfForGrades(ctx: Pick<OperationContext, 'remote' | 'viaSubagent' | 'allowedSlugPrefixes' | 'auth'> & { roomDeclaration?: unknown }): boolean {
  return !ctx.roomDeclaration && ownerSpeaksForItself(ctx);
}

/**
 * GBRA-431: for the (source_id, slug) pairs among `pages`, keyed `${source_id}\u0000${slug}`, which name any page row
 * (`known`, soft-deleted rows included) and which name a live page the current remote caller can read (`readable`).
 * A slug with no live page row (never written, deleted, purged or renamed) is not readable, so a caller that must
 * fail closed keeps only `readable`. `accessible` is the live pages whose member-access part alone (readers and folder
 * rules, no privacy) admits the caller, for a reader that applies its own privacy rule (the action ledger). Call for
 * remote callers only.
 */
export async function remotePageAccess(engine: BrainEngine, pages: readonly { source_id: string; slug: string }[]): Promise<{ known: Set<string>; readable: Set<string>; accessible: Set<string> }> {
  if (pages.length === 0) return { known: new Set(), readable: new Set(), accessible: new Set() };
  const policy = await remoteReadPolicySql(engine, 'p');
  const rows = await engine.executeRaw<{ source_id: string; slug: string; readable: boolean; accessible: boolean }>(`SELECT p.source_id, p.slug,
      bool_or(p.deleted_at IS NULL AND ${policy}) AS readable, bool_or(p.deleted_at IS NULL AND ${callerAccessAllowedSql('p')}) AS accessible FROM pages p
    JOIN unnest($1::text[], $2::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug
    GROUP BY p.source_id, p.slug`, [pages.map(p => p.source_id), pages.map(p => p.slug)]);
  const key = (r: { source_id: string; slug: string }) => `${r.source_id}\u0000${r.slug}`;
  return { known: new Set(rows.map(key)), readable: new Set(rows.filter(r => r.readable).map(key)), accessible: new Set(rows.filter(r => r.accessible).map(key)) };
}

/**
 * GBRA-218: a remote write's `readable_by` is well formed (readable_by_invalid names the bad entry and the corrected
 * YAML form) and keeps the page readable by the writer's `identity`. Checked at submission with the request's
 * identity and again at preparation with the identity re-resolved from the stored principal.
 */
export function assertRemoteReadersValid(frontmatter: unknown, identity: readonly string[] | readonly (readonly string[])[], audience?: readonly string[] | null): void {
  const identities = identity.length && typeof identity[0] !== 'string' ? identity as readonly (readonly string[])[] : [identity as readonly string[]];
  if (!hasReaders(frontmatter)) return;
  const value = (frontmatter as Record<string, unknown>).readable_by;
  if (normalizeReaders(frontmatter)?.[0] === NOBODY) {
    const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
    const bad = entries.find(e => typeof e !== 'string' || normalizePrincipal(e) === null);
    const kept = entries.filter((e): e is string => typeof e === 'string' && normalizePrincipal(e) !== null).map(e => e.trim().toLowerCase());
    const example = `readable_by: [${(kept.length ? kept : ['alice-example', 'group:team-a']).join(', ')}]`;
    const what = bad !== undefined ? `the entry ${JSON.stringify(bad)} is not a member id or group:<id>`
      : entries.length === 0 ? 'it names no reader' : 'it is not a string or a list of strings (at most 256)';
    throw catalogueError('readable_by_invalid', `readable_by is invalid: ${what}.`,
      `Nothing was written. Member and group ids are lower-case letters, digits, '.', '_' and '-' (1-64 characters); write the field as ${example} and submit again with a new request_id.`);
  }
  if (!identities.every(id => readersAllow(frontmatter, id))) {
    if (audience?.length) {
      throw catalogueError('readable_by_invalid', 'readable_by would leave this page unreadable by the audience this connection acts for.',
        `Nothing was written. Every audience entry (${audience.join(', ')}) must stay a reader, and a guest can read no page that names readers; write the page without readable_by changes, or ask the user to change the readers on the brain host.`);
    }
    const one = identities[0] ?? [];
    throw catalogueError('readable_by_invalid', 'readable_by would leave this page unreadable by this connection.',
      `Nothing was written. Keep this connection's member${one.length ? ` (${one.join(', ')})` : ' (this connection is bound to none)'} or one of its groups in readable_by, or ask the user to change the readers on the brain host.`);
  }
}

/** A remote put_page's readable_by, checked with the request's identity before anything is admitted (preparation checks it again). */
export function assertSubmittedReaders(remote: boolean | undefined, slug: unknown, content: unknown): void {
  if (remote === false || typeof content !== 'string' || !content.includes('readable_by')) return;
  assertRemoteReadersValid(parseMarkdown(content, typeof slug === 'string' ? slug : 'page').frontmatter, callerIdentities(), currentCallerAccess().audience);
}

/**
 * The preparation-time check, returning the prepared import it was given: the stored principal's live identity, and a
 * remote write never drops readable_by from a page that names readers.
 */
export async function remoteReadersChecked<T extends { parsedPage: { frontmatter: unknown } }>(engine: MemberEngine, authority: WriteAuthority, before: unknown, prepared: T): Promise<T> {
  const after = prepared.parsedPage.frontmatter;
  if (!authority.remote || (!hasReaders(before) && !hasReaders(after))) return prepared;
  if (!hasReaders(after)) {
    throw catalogueError('readable_by_invalid', 'This write removes readable_by from a page that names readers.',
      'Nothing was written. A remote write keeps the readable_by line: read the page with get_page include_content:true and keep its frontmatter, or ask the user to widen the page on the brain host.');
  }
  const acting = authority.actingFor;
  assertRemoteReadersValid(after, await writerIdentities(engine, authority), Array.isArray(acting) ? acting : acting ? [`member:${acting.member}`] : undefined);
  return prepared;
}

/**
 * GST-2051: the member a remote write's token or OAuth client is bound to, as `member:<id>`, when the write goes to a
 * source every credential without a source grant reads, unbound ones included (noGrantFloorReads): `default`, the
 * no-grant floor of every token without `--sources` and the registration default of every OAuth client, and since
 * #8982 every federated source. Null for a local, unbound, attested or audience write, and for any other source (the
 * operator chose that source's audience through its grants). Read from the stored binding and source config at
 * preparation, so a binding removed after submission takes effect; a disabled member's page names a reader nobody
 * holds and is refused, and a binding or source table that cannot be read throws instead of publishing the page shared.
 */
export async function defaultSourceMemberWriter(engine: BrainEngine, authority: Pick<WriteAuthority, 'remote' | 'actingFor' | 'principal' | 'sourceId'>): Promise<string | null> {
  const { principal } = authority;
  if (!authority.remote || authority.actingFor || (principal.kind !== 'legacy_token' && principal.kind !== 'oauth_client')) return null;
  const [row] = await engine.executeRaw<{ member_id: string | null }>(principal.kind === 'legacy_token'
    ? 'SELECT member_id FROM access_tokens WHERE id::text = $1'
    : 'SELECT member_id FROM oauth_clients WHERE client_id = $1', [principal.id]);
  return row?.member_id && await noGrantFloorReads(engine, authority.sourceId) ? `member:${row.member_id}` : null;
}

/**
 * GST-2059: whether a default-source member writer is the brain owner (config access.owner_member, an enabled member),
 * whose new pages stay shared. A disabled or removed owner member is not the owner here, so its pages keep the stamp.
 */
export async function defaultSourceWriterIsOwner(engine: ConfigReader & Pick<BrainEngine, 'readLiveMember'>, writer: string | null): Promise<boolean> {
  if (!writer) return false;
  // The config table itself, never `getConfig`: a batch's config snapshot would keep a former owner exempt from the member-only reader labels.
  const owner = (await readConfigMap(engine, [OWNER_MEMBER_KEY])).get(OWNER_MEMBER_KEY)?.trim();
  if (!owner || !ACCESS_ID_RE.test(owner) || writer !== `member:${owner}`) return false;
  return (await engine.readLiveMember('member', owner)) !== null;
}

/**
 * GST-2346 D1: whether a stored remote write came from the brain owner's own credential speaking for itself, judged
 * live from the stored authority (the request-time twin is ownerSpeaksForItself): no attested actor, no audience, no
 * subagent and no slug fence, stored or live (an OAuth client's bound_slug_prefixes, a local writer's grant ceiling), and the
 * principal's member is the enabled owner now. A credential unbound or fenced, a member disabled or an owner changed after
 * submission is not the owner here.
 */
export async function storedOwnerSpeaksForItself(engine: FenceEngine, authority: WriteAuthority, member?: string): Promise<boolean> {
  if (!authority.remote || authority.actingFor || authority.restrictedNamespace || authority.slugPrefixes != null) return false;
  const { principal } = authority;
  if (await engine.readWriterSlugFence(principal) != null) return false;
  const bound = (await memberIdentityFor(engine, authority)).find(p => p.startsWith('member:')) ?? null;
  return (member === undefined || bound === member) && defaultSourceWriterIsOwner(engine, bound);
}

/**
 * Review m1 finding 2: whether a stored remote writer's own reads named it the owner, as remoteCallerAccess and
 * audienceCallerAccess decide (relaxed privacy): a credential bound to the live owner member, for itself or for an
 * audience of the owner alone. A slug fence narrows which pages it reads, never whether its privacy is relaxed, so
 * it does not count here; an attested actor never reads as the owner. writerReadPolicyForReads alone uses this; the
 * write-side exemptions keep storedOwnerSpeaksForItself. Carbon r12 MUST 4: `identities` is writerIdentities' live
 * answer; an audience whose may_act_for was revoked re-resolves to the guest identity there, so it reads as the owner
 * only while that answer is the bound owner itself.
 */
export async function storedWriterReadsAsOwner(engine: MemberEngine, authority: WriteAuthority, identities: readonly (readonly string[])[]): Promise<boolean> {
  if (!authority.remote || authority.restrictedNamespace) return false;
  const audience = authority.actingFor;
  if (audience !== undefined && !Array.isArray(audience)) return false;
  const bound = (await memberIdentityFor(engine, authority)).find(p => p.startsWith('member:')) ?? null;
  if (bound === null || identities.length !== 1 || !identities[0]!.includes(bound)) return false;
  if (!await defaultSourceWriterIsOwner(engine, bound)) return false;
  return audience === undefined || (singleMemberAudience(audience) && audience[0] === bound);
}

/**
 * GST-2891: whether a stored write's caller reads held fence rows, as worldOnlyFacts decided its reads: the local CLI,
 * or a credential bound to the live owner member, for itself or for an audience of the owner alone. Any other caller
 * read the page without them.
 */
export async function storedWriterReadsHeld(engine: MemberEngine, authority: WriteAuthority): Promise<boolean> {
  if (!authority.remote) return true;
  const audience = authority.actingFor;
  if (audience !== undefined && !(Array.isArray(audience) && audience.length === 1)) return false;
  const bound = (await memberIdentityFor(engine, authority)).find(p => p.startsWith('member:')) ?? null;
  return (audience === undefined || audience[0] === bound) && await defaultSourceWriterIsOwner(engine, bound);
}

/**
 * GST-2091: whether a stored page write is the brain owner's own (WriteAuthority.ownerWrite), judged live: it still holds
 * write scope and storedOwnerSpeaksForItself still names the same owner member. Such a write reaches a private page the
 * owner reads; readable_by and folder rules still apply to it, like to every other writer.
 */
export async function storedOwnerWrite(engine: FenceEngine, authority: WriteAuthority): Promise<boolean> {
  return !!authority.ownerWrite && hasScope(authority.scopes, 'write') && await storedOwnerSpeaksForItself(engine, authority, authority.ownerWrite);
}

/**
 * GST-2091: for a page write that is the owner's own (storedOwnerWrite), whether the live stored page is private by the
 * privacy rules remote reads apply (privacyPartSql: visibility, privacy aliases, pinned questions, derived types and
 * lineage, with visibility.honor_aliases read first as remote reads do); null when the write is not the owner's.
 * `wholePage` is a put_page, which replaces the whole frontmatter. ownerWriteKeepsLabels keeps such a page private.
 */
export async function ownerRewriteOf(engine: BrainEngine, authority: WriteAuthority, sourceId: string, slug: string, wholePage: boolean): Promise<OwnerRewrite | null> {
  if (!await storedOwnerWrite(engine, authority)) return null;
  await readHonorAliases(viewedEngine(engine));
  const [row] = await engine.executeRaw<{ hidden: boolean }>(`SELECT NOT (${privacyPartSql('p')}) AS hidden FROM pages p
    WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`, [sourceId, slug]);
  return { privacyPrivate: row?.hidden === true, wholePage };
}
export interface OwnerRewrite { privacyPrivate: boolean; wholePage: boolean }

/**
 * GST-3989 design 1 (approved 2026-11-29): whether a new page a default-source member writer creates at `slug` falls under
 * folder rules on its source that all list the writer (its member id or one of its groups), so those rules decide who
 * reads it and defaultSourceWriterReaders leaves it unstamped. Outside every rule, or under a rule that leaves the writer
 * out, it is false and the page stays the writer's alone.
 */
export async function defaultSourceWriterFolderShared(engine: BrainEngine, authority: WriteAuthority, sourceId: string, slug: string, writer: string | null): Promise<boolean> {
  if (!writer) return false;
  const rules = await appliedRules(engine, sourceId);
  const covering = rules.filter(r => ruleCovers(slug, r.prefix));
  if (!covering.length || covering.some(r => r.covers_derived === false)) return false;
  return folderRulesAllow(slug, rules, await memberIdentityFor(engine, authority));
}

/**
 * GST-2051: the readers a page written by a default-source member writer (defaultSourceMemberWriter) keeps when its content
 * names none: the stored page's readers when it has them, else the writer alone for a page this write creates, unless
 * the writer is the brain owner (GST-2059), whose new pages stay shared, or the page lands under folder rules that list
 * the writer (defaultSourceWriterFolderShared), which then decide its readers. An existing page with no readers stays as it
 * is. Only ever narrows: a page naming readers is left to the caller. `ownerRewrite` (GST-2091, ownerRewriteOf): first keep the
 * stored labels the owner's own whole-page rewrite leaves out (ownerWriteKeepsLabels).
 */
export function defaultSourceWriterReaders(writer: string | null, frontmatter: Record<string, unknown>, stored: { frontmatter?: unknown; deleted_at?: unknown } | null | undefined, owner = false,
  ownerRewrite: OwnerRewrite | null = null): void {
  if (ownerRewrite) ownerWriteKeepsLabels(frontmatter, stored, ownerRewrite);
  if (!writer || hasReaders(frontmatter)) return;
  const live = stored && stored.deleted_at == null ? stored : null;
  if (live && hasReaders(live.frontmatter)) frontmatter.readable_by = (live.frontmatter as Record<string, unknown>).readable_by;
  else if (!live && !owner) frontmatter.readable_by = [writer];
}

/**
 * GST-2091: a page write (put_page, edit_page, append_page) by the brain owner's own credential (storedOwnerWrite) to a
 * page private by the privacy rules (`privacyPrivate`: visibility, an alias, a pinned question, a derived type or a
 * private origin) is stored as `visibility: private` when its result states no visibility (an empty or null value
 * states none), so removing an alias, a derived type or a lineage key never publishes it; a stored pinned_question the
 * result leaves out is kept, since granted_sources credentials read every other private page of their sources. A
 * whole-page rewrite (put_page) also keeps the stored visibility and readable_by its content leaves out. A value the
 * result states replaces the stored one.
 */
function ownerWriteKeepsLabels(frontmatter: Record<string, unknown>, stored: { frontmatter?: unknown; deleted_at?: unknown } | null | undefined, rewrite: OwnerRewrite): void {
  const live = stored && stored.deleted_at == null && typeof stored.frontmatter === 'object' && stored.frontmatter !== null ? stored.frontmatter as Record<string, unknown> : null;
  if (!live) return;
  const visibility = frontmatter.visibility;
  if (visibility == null || (typeof visibility === 'string' && visibility.trim() === '')) {
    delete frontmatter.visibility;
    if (rewrite.privacyPrivate) frontmatter.visibility = 'private';
    else if (rewrite.wholePage && live.visibility != null) frontmatter.visibility = live.visibility;
  }
  if (frontmatter.pinned_question == null && live.pinned_question != null) frontmatter.pinned_question = live.pinned_question;
  if (rewrite.wholePage && !hasReaders(frontmatter) && hasReaders(live)) frontmatter.readable_by = live.readable_by;
}

/** The one refusal a remote writer gets for a target it may not see; other visibility refusals reuse it verbatim. */
export function pageNotVisibleError() {
  return opError('page_not_found', 'Page not found.', 'This page does not exist or is not visible to this connection, so nothing was written. Do not retry this slug as a create; ask the user whether the page exists and who can read it, or write to a different slug.');
}

/** The effective trust floor a stored remote writer's reads apply: the stricter of its admission floor, its credential's
 * current floor (re-read live) and the filter policy; undefined when none applies. */
export async function writerEffectiveReadFloor(engine: BrainEngine, authority: WriteAuthority): Promise<TrustTier | undefined> {
  const config = await loadTrustReadConfig(engine);
  const live = await liveCredentialFloor(engine, authority.principal);
  return strictestFloor(isTrustTier(authority.minTrust) ? authority.minTrust : undefined, live,
    config.mode === 'filter' ? FILTER_POLICY_FLOOR : undefined);
}

/** Whether a stored remote writer cannot read a page, by every rule its own reads answer under: the read policy a
 * get_page of its credential applies (member access, then the privacy part when the read side has not relaxed it —
 * writerReadPolicySql, re-resolved live for the stored authority), the re-derivation hold, and the effective trust
 * floor (the stricter of the admission floor, the credential's current floor and the filter policy). The write-side
 * visibility rules (owner-only sources, the owner's own-write carve-outs) answer writes, not reads, so they have no
 * vote here: a reader the read policy admits must grade as reading. A name no live page row answers as visible, as
 * the caller's own reads treat a dangling citation; a check that fails throws. */
export function writerCannotRead(engine: BrainEngine, authority: WriteAuthority): ((slug: string, sourceId?: string) => Promise<boolean>) & { capExempt: () => Promise<boolean> } {
  let floorOnce: Promise<TrustTier | undefined> | undefined;
  let policyOnce: Promise<(pageAlias: string) => string> | undefined;
  const effectiveFloor = () => floorOnce ??= writerEffectiveReadFloor(engine, authority);
  // MUST 5 (carbon r2): the writer's own READ policy, with every widening a get_page of its credential gets
  // (writerReadPolicyForReads) — the owner's privacy relaxation, lineage and owner_reads_restricted opt-in, the
  // credential's private-pages grant — recomputed ALS-free so a background publication judges by its writer's reads.
  const readPolicy = () => policyOnce ??= writerReadPolicyForReads(engine, authority);
  // Capy: a name no live page row answers and a page the caller cannot read answer the SAME way — a remote
  // writer can cite a guessed slug on its own page and watch whether the citation block vanishes from its edit
  // view, so a visible dangling citation would leak that an inaccessible slug exists, exactly what direct reads
  // hide. Only the member who speaks for itself (the stored owner, no on_behalf_of audience) keeps a dangling
  // citation as its own reads treat it — visible, editable, master's result.
  let ownerOnce: Promise<boolean> | undefined;
  const ownerSpeaks = () => ownerOnce ??= storedOwnerSpeaksForItself(engine, authority);
  const missing = (error: unknown): boolean => {
    if (error instanceof OperationError && error.code === 'page_not_found') return true;
    throw error;
  };
  // Review m1 finding 4: a citation of a page in another source is judged in that source, and only when the writer's
  // live read sources hold it; any other source reads as hidden, as the writer's own get_page there refuses.
  let sourcesOnce: Promise<string[]> | undefined;
  const readsSource = async (sourceId: string) => sourceId === authority.sourceId
    || ((await (sourcesOnce ??= writerReadSources(engine, authority))).includes(sourceId) && !await sourceUnreadable(engine, sourceId));
  // Carbon r16 MUST 2: the citation budget exempts the caller this predicate exempts, the stored owner speaking for itself.
  return Object.assign((slug: string, sourceId = authority.sourceId) => (async () => {
    if (!await readsSource(sourceId)) return true;
    const [row] = await engine.executeRaw<{ trust_tier: string | null; readable: boolean | null }>(
      `SELECT trust_tier, ${rederiveHiddenSql('pages', 'p')} AS readable FROM pages p WHERE p.source_id=$1 AND p.slug=$2`,
      [sourceId, slug]);
    if (!row) return !(await ownerSpeaks()); // missing and unreadable answer alike, except for the stored owner
    const [hidden] = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND NOT (${(await readPolicy())('pages')}) LIMIT 1`,
      [sourceId, slug]);
    if (hidden) return true;
    if (row.readable === false) return true;
    const floor = await effectiveFloor();
    return floor !== undefined && !admitsTrust(isTrustTier(row.trust_tier) ? row.trust_tier : 'unknown', floor);
  })().catch(missing), { capExempt: ownerSpeaks });
}

/** The current per-credential read floor of a legacy token or OAuth client (none for any other principal). */
async function liveCredentialFloor(engine: BrainEngine, principal: WriteAuthority['principal']): Promise<TrustTier | undefined> {
  const sql = principal.kind === 'legacy_token'
    ? 'SELECT min_trust FROM access_tokens WHERE id=$1::uuid'
    : principal.kind === 'oauth_client' ? 'SELECT min_trust FROM oauth_clients WHERE client_id=$1' : null;
  if (!sql) return undefined;
  const [row] = await engine.executeRaw<{ min_trust: string | null }>(sql, [principal.id]);
  return isTrustTier(row?.min_trust) ? row.min_trust : undefined;
}
