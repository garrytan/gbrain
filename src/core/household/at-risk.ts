/**
 * "What needs you this week" (three-features plan, PR 1): the candidate cache behind the at_risk session section and
 * context_pack's at_risk field.
 *
 * The cache is one DB-plane config row (`at_risk.candidates`), never written to git or exported, so a repo-less brain
 * and a git brain behave the same. It holds, per live household or team record, its source, slug, the frontmatter
 * fields its state is computed from and its stored readers; no title and no body. It is rebuilt after every household
 * write the household ops make, by serve's startup sweep, and by the next digest read whose watermark (the newest
 * household page update, deleted pages included) shows a write it has not seen (put_page, sync). A rebuild reads every
 * source outside the caller's view (withoutCallerAccess), so the cache never depends on who triggered it; what a
 * caller sees is decided only at read time, below.
 *
 * Every read is per caller (R2-B, R2-H, R2-Q): candidates are filtered by the caller's source scope, the caller's
 * readers, quarantine and the push path's private-notes rule before the scan cap counts them, so tombstones and records the
 * caller cannot read never use it up or reveal a count; their states are recomputed against today's date in
 * brain.timezone (so a due date ages with no write and no autopilot); the urgent ones pass the canonical page trust
 * verdict (eligibility/activation.ts: the caller's floor and flagged-memory rule over the effective tier, a guest
 * source's capped) before the verify cap counts them; and every item that would be counted is read again from its
 * page, under the caller's own read scope, before it is shown or counted. The block renders reasons with no trust label
 * or data envelope, so a record whose tier would need one (a guest note, external content) never enters it; at_risk
 * still returns it, labelled. A digest that cannot be checked (a cache that could not be rebuilt, past the scan cap, or
 * with more items than one read checks) is never shown as a count: it renders as incomplete with the call that answers
 * it. Lines a family chat cannot read (adults only, a team's, or readers narrowed below the chats group) carry a
 * [DM only] mark, so an agent never volunteers them in a group chat; the owner's own callers still get every line, and a
 * record whose stored placement is wider than the table now says (a subject became a child) is marked rather than left
 * out for them, while a remote caller does not get it until gbrain household replace rewrites it.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { appliesRemoteReadPolicy, callerIsOwner, callerReadersAllow, isPrivacyPrivatePage, PRIVACY_ALIASES, resolveExcludePrivatePages, withoutCallerAccess } from '../search/private-visibility.ts';
import { HOUSEHOLD_TYPE, readHouseholdRecord, type HouseholdRecord } from './record.ts';
import { assessHouseholdRecord, calendarDay, rankAssessments, type HouseholdAssessment } from './assess.ts';
import { HOUSEHOLD_GROUPS, PLACEMENT, stalePlacements, teamOf } from './placement.ts';
import { proactiveEligibility } from '../eligibility/registry.ts';
import { pageActivationVerdicts, pageKey } from '../eligibility/activation.ts';
import { needsDataEnvelope } from '../eligibility/labels.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';

export const AT_RISK_CANDIDATES_KEY = 'at_risk.candidates';
/** The session-start section switch: on unless set to off (decision A). */
export const AT_RISK_SECTION_KEY = 'context.at_risk';
export const AT_RISK_SECTION_MAX_ITEMS = 5;
/** Items one digest read checks against their pages; more than this renders incomplete. */
export const AT_RISK_VERIFY_CAP = 50;
/** Records one caller may read, at most (household_due's scan cap); past it the digest renders incomplete. */
export const AT_RISK_CANDIDATE_CAP = 2_000;
/** Live records the cache stores at most, for every caller together; past it every digest renders incomplete. */
export const AT_RISK_STORE_CAP = 20_000;
export const AT_RISK_DM_ONLY_MARK = '[DM only]';
const CACHE_VERSION = 2;
const FIELDS = ['kind', 'status', 'due', 'recurs', 'done_through', 'cadence', 'last_done', 'on', 'gift', 'gift_for', 'lead_days', 'renews_on', 'audience', 'team',
  'household_audience', 'readable_by', 'visibility', 'pinned_question', QUARANTINE_KEY, ...Object.keys(PRIVACY_ALIASES)];

interface Candidate { source_id: string; slug: string; fm: Record<string, unknown> }
interface CandidateSet { v: number; computed_at: string; watermark: string | null; partial: boolean; candidates: Candidate[] }

export type AtRiskItem = HouseholdAssessment & { audience: 'home' | 'team'; team: string | null; dm_only: boolean };
export type AtRiskDigest =
  | { state: 'complete'; items: AtRiskItem[]; counts: { overdue: number; at_risk: number }; as_of: string; computed_at: string }
  | { state: 'incomplete'; code: 'at_risk_digest_stale' | 'at_risk_digest_unverifiable' | 'household_scale' | 'at_risk_read_failed'; as_of: string };

