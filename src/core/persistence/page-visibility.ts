import { OperationError, opError, type AuthInfo } from '../ops/contract.ts';
import { withLiveConfigRead } from '../config-snapshot.ts';
import { callerAccessAllowedSql, callerIdentities, currentCallerAccess, OWNER_MEMBER_KEY, privatePagesFilterForCaller, readHonorAliases, readRemotePolicyNow, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { anyLabelledOnlyMember, labelledOnlyFor } from '../access/labelled-only.ts';
import { hostFix } from '../ops/op-fix.ts';
import { parseMarkdown, parseMarkdownHead } from '../markdown.ts';
import { isTeamRuleSlug } from '../rules/record.ts';
import { folderAccessForAll, memberIdentityFor, resolveAudienceIdentities } from '../access/caller.ts';
import { appliedRules } from '../access/policy.ts';
import { folderRulesAllow, ruleCovers } from '../access/folder-rules.ts';
import type { AudiencePrincipal } from '../access/audience.ts';
import { parseStoredActor, storedActorIdentity } from '../access/actor.ts';
import { ACCESS_ID_RE, hasReaders, normalizePrincipal, normalizeReaders, readersAllow, NOBODY } from '../access/principals.ts';
import { catalogueError } from '../error-catalogue.ts';
import { authorizedSlug, type SqlEngine, type WriteAuthority } from './model.ts';
import type { BrainEngine } from '../engine.ts';
import type { PagePolicyPart } from '../engine-sql/page-visibility.ts';
import type { SubjectHidden } from '../household/placement.ts';
import { renderWriterReadPolicy, type WriterReadPolicy } from '../engine-sql/remote-links.ts';
import { requireOauthClientColumns } from '../engine-sql/oauth-clients.ts';
import { noGrantFloorReads } from '../source-resolver.ts';
import { hasScope } from '../scope.ts';
import { viewedEngine } from './switches.ts';
import { ownerOnlySourcesPresent, sourceIsOwnerOnly } from '../access/owner-only.ts';

/** An engine that also reads a stored writer's slug fence (storedOwnerSpeaksForItself and the checks that call it). */
/** An engine that resolves a writer's live member identity (access/caller.ts memberIdentityFor). */
export type MemberEngine = SqlEngine & Pick<BrainEngine, 'readLiveMember' | 'getConfigValues' | 'hasLabelledOnlyMember' | 'hasLabelledOnlyMemberAmong' | 'getConfig' | 'readLinkedMember' | 'readAccessTokenAttest' | 'readOauthClientAttest'>;
export type FenceEngine = MemberEngine & Pick<BrainEngine, 'readWriterSlugFence'>;

/** An engine that also runs the opening probe of a page write's visibility check (authorizePageVisibility). */
export type VisibilityEngine = FenceEngine & Pick<BrainEngine, 'readWriteVisibilityProbe' | 'readPagePrivacyHidden' | 'readLinkTargetPages' | 'readPageHiddenFromWriter'>;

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
 * member-access part applies even when an operator relaxed privacy. `opts.lock` (a publication transaction's check,
 * F3) reads the owner key FOR SHARE through storedOwnerSpeaksForItself, so the owner-only refusal waits for an owner
 * change that is still running and answers with its result; the preparation reads stay unlocked.
 */
export async function authorizePageVisibility(engine: VisibilityEngine, authority: WriteAuthority, page: string, opts: { lock?: boolean } = {}): Promise<void> {
  if (!authority.remote) return;
  const slug = authorizedSlug(authority, page);
  // GBRA-108 design 1: a labelled-only writer reads only pages that name it, so the empty-identity shortcut (a page every
  // caller reads) does not apply to it.
  // The grant probe rides on the empty-identity read, so a write on a brain with no labelled-only member costs no extra
  // statement; an unreadable probe counts as yes, as anyLabelledOnlyMember does.
  const excludePrivate = authority.excludePrivate ?? true;
  // The owner-only tests (access/owner-only.ts) ride on the same read, so a write on a brain with no owner-only source
  // costs no extra statement; an unreadable probe reads them live, and an unreadable live read counts as owner-only.
  let probe: { any_labelled?: boolean; identity_may_open: boolean | null; owner_only_source?: boolean; owner_only_any?: boolean } | undefined;
  if (excludePrivate) {
    try {
      probe = await engine.readWriteVisibilityProbe(authority.sourceId, slug);
    } catch {
      probe = undefined;
    }
  }
  // An owner-only source takes remote writes only from the owner speaking for itself, so no other credential plants,
  // rewrites or probes a page there; the refusal reads like any page it may not see. Under `lock` (F3) the owner key
  // is read FOR SHARE, so an owner change still running commits first and the check refuses with its result.
  if ((probe?.owner_only_source ?? await sourceIsOwnerOnly(engine, authority.sourceId)) && !await storedOwnerSpeaksForItself(engine, authority, undefined, { lock: opts.lock })) {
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
    && await engine.readPagePrivacyHidden(authority.sourceId, slug) !== null; // a live row
  if (!labelled && excludePrivate) {
    // Privacy is hidden whatever the policy says, and an empty identity is the strictest reading (an identity only
    // opens a page that names readers or sits under a folder rule), so a page visible with none needs no policy read
    // or member lookup. An unreadable probe skips the shortcut: the typed policy read below decides the page alone, with
    // the same answers (a page any caller reads passes, one no identity opens is the owner's live page or refused).
    if (probe) {
      if (probe.identity_may_open == null) return;
      if (!probe.identity_may_open && !(owner = await ownerOnLivePage())) throw pageNotVisibleError();
    }
  }
  const policy = await readRemotePolicyNow(engine);
  const hidePrivate = excludePrivate || !policy.privacyRelaxed;
  if (!hidePrivate && !policy.restricted && !labelled) return;
  // A live page is hidden when the writer's member-access policy fails it, or, when `hide`, its privacy part does. A
  // soft-deleted row (no live one) is judged by the same policy (readPageHiddenFromWriter), so a write never republishes it.
  const hiddenUnder = async (hide: boolean) => {
    const [row] = await engine.readLinkTargetPages(authority.sourceId, [slug], await writerReadPolicy(engine, authority, policy.restricted, ownerOnlyPresent));
    if (row) return !(row.readable && (!hide || row.visible));
    return engine.readPageHiddenFromWriter(authority.sourceId, slug, await writerReadPolicy(engine, authority, policy.restricted, ownerOnlyPresent), hide);
  };
  if (!await hiddenUnder(hidePrivate && owner !== true)) return;
  if (hidePrivate && owner === undefined && await ownerOnLivePage() && !await hiddenUnder(false)) return;
  throw pageNotVisibleError();
}

/**
 * Whether a stored remote write's writer cannot read (source, slug): a live row its read policy fails, or a soft-deleted
 * row that policy fails (readPageHiddenFromWriter). The owner is held to member access only, as its own page writes are,
 * and so is the owner speaking for an audience of itself alone while its live may_act_for still covers that audience.
 * Both read owner-only lineage, as their request-time reads did (the caller access owner flag), whether or not an
 * owner-only source is still registered, and never when `ceiling`, the request's owner read, is false. No row reads as
 * not hidden.
 */
export async function storedWriterCannotRead(engine: VisibilityEngine, authority: WriteAuthority, sourceId: string, slug: string, ceiling: boolean): Promise<boolean> {
  if (!authority.remote) return false;
  const policy = await readRemotePolicyNow(engine);
  const held = await writerReadPolicy(engine, authority, policy.restricted);
  // One resolution of the audience decides both the override and the identities the policy reads.
  const identities = policy.restricted ? held.identities : await writerIdentities(engine, authority);
  // The request's owner read is the ceiling: a write whose request did not read as the owner never does here.
  const selfAudience = ceiling && Array.isArray(authority.actingFor) && await storedWriterReadsHeld(engine, authority)
    && identities.every(identity => identity.length > 0);
  const ownerWrite = ceiling && !selfAudience && await storedOwnerWrite(engine, authority);
  const hide = ((authority.excludePrivate ?? true) || !policy.privacyRelaxed) && !(selfAudience || ownerWrite);
  const ownerReads = ceiling && (selfAudience || ownerWrite || await storedOwnerSpeaksForItself(engine, authority));
  const writer = held.owner !== ownerReads ? { ...held, owner: ownerReads } : held;
  const [row] = await engine.readLinkTargetPages(sourceId, [slug], writer);
  if (row) return !(row.readable && (!hide || row.visible));
  return engine.readPageHiddenFromWriter(sourceId, slug, writer, hide);
}

/**
 * The readings a stored household write judges its subjects by (storedWriterCannotRead): one for a local write, which
 * no remote read policy judges; its request's recorded owner read; as the owner for a write admitted before that was recorded that is an owner page write (ownerWrite, recorded at
 * admission: the request read the owner policy and spoke for the owner itself); and otherwise both, as the owner first.
 * Placement holds a write with two readings for resubmission (write_resubmit_required) only when they place it differently.
 */
export function storedWriterSubjectReadings(engine: VisibilityEngine, authority: WriteAuthority, sourceId: string): SubjectHidden {
  const reading = (ceiling: boolean) => (slug: string) => storedWriterCannotRead(engine, authority, sourceId, slug, ceiling);
  // A local write is never judged by a remote reader (storedWriterCannotRead answers false either way), so one reading.
  if (!authority.remote) return reading(true);
  if (authority.ownerReads !== undefined) return reading(authority.ownerReads);
  if (authority.ownerWrite) return reading(true);
  return [reading(true), reading(false)];
}

/** The read policy a stored remote write's writer is held to, re-resolved live, as gathered inputs (renderWriterReadPolicy renders them): the writer's identities, folder access, owner record and labelled-only grant.
 * The member-access part always applies (an empty identity, the strictest reading, when the brain has no restrictions); no operator hatch relaxes it. */
export async function writerReadPolicy(engine: FenceEngine, authority: WriteAuthority, restricted?: boolean, ownerOnlyPresent?: boolean): Promise<WriterReadPolicy> {
  restricted ??= (await readRemotePolicyNow(engine)).restricted;
  const identities = restricted ? await writerIdentities(engine, authority) : [[]];
  const folder = restricted ? await folderAccessForAll(engine, identities) : { satisfiedRuleIds: [], folderCoverage: [] };
  const owner = (ownerOnlyPresent ?? await ownerOnlySourcesPresent(engine)) && await storedOwnerSpeaksForItself(engine, authority);
  const labelledOnly = restricted && await anyLabelledOnlyMember(engine) && await writerLabelledOnly(engine, authority, identities);
  return { identities, satisfiedRuleIds: folder.satisfiedRuleIds, folderCoverage: folder.folderCoverage, owner, labelledOnly };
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
  // The owner read live (a typed read every engine serves, never the request's config snapshot), as labelledOnlyFor does.
  const ownerId = (await withLiveConfigRead(() => engine.getConfig(OWNER_MEMBER_KEY)))?.trim();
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
export async function assertLabelledOnlyCreate(engine: MemberEngine & Pick<BrainEngine, 'readSlugFolderRules'>, authority: WriteAuthority, slug: string,
  stored: { deleted_at?: unknown } | null | undefined, frontmatter: unknown): Promise<void> {
  if (!authority.remote || (stored && stored.deleted_at == null)) return;
  if (!await anyLabelledOnlyMember(engine)) return;
  const identities = await writerIdentities(engine, authority);
  if (!await writerLabelledOnly(engine, authority, identities)) return;
  const named = new Set(identities.flat());
  const folder = await folderAccessForAll(engine, identities);
  // GST-3989: under folder rules a page is read only by whom every covering rule lists, so naming the writer in readable_by cannot let it read the page back.
  // The rules covering the slug are read typed (readSlugFolderRules, null when none): covered when any, held when the writer satisfies every one.
  const covering = await engine.readSlugFolderRules(authority.sourceId, slug) ?? [];
  const covered = covering.length > 0;
  if (covered ? covering.every(id => folder.satisfiedRuleIds.includes(id)) : (normalizeReaders(frontmatter) ?? []).some(r => named.has(r))) return;
  if (covered) {
    throw opError('access_labelled_only_unnamed', `This connection is labelled-only, and a folder rule over ${slug} leaves it out, so it could never read a page it creates there; nothing was written.`,
      'Write the page under a folder this connection reads, or ask the user to add it to that folder rule on the brain host.');
  }
  const reader = [...named].sort().find(p => p.startsWith('member:'))?.slice('member:'.length) ?? [...named].sort()[0] ?? 'alice-example';
  const ownerId = (await withLiveConfigRead(() => engine.getConfig(OWNER_MEMBER_KEY)).catch(() => null))?.trim();
  const ruleReaders = ownerId && ACCESS_ID_RE.test(ownerId) && ownerId !== reader ? `${reader},${ownerId}` : reader;
  throw opError('access_labelled_only_unnamed', `This connection is labelled-only, so a page it creates must name it: add readable_by: [${reader}] (or one of its groups) to the frontmatter of ${slug}, or ask the user for a page or folder rule over it that lists them; nothing was written.`,
    `Add readable_by: [${reader}] (or one of its groups) to the frontmatter and submit again with a new request_id, or ask the user to add a page or folder rule that lists it on the brain host.`,
    { fix: hostFix({ remote: true, transport: 'http' }, ['gbrain', 'access', 'rule', 'add', '--slug', slug, '--readers', ruleReaders, '--source', authority.sourceId],
      'A page rule over this slug that lists the labelled-only member, so the page it creates names it. Adding readable_by to the page itself needs no operator.') });
}

/** The readers check (remoteReadersChecked) and the labelled-only create check (assertLabelledOnlyCreate) of one remote page write. */
export async function remoteLabelsChecked<T extends { parsedPage: { frontmatter: unknown } }>(engine: MemberEngine & Pick<BrainEngine, 'readSlugFolderRules'>, authority: WriteAuthority, slug: string,
  stored: { frontmatter?: unknown; deleted_at?: unknown } | null | undefined, prepared: T): Promise<T> {
  const ready = await remoteReadersChecked(engine, authority, stored?.frontmatter, prepared);
  await assertLabelledOnlyCreate(engine, authority, slug, stored, ready.parsedPage.frontmatter);
  return ready;
}

/**
 * Inside the write transaction: the folder rules a remote page write's readers rested on at preparation still hold. A
 * new page a default-source member writer leaves unstamped because folder rules list it (`folderWriter`, from
 * defaultSourceWriterFolderShared) still falls under rules that list it, and a labelled-only writer's new page is still
 * named by its readers or by covering rules that list it (assertLabelledOnlyCreate, with its own refusal). The caller
 * holds the source lock a folder-rule change takes (access/policy.ts lockSource), so a rule removed while the call ran
 * refuses here and never leaves the page with no reader limit. `what` names the write in the refusal.
 *
 * `writerStamp`: preparation gave the write the default-source writer's reader rule (defaultSourceWriterReaders). An
 * unstamped new page is then left so only while that rule still leaves it unstamped, read again live: no member writer
 * (defaultSourceMemberWriter: an unbound credential, or a source that is neither default nor federated), the writer the
 * folder rules list, or the owner. The caller holds the source row lock `sources federate`, a binding's source and an
 * owner change (access/owner.ts setOwner, clearOwner) take, so a source federated, or an owner changed, while the call
 * ran refuses here instead of publishing the page shared. The owner is read FOR SHARE, so an owner change still running
 * on a source registered after it locked the source rows also refuses here once it commits (p2#12). A change to source default's federation, which this check
 * also reads for another source (noGrantFloorReads), takes every source row (commands/sources.ts runFederate), so it
 * waits for this page.
 */
export async function folderReadersStillHold(tx: BrainEngine, authority: WriteAuthority, slug: string,
  stored: { deleted_at?: unknown } | null | undefined, frontmatter: unknown, folderWriter: string | null, what: string, writerStamp: boolean): Promise<void> {
  // Admission records the owner's own authority before any member-liveness read. Losing that authority refuses
  // publication even when preparation already applied the new owner's member-only reader labels.
  if (authority.ownerWrite && !await defaultSourceWriterIsOwner(tx, authority.ownerWrite, { lock: true })) {
    throw opError('revision_conflict', `The owner changed while ${what} ran, so it wrote nothing at ${slug}.`,
      `Run ${what} again under the current owner policy.`);
  }
  const unstampedCreate = !(stored && stored.deleted_at == null) && !hasReaders(frontmatter);
  if (folderWriter && unstampedCreate && !await defaultSourceWriterFolderShared(tx, authority, authority.sourceId, slug, folderWriter)) {
    throw opError('revision_conflict', `The folder rules that decide who reads ${slug} changed while ${what} ran, so it wrote nothing there.`,
      `Run ${what} again: the page then takes the readers the folder rules give it now.`);
  }
  if (writerStamp && unstampedCreate) {
    const writer = await withLiveConfigRead(() => defaultSourceMemberWriter(tx, authority));
    if (writer && writer !== folderWriter && !await defaultSourceWriterIsOwner(tx, writer, { lock: true })) {
      throw opError('revision_conflict', `The sharing of source ${authority.sourceId} changed while ${what} ran (it was federated, or its owner changed), so it wrote nothing at ${slug}.`,
        `Run ${what} again: the page then takes the readers the source's sharing gives it now.`);
    }
  }
  await assertLabelledOnlyCreate(tx, authority, slug, stored, frontmatter);
}

/**
 * Inside the write transaction, under the source lock: an owner-only source takes a remote write only from the owner
 * speaking for itself (authorizePageVisibility's rule), read again so a source made owner-only while the write ran
 * refuses it, with the refusal a page the caller may not see gets.
 */
export async function ownerOnlyWriteStillAllowed(tx: BrainEngine, authority: WriteAuthority): Promise<void> {
  // F3: the owner key is read FOR SHARE, so an owner change (which writes it after locking the source rows) still
  // running commits first and this check refuses with its result, instead of a former owner's write passing against
  // the owner it names while it ran — on a source the change's lock scan never saw too.
  if (authority.remote && await sourceIsOwnerOnly(tx, authority.sourceId) && !await storedOwnerSpeaksForItself(tx, authority, undefined, { lock: true })) throw pageNotVisibleError();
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

/** Which part of the page policy remoteReadPolicySql applies, for the typed visibility reads (engine-sql/page-visibility.ts). */
export async function remoteReadPolicyPart(engine: BrainEngine): Promise<PagePolicyPart> {
  return await resolveExcludePrivatePages(engine, true) ? 'read' : 'access';
}

/**
 * Whether an existing page is hidden from the current remote caller or a local --as preview (whose caller access applies
 * the remote read policy; never for a trusted local caller). GBRA-431: the
 * full read policy, so a `visibility: private` page answers like a missing one as well as a page whose readers omit
 * the caller; `memberAccessOnly` keeps the member-access part alone for a caller that refuses privacy itself.
 */
export async function remoteTargetHidden(engine: BrainEngine, remote: boolean | undefined, sourceId: string, slug: string, memberAccessOnly = false): Promise<boolean> {
  if (remote === false && !currentCallerAccess().applyRemoteReadPolicy) return false; // a --as preview reads as its member
  const policy = memberAccessOnly ? 'access' : await remoteReadPolicyPart(engine);
  return engine.readPageHiddenFromCaller(sourceId, slug, { policy });
}

/** COST: whether any page row of `sourceId` may be hidden from the current remote caller (remoteTargetHidden's policy, every slug at once);
 * a source over ANY_HIDDEN_MAX_PAGES rows answers true unread (COST-2 bound). */
export async function remoteSourceHidesAny(engine: BrainEngine, sourceId: string): Promise<boolean> {
  return engine.readAnyPageHiddenFromCaller(sourceId, { policy: await remoteReadPolicyPart(engine) });
}

const sourceHidesOnce = new WeakMap<object, Map<string, Promise<boolean>>>();
/** remoteSourceHidesAny once per request (`key`: the op context or the call); an error answers true, so the caller runs
 * its full hidden-citation check (fail closed). False means no citation in `sourceId` can be hidden from this caller. */
export function remoteSourceHidesAnyOnce(key: object, engine: BrainEngine, sourceId: string): Promise<boolean> {
  const memo = sourceHidesOnce.get(key) ?? new Map<string, Promise<boolean>>();
  sourceHidesOnce.set(key, memo);
  let hit = memo.get(sourceId);
  if (!hit) memo.set(sourceId, hit = remoteSourceHidesAny(engine, sourceId).catch(() => true));
  return hit;
}

/**
 * D2: whether a remote caller must treat page `slug` of `sourceId` as missing: the caller may not read it, or no live row
 * holds it (never written, soft-deleted or purged). False for a local caller.
 */
export async function remoteTargetUnreadable(engine: BrainEngine, remote: boolean | undefined, sourceId: string, slug: string): Promise<boolean> {
  if (remote === false && !currentCallerAccess().applyRemoteReadPolicy) return false;
  return await remoteTargetHidden(engine, remote, sourceId, slug) || !await engine.readPageSnapshot(slug, { sourceId });
}

/**
 * GBRA-431: for the (source_id, slug) pairs among `pages`, keyed `${source_id}\u0000${slug}`, which name any page row
 * (`known`, soft-deleted rows included) and which name a live page the current remote caller can read (`readable`).
 * A slug with no live page row (never written, deleted, purged or renamed) is not readable, so a caller that must
 * fail closed keeps only `readable`. Call for remote callers only.
 */
export async function remotePageAccess(engine: BrainEngine, pages: readonly { source_id: string; slug: string }[]): Promise<{ known: Set<string>; readable: Set<string> }> {
  const { known, readable } = await remotePageAccessRows(engine, pages);
  return { known, readable };
}

/**
 * {@link remotePageAccess} plus `accessible`: the live pages whose member-access part alone (readers and folder rules,
 * no privacy) admits the caller, for a reader that applies its own privacy rule (the action ledger). It is a second
 * typed read of the `access` part when the read policy is the full one, so only a reader that uses it asks for it: the
 * Rust store can refuse that part for a caller whose member pages, grants or lineage widen it.
 */
export async function remotePageAccessWithMemberAccess(engine: BrainEngine, pages: readonly { source_id: string; slug: string }[]): Promise<{ known: Set<string>; readable: Set<string>; accessible: Set<string> }> {
  const { known, readable, part, rows } = await remotePageAccessRows(engine, pages);
  if (pages.length === 0) return { known, readable, accessible: new Set() };
  // When the read policy is the member-access part already, its `readable` is `accessible`.
  const accessRows = part === 'access' ? rows : await engine.readCallerPageAccess(pages, { policy: 'access' });
  return { known, readable, accessible: new Set(accessRows.filter(r => r.readable).map(pageAccessKey)) };
}

const pageAccessKey = (r: { source_id: string; slug: string }) => `${r.source_id}\u0000${r.slug}`;

async function remotePageAccessRows(engine: BrainEngine, pages: readonly { source_id: string; slug: string }[]) {
  if (pages.length === 0) return { known: new Set<string>(), readable: new Set<string>(), part: 'read' as PagePolicyPart, rows: [] };
  const part = await remoteReadPolicyPart(engine);
  const rows = await engine.readCallerPageAccess(pages, { policy: part });
  return { known: new Set(rows.map(pageAccessKey)), readable: new Set(rows.filter(r => r.readable).map(pageAccessKey)), part, rows };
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
 * assertSubmittedReaders with the credential's live member: a request-scoped identity read from a credential verified
 * while its member was enabled stays that member's after the member is disabled, so the check answers (and names) a
 * member who no longer exists. The identity is read again from the member store, the way preparation reads it, and only
 * ever narrows the request's (a disabled member is bound to none, exactly as an unbound writer is). Attested and audience
 * calls keep the identities their access record resolved.
 */
export async function assertSubmittedReadersLive(engine: BrainEngine, remote: boolean | undefined, auth: Pick<AuthInfo, 'member' | 'principal'> | undefined, slug: unknown, content: unknown): Promise<void> {
  if (remote === false || typeof content !== 'string' || !content.includes('readable_by')) return;
  const access = currentCallerAccess();
  const own = !access.audience?.length && !access.actor && access.identity.length > 0 && auth?.principal !== undefined;
  const identities = own ? [await memberIdentityFor(engine, auth)] : callerIdentities();
  assertRemoteReadersValid(parseMarkdown(content, typeof slug === 'string' ? slug : 'page').frontmatter, identities, access.audience);
}

/**
 * Check the implicit readers of a new default-source page before final write authorization. Preparation repeats this
 * against its snapshot, but cannot be the first check: a disabled writer must receive the same readers refusal as an
 * unbound writer, without first inserting a request. Only reads and a temporary frontmatter copy run here.
 */
export async function assertSubmittedDefaultSourceReaders(engine: BrainEngine, authority: WriteAuthority, slug: string, content: unknown): Promise<void> {
  if (!authority.remote || typeof content !== 'string' || isTeamRuleSlug(slug)) return;
  const writer = await defaultSourceMemberWriter(engine, authority);
  if (!writer) return;
  const stored = await engine.readPageSnapshot(slug, { sourceId: authority.sourceId, includeDeleted: true });
  if (stored && stored.page.deleted_at == null) return;
  const frontmatter = { ...parseMarkdownHead(content).frontmatter };
  const owner = await defaultSourceWriterIsOwner(engine, writer)
    || await defaultSourceWriterFolderShared(engine, authority, authority.sourceId, slug, writer);
  defaultSourceWriterReaders(writer, frontmatter, stored?.page, owner);
  await remoteReadersChecked(engine, authority, stored?.page.frontmatter, { parsedPage: { frontmatter } });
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
  const member = await engine.readCredentialMemberId({ kind: principal.kind === 'legacy_token' ? 'token' : 'client', id: principal.id });
  return member && await noGrantFloorReads(engine, authority.sourceId) ? `member:${member}` : null;
}

/**
 * GST-2059: whether a default-source member writer is the brain owner (config access.owner_member, an enabled member),
 * whose new pages stay shared. A disabled or removed owner member is not the owner here, so its pages keep the stamp.
 */
export async function defaultSourceWriterIsOwner(engine: Pick<BrainEngine, 'getConfigValues' | 'readLiveMember'>, writer: string | null, opts?: { lock?: boolean }): Promise<boolean> {
  if (!writer) return false;
  // The config table itself through the keyed typed read, never `getConfig`: a batch's config snapshot would keep a former
  // owner exempt from the member-only reader labels (master's P-0 fix, test/owner-writer-fresh-read.test.ts).
  // `lock` (a write's commit check) reads the owner row FOR SHARE: an owner change writes that row, so the check waits
  // for the change to commit and reads the new owner, on a source the change's lock scan never saw too.
  const owner = (await engine.getConfigValues([OWNER_MEMBER_KEY], opts?.lock ? { forShare: true } : undefined)).find(row => row.key === OWNER_MEMBER_KEY)?.value?.trim();
  if (!owner || !ACCESS_ID_RE.test(owner) || writer !== `member:${owner}`) return false;
  return (await engine.readLiveMember('member', owner)) !== null;
}

/**
 * GST-2346 D1: whether a stored remote write came from the brain owner's own credential speaking for itself, judged
 * live from the stored authority (the request-time twin is ownerSpeaksForItself): no attested actor, no audience, no
 * subagent and no slug fence, stored or live (an OAuth client's bound_slug_prefixes, a local writer's grant ceiling), and the
 * principal's member is the enabled owner now. A credential unbound or fenced, a member disabled or an owner changed after
 * submission is not the owner here. `opts.lock` (a write's commit check, F3) reads the owner key FOR SHARE, so the
 * answer waits for an owner change that is still running instead of naming the owner it writes.
 */
export async function storedOwnerSpeaksForItself(engine: FenceEngine, authority: WriteAuthority, member?: string, opts?: { lock?: boolean }): Promise<boolean> {
  if (!authority.remote || authority.actingFor || authority.restrictedNamespace || authority.slugPrefixes != null) return false;
  const { principal } = authority;
  if (await engine.readWriterSlugFence(principal) != null) return false;
  const bound = (await memberIdentityFor(engine, authority)).find(p => p.startsWith('member:')) ?? null;
  return (member === undefined || bound === member) && defaultSourceWriterIsOwner(engine, bound, opts);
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
  const hidden = await engine.readPagePrivacyHidden(sourceId, slug);
  return { privacyPrivate: hidden === true, wholePage };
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
