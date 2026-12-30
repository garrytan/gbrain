/**
 * Trust on journaled page writes (#5575: A3, CEO-12, CEO-21, ENG-1), used by
 * persistence/page-prepare.ts.
 *
 * - The page's tier is the request's channel tier lowered by the page's own
 *   frontmatter markers (they can only lower).
 * - CEO-21: an ordinary content write below operator_curated stamps the
 *   lower-only `trust_tier` marker into the frontmatter it publishes, at the
 *   lower of the write's tier and the page's stored tier (an unclassified
 *   `unknown` row does not lower it, #6550), so the tier survives
 *   the git round trip (sync honors it; an owner restamp needs the marker gone).
 *   #7905: a derived page a maintenance job publishes (`submit_job` with a
 *   derivation declaration: patterns, concepts, claim-source rewrites) authors
 *   its content too, so it stamps the marker at its declared tier.
 * - ENG-1: gbrain-managed fence edits (remember / takes fence appends, proposal
 *   accept strikes, loop and relink maintenance) and add_timeline_entry rewrite
 *   the page body without authoring it, so the page keeps its stored tier
 *   (withTrustKeep); the fence or timeline row carries the writer's tier and
 *   is gated per row (CEO-27).
 * - CEO-12: an agent write that replaces the body of a higher-tier page lowers
 *   the page and files one `lower_page` trust proposal per page (later edits
 *   fold into it) with the prior owner version to revert to. #7917: so does a
 *   derived page publication that lowers a page.
 * - #7918: a derivation declaration that is present but unreadable (a malformed
 *   input, a missing origin) rates the write `unknown`, never the source default.
 * - GST-2518: a local content write below the page's label guard tier that widens
 *   a privacy label publishes with the stored labels kept (holdPrivacyLabels), and
 *   its `lower_page` proposal carries the labels it asked for; the owner's accept
 *   applies them (trust/page-handlers.ts).
 */
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { readTrustLoweringDetail } from '../persistence/publication-failure.ts';
import { isOpPageSlug } from '../page-slug-grammar.ts';
import { queuePageProjection } from '../page-state/projections.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { frontmatterTrustCaps, requestChannelTrust, stampTrustMarker } from './channel.ts';
import { declaredWriteTrust, readDerivationDeclaration } from './taint.ts';
import { insertTrustProposal, updatePendingTrustProposalAfter } from './proposals.ts';
import { propagateTierLowering } from './propagation.ts';
import { OWNER_TIER_FLOOR, compareTrust, effectiveWriteTrust, isTrustTier, maxTrust, minTrust, storedTrustTier, type TrustTier, type WriteTrust } from './tier.ts';
import { OWNER_MEMBER_KEY, PRIVACY_ALIASES } from '../search/private-visibility.ts';
import { ACCESS_ID_RE, identityFor, normalizeReaders, readersAllow } from '../access/principals.ts';
import { getMember } from '../access/members.ts';
import { ownerReadsRestrictedOn } from '../access/owner.ts';
import { asciiLower } from '../edge-whitespace.ts';

/** Page writes that only edit a gbrain-managed fence (or strike a row) and keep the page's tier. */
const FENCE_EDIT_OPERATIONS = ['remember', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove',
  'decide_proposal', 'loops_close', 'relink_facts', 'retire_connector_facts', 'add_timeline_entry', 'add_link', 'remove_link', 'trust_release'];
/** Page writes whose caller supplies the page content: they stamp the marker and can lower the page (CEO-12). */
const CONTENT_OPERATIONS = ['put_page', 'capture', 'edit_page', 'append_page', 'revert_version'];

/** Page writes that leave the page row's own tier as it is: fence edits, and a restore, which adds no text to the page it brings back (#13829). */
export function keepsPageTier(row: Pick<WriteRequest, 'operation' | 'intent'>): boolean {
  return row.operation === 'restore_page' || isFenceEditWrite(row);
}

export function isFenceEditWrite(row: Pick<WriteRequest, 'operation' | 'intent'>): boolean {
  return FENCE_EDIT_OPERATIONS.includes(row.operation)
    || ((row.operation === 'extract_facts' || row.operation === 'submit_job') && row.intent?.kind === 'managed_facts_entity');
}