type Row = { slug: string; source_id: string; frontmatter?: Record<string, unknown> | null; deleted_at?: unknown; updated_at?: unknown; updated_at_iso?: string };
const isoOf = (row: Row): string | null => row.updated_at_iso ?? (row.updated_at ? new Date(row.updated_at as string).toISOString() : null);

/** The newest update among household pages, deleted ones included: the cache is current while this is unchanged. */
async function watermark(engine: Pick<BrainEngine, 'listPages'>): Promise<string | null> {
  const [row] = await engine.listPages({ type: HOUSEHOLD_TYPE as never, includeDeleted: true, sort: 'updated_desc', limit: 1 }) as unknown as Row[];
  return row ? isoOf(row) : null;
}

/** Rebuilds the candidate set from a read of every source, outside any caller's view. */
export function rebuildAtRiskCandidates(engine: Pick<BrainEngine, 'listPages' | 'setConfig'>): Promise<void> {
  return withoutCallerAccess(() => buildCandidates(engine));
}

async function buildCandidates(engine: Pick<BrainEngine, 'listPages' | 'setConfig'>): Promise<void> {
  const candidates: Candidate[] = [];
  let newest: string | null = null;
  let partial = false;
  for (let offset = 0; ; offset += 500) {
    const rows = await engine.listPages({ type: HOUSEHOLD_TYPE as never, includeDeleted: true, sort: 'slug', limit: 500, offset }) as unknown as Row[];
    for (const row of rows) {
      const iso = isoOf(row);
      if (iso && (!newest || iso > newest)) newest = iso;
      const fm = row.frontmatter ?? {};
      if (row.deleted_at || String(fm.status ?? 'active').trim().toLowerCase() !== 'active') continue;
      if (candidates.length >= AT_RISK_STORE_CAP) { partial = true; continue; }
      candidates.push({ source_id: row.source_id, slug: row.slug, fm: Object.fromEntries(FIELDS.filter(k => fm[k] !== undefined).map(k => [k, fm[k]])) });
    }
    if (rows.length < 500) break;
  }
  const set: CandidateSet = { v: CACHE_VERSION, computed_at: new Date().toISOString(), watermark: newest, partial, candidates: partial ? [] : candidates };
  await engine.setConfig(AT_RISK_CANDIDATES_KEY, JSON.stringify(set));
}

/** Rebuilds the candidate set, swallowing failures: the cache is an accelerator and a failed rebuild only makes the next read incomplete. */
export async function refreshAtRiskCandidates(engine: Pick<BrainEngine, 'listPages' | 'setConfig'>): Promise<void> {
  try { await rebuildAtRiskCandidates(engine); } catch { /* silent-read-ok: the next digest read sees a stale watermark and says so */ }
}

async function readSet(engine: Pick<BrainEngine, 'getConfig'>): Promise<CandidateSet | null> {
  const raw = await engine.getConfig(AT_RISK_CANDIDATES_KEY);
  if (!raw) return null;
  try {
    const set = JSON.parse(raw) as CandidateSet;
    return set && set.v === CACHE_VERSION && Array.isArray(set.candidates) ? set : null;
  } catch { return null; } // silent-read-ok: a torn or older cache reads as missing and is rebuilt
}

/** The brain's calendar day now, in brain.timezone (UTC when unset or unknown). */
export async function brainToday(engine: Pick<BrainEngine, 'getConfig'>, now = Date.now()): Promise<string> {
  const zone = (await engine.getConfig('brain.timezone'))?.trim();
  if (zone) { try { return calendarDay(now, zone); } catch { /* unknown zone: UTC */ } }
  return calendarDay(now, 'UTC');
}

export interface DigestOptions {
  /** Sources the caller may read (the pack's source); null reads every source in the cache. */
  sourceIds: readonly string[] | null;
  /** The caller's readers check on a page's frontmatter; null for the trusted local owner. */
  allow: ((frontmatter: Record<string, unknown>, slug: string) => boolean) | null;
  /**
   * World-only: leave out private pages (visibility, privacy aliases, pinned questions). On the push path the local hook
   * speaks for the owner, so readable_by-restricted records the owner reads are shown and private ones never are; a
   * remote caller's page reads also apply its own private-page floor. `unless_own` leaves out only the private records the
   * brain owner's current access record does not read (readable_by, folder rules), and all of them for anyone else.
   */
  excludePrivate: boolean | 'unless_own';
  /** The caller's trust floor and flagged-page rule; quarantined pages never count. */
  eligibility?: ReadEligibility;
  /** The calendar day to assess on (default today in brain.timezone). */
  asOf?: string;
}

