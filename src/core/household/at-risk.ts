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
 * Every read is per caller (R2-B, R2-H, R2-Q): candidates are filtered by the caller's source scope, the push path's
 * world-only rule and the caller's readers; their states are recomputed against today's date in brain.timezone (so a
 * due date ages with no write and no autopilot); and every item that would be counted is read again from its page,
 * under the caller's own read scope and trust floor, before it is shown or counted. A digest that cannot be checked
 * (a cache that could not be rebuilt, past the brain's scan cap, or with more items than one read checks) is never
 * shown as a count: it renders as incomplete with the call that answers it.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { callerReadersAllow, isPrivacyPrivatePage, resolveExcludePrivatePages, withoutCallerAccess } from '../search/private-visibility.ts';
import { HOUSEHOLD_TYPE, readHouseholdRecord, type HouseholdRecord } from './record.ts';
import { assessHouseholdRecord, calendarDay, rankAssessments, type HouseholdAssessment } from './assess.ts';
import { stalePlacements, teamOf } from './placement.ts';
import { proactiveEligibility } from '../eligibility/registry.ts';
import { tiersAtOrAbove } from '../trust/tier.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';

export const AT_RISK_CANDIDATES_KEY = 'at_risk.candidates';
/** The session-start section switch: on unless set to off (decision A). */
export const AT_RISK_SECTION_KEY = 'context.at_risk';
export const AT_RISK_SECTION_MAX_ITEMS = 5;
/** Items one digest read checks against their pages; more than this renders incomplete. */
export const AT_RISK_VERIFY_CAP = 50;
/** Records the cache holds at most (household_due's scan cap); past it the digest renders incomplete. */
export const AT_RISK_CANDIDATE_CAP = 2_000;
const CACHE_VERSION = 1;
const FIELDS = ['kind', 'status', 'due', 'recurs', 'done_through', 'cadence', 'last_done', 'on', 'gift', 'gift_for', 'lead_days', 'renews_on', 'audience', 'team', 'readable_by', 'visibility'] as const;

interface Candidate { source_id: string; slug: string; fm: Record<string, unknown>; deleted?: true }
interface CandidateSet { v: number; computed_at: string; watermark: string | null; partial: boolean; candidates: Candidate[] }

export type AtRiskItem = HouseholdAssessment & { audience: 'home' | 'team'; team: string | null };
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
      if (String(fm.status ?? 'active').trim().toLowerCase() !== 'active') continue;
      if (candidates.length >= AT_RISK_CANDIDATE_CAP) { partial = true; continue; }
      candidates.push({ source_id: row.source_id, slug: row.slug, fm: Object.fromEntries(FIELDS.filter(k => fm[k] !== undefined).map(k => [k, fm[k]])), ...(row.deleted_at ? { deleted: true as const } : {}) });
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
   * remote caller's page reads also apply its own private-page floor.
   */
  excludePrivate: boolean;
  /** The caller's trust floor and flagged-page rule; quarantined pages never count. */
  eligibility?: ReadEligibility;
  /** The calendar day to assess on (default today in brain.timezone). */
  asOf?: string;
}