/** The write carries a derivation declaration, readable or not. */
const declaresDerivation = (intent: WriteRequest['intent'] | null | undefined) => intent?.derivation !== undefined && intent?.derivation !== null;

/** The declared tier of a derived write; `unknown` when the declaration is present but unreadable (#7918), undefined when absent. */
export function derivationWriteTrust(intent: WriteRequest['intent'] | null | undefined): WriteTrust | undefined {
  if (!declaresDerivation(intent)) return undefined;
  const derivation = readDerivationDeclaration(intent!.derivation);
  return derivation ? declaredWriteTrust(derivation) : effectiveWriteTrust({ channel: 'unknown', origin: { channel: 'derivation_unreadable' } });
}

/** The tier that a page has on the Rust engine, when it is brought back from there (persistence/page-mutations.ts admits that only from here). */
function broughtBackTrust(row: Pick<WriteRequest, 'id' | 'authority' | 'intent'>): WriteTrust | undefined {
  const tier = row.intent?.brought_trust;
  return row.authority?.remote === false && row.intent?.brought_back && isTrustTier(tier) ? effectiveWriteTrust({ channel: tier, origin: { channel: 'cli:engine_back', request_id: row.id } }) : undefined;
}

/** The tier of one journaled page write, or undefined when the request's channel declares none. */
export function pageWriteTrust(row: Pick<WriteRequest, 'id' | 'operation' | 'authority' | 'intent'>, frontmatter: Record<string, unknown> | null | undefined): WriteTrust | undefined {
  // A managed derived page (atoms, synthesis, concepts, chronicle) carries its derivation declaration (trust/taint.ts).
  const channel = derivationWriteTrust(row.intent) ?? broughtBackTrust(row) ?? requestChannelTrust(row);
  if (!channel || isFenceEditWrite(row)) return channel;
  const caps: TrustTier[] = [...frontmatterTrustCaps(frontmatter), ...(row.intent?.guest_note !== undefined ? ['external_untrusted' as const] : [])];
  return caps.length ? effectiveWriteTrust({ channel: channel.tier, lowerTo: caps, origin: channel.origin ?? { channel: row.operation } }) : channel;
}

/**
 * The tier the page write gate assesses (ENG-18: the tier the page row ends
 * with): a writer below operator_curated cannot raise the page, so the gate
 * sees min(writer, stored), or the stored tier for a restore. Fence edits are gated per row, not here.
 */
export function pageGateTrust(row: Pick<WriteRequest, 'operation' | 'intent'>, trust: WriteTrust | undefined, stored: TrustTier | null): WriteTrust | undefined {
  if (!trust || isFenceEditWrite(row)) return undefined;
  if (stored && keepsPageTier(row)) return { ...trust, tier: stored };
  return stored && compareTrust(trust.tier, OWNER_TIER_FLOOR) < 0 ? { ...trust, tier: minTrust(trust.tier, stored) } : trust;
}

export async function storedPageTier(engine: BrainEngine, sourceId: string, slug: string): Promise<TrustTier | null> {
  const stored = await engine.readStoredPageTier(sourceId, slug);
  return stored === null ? null : storedTrustTier(stored);
}

/**
 * #10859: opt-in write guard (`refuse_lowering: true`) on put_page, edit_page, append_page and put_pages.
 * Checked inside the publication transaction under the page lock (and early during preparation) so a concurrent
 * confirm that does not bump knowledge_revision still refuses before any version, file or trust proposal is written.
 */
export const TRUST_LOWERING_DOCS = 'docs/guides/memory-trust.md#scoped-status-updates';
const TRUST_LOWERING_FIX_WHY = "Read-only: inspects the page's trust_tier, type, and content or outgoing links so you can choose add_timeline_entry, remember, or a linked companion status page without lowering trust.";
const SAFE_TRUST_FIX_SLUG = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,511}$/;
const SAFE_TRUST_FIX_SOURCE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** Companion status slug for a curated tracker, avoiding double -status suffixes. */
export function companionStatusSlug(slug: string): string {
  return slug.endsWith('-status') ? `${slug}-updates` : `${slug}-status`;
}