/** The at-risk digest for one caller, computed at read time from the candidate cache. */
export async function atRiskDigest(engine: BrainEngine, opts: DigestOptions): Promise<AtRiskDigest> {
  const asOf = opts.asOf ?? await brainToday(engine);
  const own = opts.excludePrivate === 'unless_own' && callerIsOwner();
  const leftOut = (page: Parameters<typeof isPrivacyPrivatePage>[0], slug: string) => opts.excludePrivate !== false && isPrivacyPrivatePage(page)
    && !(own && callerReadersAllow(page.frontmatter ?? {}, slug));
  try {
    let set = await readSet(engine);
    if (!set || set.watermark !== await withoutCallerAccess(() => watermark(engine))) {
      await refreshAtRiskCandidates(engine);
      set = await readSet(engine);
      if (!set || set.watermark !== await withoutCallerAccess(() => watermark(engine))) return { state: 'incomplete', code: 'at_risk_digest_stale', as_of: asOf };
    }
    if (set.partial) return { state: 'incomplete', code: 'household_scale', as_of: asOf };
    const sources = opts.sourceIds ? new Set(opts.sourceIds) : null;
    const readable = set.candidates.filter(c => (!sources || sources.has(c.source_id)) && (!opts.allow || opts.allow(c.fm, c.slug))
      && c.fm[QUARANTINE_KEY] === undefined && !leftOut({ type: HOUSEHOLD_TYPE, frontmatter: c.fm }, c.slug));
    if (readable.length > AT_RISK_CANDIDATE_CAP) return { state: 'incomplete', code: 'household_scale', as_of: asOf };
    const urgent = rankAssessments(readable.flatMap((c) => {
      const read = readHouseholdRecord({ slug: c.slug, source_id: c.source_id, title: c.slug, frontmatter: c.fm });
      if (!read.record) return [];
      const a = assessHouseholdRecord(read.record, asOf);
      return a.state === 'overdue' || a.state === 'at_risk' ? [a] : [];
    }));
    const verdicts = urgent.length ? await pageActivationVerdicts(engine, urgent, opts.eligibility ?? {}) : new Map();
    const candidates = urgent.filter((c) => {
      const v = verdicts.get(pageKey(c));
      return v && !v.belowFloor && !v.suppressed && !v.guest && !needsDataEnvelope(v.tier);
    });
    if (candidates.length > AT_RISK_VERIFY_CAP) return { state: 'incomplete', code: 'at_risk_digest_unverifiable', as_of: asOf };
    const items: AtRiskItem[] = [];
    const verified: HouseholdRecord[] = [];
    const stored = new Map<string, Record<string, unknown>>();
    for (const c of candidates) {
      const page = await engine.getPage(c.slug, { sourceId: c.source_id, ...(opts.allow && opts.excludePrivate ? { excludePrivate: true } : {}) });
      if (!page || page.deleted_at || page.type !== HOUSEHOLD_TYPE) continue;
      const fm = page.frontmatter ?? {};
      if (fm[QUARANTINE_KEY] !== undefined || leftOut(page, page.slug)) continue;
      if (own && isPrivacyPrivatePage(page) && !await engine.getPage(page.slug, { sourceId: c.source_id, excludePrivate: true })) continue;
      if (opts.allow && !opts.allow(fm, page.slug)) continue;
      const read = readHouseholdRecord({ slug: page.slug, source_id: c.source_id, title: page.title, frontmatter: fm, tags: (page as { tags?: string[] }).tags });
      if (!read.record || read.record.status === 'archived') continue;
      const a = assessHouseholdRecord(read.record, asOf);
      if (a.state !== 'overdue' && a.state !== 'at_risk') continue;
      const team = teamOf(fm);
      items.push({ ...a, audience: team ? 'team' : 'home', team, dm_only: dmOnly(fm) });
      verified.push(read.record);
      stored.set(`${c.source_id}:${page.slug}`, fm);
    }
    const stale = verified.length ? new Set(await stalePlacements(engine, verified, stored)) : new Set<string>();
    const placed = opts.allow ? items.filter(i => !stale.has(`${i.source_id}:${i.slug}`))
      : items.map(i => (stale.has(`${i.source_id}:${i.slug}`) ? { ...i, dm_only: true } : i));
    const ranked = rankAssessments(placed) as AtRiskItem[];
    return { state: 'complete', items: ranked, counts: { overdue: ranked.filter(i => i.state === 'overdue').length, at_risk: ranked.filter(i => i.state === 'at_risk').length }, as_of: asOf, computed_at: set.computed_at };
  } catch { // capability-refusal-ok: any failed read, a refusal included, answers the typed incomplete marker (at_risk_read_failed), never an all-clear
    return { state: 'incomplete', code: 'at_risk_read_failed', as_of: asOf };
  }
}