/** The at-risk digest for one caller, computed at read time from the candidate cache. */
export async function atRiskDigest(engine: BrainEngine, opts: DigestOptions): Promise<AtRiskDigest> {
  const asOf = opts.asOf ?? await brainToday(engine);
  try {
    let set = await readSet(engine);
    if (!set || set.watermark !== await withoutCallerAccess(() => watermark(engine))) {
      await refreshAtRiskCandidates(engine);
      set = await readSet(engine);
      if (!set || set.watermark !== await withoutCallerAccess(() => watermark(engine))) return { state: 'incomplete', code: 'at_risk_digest_stale', as_of: asOf };
    }
    if (set.partial) return { state: 'incomplete', code: 'household_scale', as_of: asOf };
    const sources = opts.sourceIds ? new Set(opts.sourceIds) : null;
    const candidates = rankAssessments(set.candidates.flatMap((c) => {
      if (c.deleted || (sources && !sources.has(c.source_id))) return [];
      if (opts.allow && !opts.allow(c.fm, c.slug)) return [];
      const read = readHouseholdRecord({ slug: c.slug, source_id: c.source_id, title: c.slug, frontmatter: c.fm });
      if (!read.record) return [];
      const a = assessHouseholdRecord(read.record, asOf);
      return a.state === 'overdue' || a.state === 'at_risk' ? [a] : [];
    }));
    if (candidates.length > AT_RISK_VERIFY_CAP) return { state: 'incomplete', code: 'at_risk_digest_unverifiable', as_of: asOf };
    const floor = opts.eligibility?.floor ? new Set<string>(tiersAtOrAbove(opts.eligibility.floor)) : null;
    const trust = candidates.length ? await engine.readPageTrustRows({ keys: candidates.map(c => ({ source_id: c.source_id, slug: c.slug })) }) : [];
    const eligible = new Set(trust.filter(t => (!floor || floor.has(t.trust_tier)) && !(opts.eligibility?.suppressFlagged && t.flagged)).map(t => `${t.source_id}:${t.slug}`));
    const items: AtRiskItem[] = [];
    const verified: HouseholdRecord[] = [];
    const stored = new Map<string, Record<string, unknown>>();
    for (const c of candidates) {
      if (!eligible.has(`${c.source_id}:${c.slug}`)) continue;
      const page = await engine.getPage(c.slug, { sourceId: c.source_id, ...(opts.allow && opts.excludePrivate ? { excludePrivate: true } : {}) });
      if (!page || page.deleted_at || page.type !== HOUSEHOLD_TYPE) continue;
      const fm = page.frontmatter ?? {};
      if (fm[QUARANTINE_KEY] !== undefined || (opts.excludePrivate && isPrivacyPrivatePage(page))) continue;
      if (opts.allow && !opts.allow(fm, page.slug)) continue;
      const read = readHouseholdRecord({ slug: page.slug, source_id: c.source_id, title: page.title, frontmatter: fm, tags: (page as { tags?: string[] }).tags });
      if (!read.record || read.record.status === 'archived') continue;
      const a = assessHouseholdRecord(read.record, asOf);
      if (a.state !== 'overdue' && a.state !== 'at_risk') continue;
      const team = teamOf(fm);
      items.push({ ...a, audience: team ? 'team' : 'home', team });
      verified.push(read.record);
      stored.set(`${c.source_id}:${page.slug}`, fm);
    }
    const stale = opts.allow && verified.length ? new Set(await stalePlacements(engine, verified, stored)) : new Set<string>();
    const ranked = rankAssessments(items.filter(i => !stale.has(`${i.source_id}:${i.slug}`))) as AtRiskItem[];
    return { state: 'complete', items: ranked, counts: { overdue: ranked.filter(i => i.state === 'overdue').length, at_risk: ranked.filter(i => i.state === 'at_risk').length }, as_of: asOf, computed_at: set.computed_at };
  } catch { // capability-refusal-ok: any failed read, a refusal included, answers the typed incomplete marker (at_risk_read_failed), never an all-clear
    return { state: 'incomplete', code: 'at_risk_read_failed', as_of: asOf };
  }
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
  const lines = [`Needs you this week (at_risk, ${digest.as_of}): ${digest.counts.overdue} overdue, ${digest.counts.at_risk} at risk. Every action needs the user's yes.`];
  for (const i of shown) lines.push(`- [${i.state}] ${JSON.stringify(i.reason)} (${i.slug}${i.team ? `, team ${i.team}` : ''})`);
  if (total > shown.length) lines.push(`- and ${total - shown.length} more: call at_risk.`);
  return { text: lines.join('\n'), fallback: `at_risk: ${total} item${total === 1 ? '' : 's'} need you; call at_risk.` };
}

/**
 * context_pack's at_risk field for a pull caller: the same digest the session section reads, over the sources the
 * pack reads, under the caller's readers, private-page rule and trust floor.
 */
export async function atRiskForPack(ctx: OperationContext, sources: readonly string[] | null | undefined, eligibility: ReadEligibility, includePrivate: boolean) {
  const remote = ctx.remote !== false;
  const digest = await atRiskDigest(ctx.engine, {
    sourceIds: sources?.length ? sources : [ctx.sourceId ?? 'default'],
    allow: remote ? (fm, slug) => callerReadersAllow(fm, slug) : null,
    excludePrivate: remote ? await resolveExcludePrivatePages(ctx.engine, ctx.remote) : !includePrivate,
    eligibility,
  });
  const rendered = renderAtRiskSection(digest);
  return digest.state === 'complete'
    ? { state: digest.state, as_of: digest.as_of, counts: digest.counts, items: digest.items.slice(0, AT_RISK_SECTION_MAX_ITEMS), text: rendered?.text ?? '' }
    : { state: digest.state, code: digest.code, as_of: digest.as_of, text: rendered!.text };
}

/** The owner's at_risk block for a local session (hook section, OpenClaw lane), or null when it is off or nothing needs the owner. */
export async function atRiskOwnerSection(engine: BrainEngine, sourceId: string): Promise<{ text: string; fallback: string } | null> {
  if (!await atRiskSectionEnabled(engine)) return null;
  const eligibility = await proactiveEligibility({ engine }, 'context_pack');
  const digest = await atRiskDigest(engine, { sourceIds: [sourceId], allow: null, excludePrivate: true, eligibility });
  return renderAtRiskSection(digest);
}

/** Whether the session-start section is on (default on; `gbrain config set context.at_risk off` turns it off). */
export async function atRiskSectionEnabled(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  const value = (await engine.getConfig(AT_RISK_SECTION_KEY))?.trim().toLowerCase();
  return !(value && ['off', 'false', '0', 'no'].includes(value));
}