/** Structured tier metadata carried on a trust_lowering_refused OperationError. */
export function trustLoweringTiersOf(error: OperationError): { stored_tier: TrustTier; writer_tier: TrustTier } | undefined {
  if (error.code !== 'trust_lowering_refused' || typeof error.detail !== 'string' || !error.detail.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(error.detail) as Record<string, unknown> | null;
    if (parsed && isTrustTier(parsed.stored_tier) && isTrustTier(parsed.writer_tier)) {
      return { stored_tier: parsed.stored_tier, writer_tier: parsed.writer_tier };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Shared non-downgrading refusal copy and read-only get_page fix for live throws and receipt replays. */
export function trustLoweringRefusalCopy(opts: {
  slug: string;
  sourceId: string;
  storedTier?: TrustTier;
  writerTier?: TrustTier;
}): { suggestion: string; why: string; detail?: string; docs: string; fix?: Action } {
  const target = opts.slug || 'this page';
  const companion = opts.slug ? companionStatusSlug(opts.slug) : '<slug>-status';
  const tierLabel = opts.storedTier ?? 'its stored trust tier';
  const why = opts.storedTier && opts.writerTier
    ? `This write ran at ${opts.writerTier} with refuse_lowering enabled, and ${target} is ${opts.storedTier}; replacing or editing it directly would lower its trust_tier. Use add_timeline_entry for dated logs or remember for facts to keep ${opts.storedTier} intact, or write mutable automated status to a linked companion page (${companion}) after checking it first.`
    : `This write ran with refuse_lowering enabled and would lower ${target}'s trust_tier. Use add_timeline_entry for dated logs or remember for facts to keep the page's trust tier intact, or write mutable automated status to a linked companion page (${companion}) after checking it first.`;
  const suggestion = `Nothing was written. Keep ${target} at ${tierLabel}: use add_timeline_entry for dated logs or remember for facts (both preserve ${tierLabel}). If recording mutable automated status for a curated tracker, write to a linked companion page such as ${companion} (check with get_page and get_backlinks before creating or overwriting so you never clobber an unrelated page). Only intentional full-page rewrites should omit refuse_lowering, because doing so downgrades the page's trust_tier.`;
  const detail = opts.storedTier && opts.writerTier ? JSON.stringify({ stored_tier: opts.storedTier, writer_tier: opts.writerTier }) : undefined;
  const fix = (SAFE_TRUST_FIX_SLUG.test(opts.slug) || isOpPageSlug(opts.slug)) && SAFE_TRUST_FIX_SOURCE.test(opts.sourceId)
    ? readFix(TRUST_LOWERING_FIX_WHY, {
      argv: ['gbrain', 'get', '--source', opts.sourceId, '--json', '--', opts.slug],
      mcp: { tool: 'get_page', arguments: { slug: opts.slug, source_id: opts.sourceId } },
    })
    : undefined;
  return { suggestion, why, ...(detail ? { detail } : {}), docs: TRUST_LOWERING_DOCS, ...(fix ? { fix } : {}) };
}

/** Reconstruct non-downgrading guidance, tier detail, docs, and read-only fix from a stored trust_lowering_refused receipt. */
export function storedTrustLoweringRefusal(
  row: Pick<WriteRequest, 'slug' | 'source_id' | 'error_detail'>,
): { suggestion: string; why: string; detail?: string; docs: string; fix?: Action } {
  const tiers = readTrustLoweringDetail(row.error_detail);
  return trustLoweringRefusalCopy({
    slug: row.slug ?? '',
    sourceId: row.source_id,
    storedTier: tiers?.stored_tier,
    writerTier: tiers?.writer_tier,
  });
}

export function assertNotLoweringTrust(
  row: Pick<WriteRequest, 'operation' | 'slug' | 'source_id' | 'intent'>,
  trust: WriteTrust | undefined,
  stored: TrustTier | null,
): void {
  if (row.intent?.refuse_lowering !== true || isFenceEditWrite(row) || stored === null || !trust) return;
  const writerTier: TrustTier = trust.tier;
  if (compareTrust(writerTier, stored) >= 0) return;
  const copy = trustLoweringRefusalCopy({ slug: row.slug, sourceId: row.source_id, storedTier: stored, writerTier });
  throw opError(
    'trust_lowering_refused',
    `Refused ${row.operation} on ${row.slug}: refuse_lowering is set and this write (${writerTier}) would lower the page's trust tier from ${stored}. Nothing was written.`,
    copy.suggestion,
    { detail: copy.detail, why: copy.why, docs: copy.docs, ...(copy.fix ? { fix: copy.fix } : {}) },
  );
}

/**
 * CEO-21: the marker an ordinary content write stamps (in place); `stored` is the page's tier before the write.
 * #6550: a stored `unknown` means "not classified yet", not "known unverified", so it does not lower the
 * marker: the marker names the writer's tier and the row keeps min(writer, stored) until the backfill
 * classifies it. An explicit `trust_tier: unknown` already in the frontmatter still caps (stampTrustMarker).
 * #7873: an unclassified page's own lowering markers (`storedFrontmatter`, the page before the write) still cap the
 * marker, so a write that removes one (a `ingested_via: webhook` stamp) cannot raise the page when it is re-derived.
 * #7905: a derived page publication (a derivation declaration on a write that is not a fence edit) stamps it as a
 * content write does, so a re-read of the repository cannot rate model-written text at the source default.
 */
export function stampPageTrustMarker(row: Pick<WriteRequest, 'id' | 'operation' | 'authority' | 'intent'>, frontmatter: Record<string, unknown>, trust: WriteTrust | undefined, stored: TrustTier | null,
  storedFrontmatter?: Record<string, unknown> | null): void {
  if (!trust || isFenceEditWrite(row)) return;
  if (!CONTENT_OPERATIONS.includes(row.operation) && !declaresDerivation(row.intent)) return;
  // On the way back the page has the tier it got there, also if its owner's file has taken the place of what an agent wrote here before.
  const prior = broughtBackTrust(row) ? [] : stored && stored !== 'unknown' ? [stored] : frontmatterTrustCaps(storedFrontmatter);
  const tier = minTrust(trust.tier, ...prior);
  const stamped = stampTrustMarker(frontmatter, tier);
  if (stamped !== frontmatter) frontmatter.trust_tier = stamped.trust_tier;
}

/**
 * #10286: the frontmatter of the holding page a fence write creates (`memory/unattributed`). A fence edit keeps a page's
 * tier and marker, but a page it creates has neither, so it starts with the writer's marker, as a content write stamps
 * it; without one doctor `provenance_stamp_drift` counts the page `marker_missing`.
 */
export function newHoldingPageFrontmatter(row: Pick<WriteRequest, 'id' | 'operation' | 'authority' | 'intent'>, cap?: TrustTier): Record<string, unknown> {
  const page = pageWriteTrust(row, {})?.tier;
  const tier = page && cap ? minTrust(page, cap) : page ?? cap;
  return tier ? stampTrustMarker({}, tier) : {};
}

/** GST-2518: the privacy flag keys (visibility and its aliases) and the readers key a lower-tier write cannot widen alone. */
const PRIVACY_FLAG_KEYS = ['visibility', ...Object.keys(PRIVACY_ALIASES)];
const READERS_KEY = 'readable_by';

/** The labels that say who reads the page, for a writer that composes the page's frontmatter anew and has to leave them as they are (an empty `readable_by` closes a page too). */
export function keptReaderLabels(page: { frontmatter?: Record<string, unknown> | null } | null | undefined): Record<string, unknown> {
  const stored = page?.frontmatter ?? {};
  return Object.fromEntries([...PRIVACY_FLAG_KEYS, READERS_KEY].filter(key => Object.hasOwn(stored, key)).map(key => [key, stored[key]]));
}

/** The label of a page gbrain saves when it was made from something other readers don't get, or when the person or agent that has it saved asks for it. */
export const PRIVATE_LABEL = { visibility: 'private' } as const;

/** Why the page is private: this save asks for it or read something hidden (`now`), or a setting or the run it resumes asked (`before`). */
export type PrivateRequest = 'now' | 'before';

/**
 * The reader labels of a page gbrain writes: the ones it has, and the private one when `asked` says so. An earlier request
 * leaves a live page alone that somebody has since set to `visibility: world`; a deleted page's label opens nothing.
 */
export function savedPageLabels(page: { frontmatter?: Record<string, unknown> | null; deleted_at?: unknown } | null | undefined, asked?: PrivateRequest): Record<string, unknown> {
  const kept = keptReaderLabels(page);
  return !asked || (asked === 'before' && kept.visibility === 'world' && !page?.deleted_at) ? kept : { ...kept, ...PRIVATE_LABEL };
}

/** Whether a save's `--visibility` asks for a private page. Any other value refuses, so a misspelled one never saves an open page. */
export function privateSaveRequested(value: string | undefined, where: string): boolean {
  if (value === undefined) return false;
  if (value === PRIVATE_LABEL.visibility) return true;
  throw opError('invalid_params', `${where} takes only the value private.`, `Write ${where} private, or leave it out: anyone you added to the brain or source can then read the page.`);
}

/** GST-2518: the labels a held write asked to change: the stored values the page kept and the requested ones (null: absent). */
export interface HeldPrivacyLabels { keys: string[]; kept: Record<string, unknown>; requested: Record<string, unknown> }

/** The held labels a lower_page proposal's after_state carries, or null. */
export function heldPrivacyLabels(state: Record<string, unknown> | null | undefined): HeldPrivacyLabels | null {
  const labels = state?.labels as HeldPrivacyLabels | undefined;
  return labels && Array.isArray(labels.keys) && labels.keys.length && typeof labels.kept === 'object' && typeof labels.requested === 'object' ? labels : null;
}

/** GST-2518: held labels for a person, e.g. `visibility private -> (none)`. */
export function heldLabelsText(labels: HeldPrivacyLabels): string {
  const show = (value: unknown) => value === null || value === undefined ? '(none)' : Array.isArray(value) ? `[${value.join(', ')}]` : String(value);
  return labels.keys.map(key => `${key} ${show(labels.kept[key])} -> ${show(labels.requested[key])}`).join(', ');
}

/** Private by the page's own labels: `visibility: private`, or with no visibility a privacy alias. Independent of visibility.honor_aliases. */
function labelledPrivate(frontmatter: Record<string, unknown>): boolean {
  if (frontmatter.visibility != null) return frontmatter.visibility === 'private';
  return Object.entries(PRIVACY_ALIASES).some(([key, values]) => typeof frontmatter[key] === 'string' && values.includes(asciiLower((frontmatter[key] as string).trim())));
}

/** The incoming readers let someone in that the stored readers did not (none named reads as everyone). */
function readersWidened(stored: Record<string, unknown>, incoming: Record<string, unknown>): boolean {
  const before = normalizeReaders(stored);
  if (before === null) return false;
  const after = normalizeReaders(incoming);
  return after === null || after.some(reader => !before.includes(reader));
}

/** GST-2518, GST-2521: what a held write keeps: the labels it would widen below `tier`, and the brain owner as a reader (`owner`). */
export interface LabelGuard { tier: TrustTier | null; owner: { member: string; identity: string[] } | null }

/**
 * GST-2518: the label guard for a local content write or derived page publication below operator_curated, else null. Its
 * tier holds a page that is private by its labels or names readers when the write is below it: the stored tier (an
 * unclassified `unknown` page reads as operator_curated lowered by its frontmatter caps, as its marker does), raised to
 * the tier the owner's label door left (GST-2521, `page_label_guards`) and to the prior tier of every `lower_page`
 * proposal of the page since the owner last accepted one (pending, dismissed, reverted or undone; an accept that wrote only
 * the labels and kept an agent tier, `labels_applied`, vouches for nothing and is no cutoff). So owner-set labels,
 * earlier lowering edits, or a rejected or undone widening do not let an equal-tier write widen the page.
 * GST-2521: `owner` is set when the brain owner reads the page by its readers now (and the owner opt-in to read restricted
 * pages is off), so the write cannot take the owner out of them. `incoming` is the written frontmatter when known; a write
 * that names no readers over a page that names none sends no owner query, and a page with no labels no guard query.
 */
export async function privacyLabelGuard(engine: BrainEngine, row: Pick<WriteRequest, 'operation' | 'intent' | 'authority'>, trust: WriteTrust | undefined,
  page: { id: number; frontmatter?: Record<string, unknown> | null } | null, stored: TrustTier | null, incoming?: Record<string, unknown> | null): Promise<LabelGuard | null> {
  if (!labelGuardApplies(row, trust, page, stored)) return null;
  const labels = page.frontmatter ?? {};
  const tier = await labelGuardTier(engine, trust!, page, stored!);
  const owner = await labelGuardOwner(engine, labels, incoming);
  return tier || owner ? { tier, owner } : null;
}

/**
 * privacyLabelGuard's owner for a write of `incoming` over stored labels `labels`. GST-2521: the write's publication reads
 * it again under the page lock (page-prepare.ts), so an owner set, enabled or opted out of reading past readers after
 * preparation is not missed.
 */
export async function labelGuardOwner(engine: BrainEngine, labels: Record<string, unknown>, incoming?: Record<string, unknown> | null): Promise<LabelGuard['owner']> {
  return normalizeReaders(labels) !== null || !incoming || normalizeReaders(incoming) !== null ? ownerReader(engine, labels) : null;
}

/** Whether privacyLabelGuard holds anything for this write: a local content write or derived publication below operator_curated over a stored page. */
export function labelGuardApplies(row: Pick<WriteRequest, 'operation' | 'intent' | 'authority'>, trust: WriteTrust | undefined,
  page: { id: number; frontmatter?: Record<string, unknown> | null } | null, stored: TrustTier | null): page is { id: number; frontmatter?: Record<string, unknown> | null } {
  return !!trust && !!page && !!stored && row.authority?.remote !== true && (CONTENT_OPERATIONS.includes(row.operation) || declaresDerivation(row.intent))
    && !isFenceEditWrite(row) && compareTrust(trust.tier, OWNER_TIER_FLOOR) < 0;
}

/**
 * privacyLabelGuard's tier for a write at `trust` over `page` (its stored labels, at stored tier `stored`): null when the page
 * is neither private by its labels nor naming readers, or when the write is at or above the tier. GST-2521: the write's
 * publication reads it again under the page lock (page-prepare.ts), so a guard raised after preparation is not missed.
 */
export async function labelGuardTier(engine: BrainEngine, trust: WriteTrust, page: { id: number; frontmatter?: Record<string, unknown> | null }, stored: TrustTier): Promise<TrustTier | null> {
  const labels = page.frontmatter ?? {};
  let tier: TrustTier | null = null;
  if (labelledPrivate(labels) || normalizeReaders(labels) !== null) {
    const guard = await engine.readLabelGuardTiers(Number(page.id));
    tier = maxTrust(stored === 'unknown' ? minTrust(OWNER_TIER_FLOOR, ...frontmatterTrustCaps(labels)) : stored,
      ...[guard.owner_set, ...guard.priors].filter(isTrustTier));
    if (compareTrust(trust.tier, tier) >= 0) tier = null;
  }
  return tier;
}

/**
 * GST-2521: the brain owner, when the owner reads `frontmatter` by its readers and the opt-in to read past readers is off.
 * No owner, an ill-formed id, or a member that is not enabled reads as none (nobody reads as such an owner); a read error
 * propagates, so the write fails instead of publishing without the owner.
 */
async function ownerReader(engine: BrainEngine, frontmatter: Record<string, unknown>): Promise<LabelGuard['owner']> {
  const id = (await engine.getConfig(OWNER_MEMBER_KEY))?.trim();
  if (!id || !ACCESS_ID_RE.test(id) || await ownerReadsRestrictedOn(engine)) return null;
  const member = await getMember(engine, id);
  if (member?.status !== 'enabled') return null;
  const identity = identityFor(member.id, member.groups);
  return readersAllow(frontmatter, identity) ? { member: member.id, identity } : null;
}

/**
 * GST-2521: the owner's label door (`gbrain repair visibility`, its `--readers` setter, `gbrain repair private-labels`)
 * keeps the page's tier, so it raises the page's label guard to operator_curated when it leaves the page private by its
 * labels or naming readers: a later write below that is held from widening them. A door that leaves no such label
 * removes the guard. In the door's own transaction, after its write.
 */
export async function raisePageLabelGuard(tx: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const [page] = await tx.executeRaw<{ id: number; frontmatter: Record<string, unknown> | null }>('SELECT id, frontmatter FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  if (!page) return;
  const labels = page.frontmatter ?? {};
  if (!labelledPrivate(labels) && normalizeReaders(labels) === null) {
    await tx.executeRaw('DELETE FROM page_label_guards WHERE page_id = $1', [Number(page.id)]);
    return;
  }
  await tx.executeRaw(`INSERT INTO page_label_guards (page_id, tier) VALUES ($1, $2)
    ON CONFLICT (page_id) DO UPDATE SET tier = EXCLUDED.tier, set_at = now()`, [Number(page.id), OWNER_TIER_FLOOR]);
}

/**
 * GST-2518: in place, puts back the stored labels `frontmatter` would widen below the guard tier: the visibility and alias
 * keys when the stored page is private by them and the incoming one is not, and readable_by when the incoming readers let
 * anyone new in. GST-2521: readers that would leave out the owner the guard names keep the owner, with the rest of the
 * narrowing (the stored readers when the incoming ones are malformed). Another narrowing is kept. Returns what was kept
 * and asked for, or null when nothing was held.
 */
export function holdPrivacyLabels(frontmatter: Record<string, unknown>, stored: Record<string, unknown> | null | undefined, guard: LabelGuard): HeldPrivacyLabels | null {
  if (!stored) return null;
  const widened = guard.tier !== null && readersWidened(stored, frontmatter);
  const ownerOut = guard.owner !== null && !readersAllow(frontmatter, guard.owner.identity);
  const guarded = [...(guard.tier && labelledPrivate(stored) && !labelledPrivate(frontmatter) ? PRIVACY_FLAG_KEYS : []), ...(widened || ownerOut ? [READERS_KEY] : [])];
  const keys = guarded.filter(key => JSON.stringify(stored[key] ?? null) !== JSON.stringify(frontmatter[key] ?? null));
  if (!keys.length) return null;
  const held: HeldPrivacyLabels = { keys, kept: {}, requested: {} };
  for (const key of keys) {
    const requested = frontmatter[key];
    const withOwner = key === READERS_KEY && !widened ? [...(typeof requested === 'string' ? [requested] : Array.isArray(requested) ? requested : []), guard.owner!.member] : null;
    const kept = withOwner && readersAllow({ [READERS_KEY]: withOwner }, guard.owner!.identity) ? withOwner : stored[key];
    held.kept[key] = kept ?? null;
    held.requested[key] = requested ?? null;
    if (kept === undefined) delete frontmatter[key];
    else frontmatter[key] = kept;
  }
  return held;
}

/** `frontmatter` with `labels` applied: a null value removes the key. */
export function withLabels(frontmatter: Record<string, unknown>, labels: Record<string, unknown>): Record<string, unknown> {
  const out = { ...frontmatter };
  for (const [key, value] of Object.entries(labels)) {
    if (value === null || value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

/**
 * CEO-12, inside the publication transaction after the page write: when the
 * write lowered a page's tier, file (or refresh) its `lower_page` proposal.
 * `prior` is the tier and revision read under the page lock before the write (GST-2521: `pageTier`, the page's own tier
 * when `tier` is a raised guard tier, is recorded as before_state.page_tier for the accept of held labels).
 * Content writes and derived page publications (#7917) file it; another writer
 * that lowers a page on purpose names itself in `proposer`. GST-2518: `labels` (a held write's, with `prior` at the label
 * guard tier) ride the after state, and a later write's after state without them withdraws them.
 */
export async function recordAgentPageLowering(tx: BrainEngine, row: Pick<WriteRequest, 'operation' | 'source_id' | 'slug'> & { intent?: WriteRequest['intent'] | null },
  prior: { tier: TrustTier; revision: string | null; pageTier?: TrustTier | null } | null, proposer?: string, labels?: HeldPrivacyLabels | null): Promise<{ proposal_ref: string } | null> {
  const derived = !CONTENT_OPERATIONS.includes(row.operation) && declaresDerivation(row.intent);
  // A restore lowers nothing; it only carries a pending item to the restored page's revision.
  if (!prior || !(proposer || row.operation === 'restore_page' || CONTENT_OPERATIONS.includes(row.operation) || derived)) return null;
  const snapshot = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  const [page] = snapshot ? await tx.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE id = $1', [snapshot.page.id]) : [];
  if (!snapshot || !page) return null;
  const pageId = Number(snapshot.page.id);
  const after = { tier: storedTrustTier(page.trust_tier), revision: snapshot.revision, ...(labels ? { labels } : {}) };
  if (compareTrust(after.tier, prior.tier) >= 0) {
    // A later edit of an already-lowered page folds into its pending item (ENG-22): the revert binds to the newest revision.
    const [pending] = await tx.executeRaw<{ id: number }>(`SELECT id FROM trust_proposals WHERE status = 'pending' AND action = 'lower_page'
      AND target_table = 'pages' AND target_id = $1 LIMIT 1`, [pageId]);
    if (pending) {
      await updatePendingTrustProposalAfter(tx, Number(pending.id), after);
      return { proposal_ref: `tp${pending.id}` };
    }
    // GST-2518: held labels reach the owner even when the write did not lower the page.
    if (!labels) return null;
  } else {
    // W1 #6783 §12 (b): rows derived from the page follow it down.
    await propagateTierLowering(tx, [{ table: 'pages', id: pageId }]);
  }
  // GST-2518: a held write that changed nothing has no edit to revert.
  const [version] = snapshot.revision === prior.revision ? [] : await tx.executeRaw<{ id: number }>(
    'SELECT id FROM page_versions WHERE page_id = $1 AND trust_tier = $2 ORDER BY id DESC LIMIT 1', [pageId, prior.tier]);
  const proposal = await insertTrustProposal(tx, {
    action: 'lower_page', sourceId: row.source_id, target: { table: 'pages', id: pageId }, proposer: proposer ?? (derived ? `derived_page:${row.operation}` : `agent_page_edit:${row.operation}`),
    before: { slug: row.slug, prior_tier: prior.tier, page_tier: prior.pageTier ?? prior.tier, prior_revision: prior.revision, version_id: version ? Number(version.id) : null }, after,
  });
  if (!proposal.created) await updatePendingTrustProposalAfter(tx, proposal.id, after);
  return { proposal_ref: `tp${proposal.id}` };
}

/**
 * L1b contract: chunks render fence rows by their tier relative to the page's
 * (eligibility/fence-overlay.ts), so any tier change of a fact, take or page
 * queues the page's projection rebuild (re-chunk) in the same transaction.
 */
export async function queueTierProjection(tx: BrainEngine, table: 'facts' | 'takes' | 'pages', id: number): Promise<void> {
  const sql = table === 'facts' ? 'SELECT source_id, source_markdown_slug AS slug FROM facts WHERE id = $1 AND source_markdown_slug IS NOT NULL'
    : table === 'takes' ? 'SELECT p.source_id, p.slug FROM takes t JOIN pages p ON p.id = t.page_id WHERE t.id = $1'
      : 'SELECT source_id, slug FROM pages WHERE id = $1';
  const [page] = await tx.executeRaw<{ source_id: string; slug: string }>(sql, [id]);
  if (page) await queuePageProjection(tx, page.source_id, page.slug, 'trust_tier_changed');
}