/** A family chat cannot read the record: it is a team's, adults only (by placement when unstamped; unknown kinds fail closed), or its readers leave out the chats group. */
function dmOnly(fm: Record<string, unknown>): boolean {
  if (teamOf(fm)) return true;
  const audience = fm.household_audience ?? fm.audience ?? PLACEMENT[fm.kind as keyof typeof PLACEMENT]?.audience;
  if (audience !== 'shared') return true;
  const readers = typeof fm.readable_by === 'string' ? [fm.readable_by] : Array.isArray(fm.readable_by) ? fm.readable_by : null;
  return readers !== null && !readers.includes(`group:${HOUSEHOLD_GROUPS.chats}`);
}

/** The session-start section's text and its short form for when the shared byte budget cannot fit it; null when nothing needs the user. */
export function renderAtRiskSection(digest: AtRiskDigest): { text: string; fallback: string } | null {
  if (digest.state === 'incomplete') {
    const line = `at_risk incomplete (${digest.code}): run gbrain at-risk, or call at_risk.`;
    return { text: line, fallback: line };
  }
  const total = digest.items.length;
  if (!total) return null;
  const shown = digest.items.slice(0, AT_RISK_SECTION_MAX_ITEMS);
  const marked = shown.some(i => i.dm_only)
    ? ` Lines marked ${AT_RISK_DM_ONLY_MARK} are adults-only or one team's: use them for the work, never volunteer them in a group chat, and offer them in a private chat.` : '';
  const lines = [`Needs you this week (at_risk, ${digest.as_of}): ${digest.counts.overdue} overdue, ${digest.counts.at_risk} at risk. Every action needs the user's yes.${marked}`];
  for (const i of shown) lines.push(`- [${i.state}] ${JSON.stringify(i.reason)} (${i.slug}${i.team ? `, team ${i.team}` : ''})${i.dm_only ? ` ${AT_RISK_DM_ONLY_MARK}` : ''}`);
  if (total > shown.length) lines.push(`- and ${total - shown.length} more: call at_risk.`);
  return { text: lines.join('\n'), fallback: `at_risk: ${total} item${total === 1 ? '' : 's'} need you; call at_risk.` };
}

/**
 * context_pack's at_risk field for a pull caller: the same digest the session section reads, over the sources the
 * pack reads, under the caller's readers, private-page rule and trust floor.
 */
export async function atRiskForPack(ctx: OperationContext, sources: readonly string[] | null | undefined, eligibility: ReadEligibility, includePrivate: boolean) {
  const remote = appliesRemoteReadPolicy(ctx.remote);
  const digest = await atRiskDigest(ctx.engine, {
    sourceIds: sources?.length ? sources : [ctx.sourceId ?? 'default'],
    allow: remote ? (fm, slug) => callerReadersAllow(fm, slug) : null,
    excludePrivate: remote ? await resolveExcludePrivatePages(ctx.engine, ctx.remote) && 'unless_own' : !includePrivate,
    eligibility,
  });
  const rendered = renderAtRiskSection(digest);
  return digest.state === 'complete'
    ? { state: digest.state, as_of: digest.as_of, counts: digest.counts, items: digest.items.slice(0, AT_RISK_SECTION_MAX_ITEMS).map(({ dm_only: _dm, ...item }) => item), text: rendered?.text ?? '' }
    : { state: digest.state, code: digest.code, as_of: digest.as_of, text: rendered!.text };
}

/**
 * The owner's at_risk block for a local session (hook section, OpenClaw lane), or null when it is off or nothing needs the owner.
 * `ownSession` (own-session.ts) adds the private records the owner's own credential reads.
 */
export async function atRiskOwnerSection(engine: BrainEngine, sourceId: string, opts: { ownSession?: boolean } = {}): Promise<{ text: string; fallback: string } | null> {
  if (!await atRiskSectionEnabled(engine)) return null;
  const eligibility = await proactiveEligibility({ engine }, 'context_pack');
  const digest = await atRiskDigest(engine, { sourceIds: [sourceId], allow: null, excludePrivate: opts.ownSession === true ? 'unless_own' : true, eligibility });
  return renderAtRiskSection(digest);
}

/** Whether the session-start section is on (default on; `gbrain config set context.at_risk off` turns it off). */
export async function atRiskSectionEnabled(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  const value = (await engine.getConfig(AT_RISK_SECTION_KEY))?.trim().toLowerCase();
  return !(value && ['off', 'false', '0', 'no'].includes(value));
}
