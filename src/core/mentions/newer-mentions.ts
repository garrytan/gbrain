/**
 * The newest pages that mention an entity and are dated after the entity's
 * own page: the rows the `entity` verb returns in `referenced_by` (the same
 * referrer query, privacy filters and preview), cut to those newer than the
 * page, newest first. context_pack cards carry them, so a mail or note that
 * corrects what the page says is in front of the reader on the first call.
 *
 * Dates are `COALESCE(effective_date, updated_at)` on both sides, the date
 * `referenced_by` reports. Bounded by NEWER_MENTIONS_CAP rows and
 * NEWER_MENTIONS_CARD_CHARS rendered characters per card; the pack caps all
 * cards together at NEWER_MENTIONS_PACK_CHARS. On by default; the off switch
 * is `gbrain config set mentions.newer_on_cards false`.
 *
 * #5575: the referrer read applies the pack's eligibility and leaves
 * quarantined pages out unless an authorized include_quarantined asked; each
 * row carries its page's trust fields and renders its preview labeled (an
 * external or quarantined preview as a data envelope), like every other
 * proactive line.
 */

import type { packReads } from '../context/pack-read-ahead.ts';
import type { BrainEngine } from '../engine.ts';
import { readReferrerPage } from './referrers.ts';
import { renderTrustedInline, type TrustFields } from '../eligibility/labels.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { pageKey } from '../eligibility/activation.ts';
import type { EntityCard } from '../verbs/entity-card.ts';
import { NEWER_MENTIONS_HEADER } from '../context/pack-headings.ts';

export const NEWER_MENTIONS_CONFIG_KEY = 'mentions.newer_on_cards';
export const NEWER_MENTIONS_CAP = 8;
export const NEWER_MENTIONS_CARD_CHARS = 2000;
export const NEWER_MENTIONS_PACK_CHARS = 6000;
export { NEWER_MENTIONS_HEADER };

export interface NewerMention extends TrustFields {
  date: string;
  slug: string;
  title: string;
  /** The referrer preview `referenced_by` shows: page text, not evidence; fetch the page. */
  preview: string;
  quarantined?: true;
  /** F3: the page's own frontmatter `status`, only when set (`context_pack` only; never rendered in the text block). */
  page_status?: string;
}

export interface NewerMentions {
  /** The entity page's own date; every row is dated after it. */
  since: string;
  rows: NewerMention[];
  /** More pages dated after `since` mention the entity than the rows shown. */
  more: boolean;
}

export async function isNewerMentionsEnabled(engine: BrainEngine): Promise<boolean> {
  try {
    const v = await engine.getConfig(NEWER_MENTIONS_CONFIG_KEY);
    if (v === null || v === undefined) return true;
    return !['false', '0', 'off', 'no'].includes(String(v).trim().toLowerCase());
  } catch {
    return true;
  }
}

const day = (iso: string) => iso.slice(0, 10);

export const renderNewerMentionRow = (r: NewerMention): string =>
  `  - ${day(r.date)} \`${r.slug}\` "${r.title.replace(/\r\n|\r|\n/g, ' ')}": ${renderTrustedInline(r.preview,
    r.quarantined ? { trust_tier: 'external_untrusted', origin: 'quarantined' } : r)}`;

type MentionReadPolicy = { excludePrivate: boolean; keepVisibility: ('private' | 'world')[]; eligibility?: ReadEligibility; includeQuarantined?: boolean };

/**
 * Read one entity's newer mentions, null when there are none, 'failed' when the read fails. `excludePrivate` and
 * `keepVisibility` are the card's own policy, so a caller never sees a referrer the `entity` card would hide.
 */
async function readNewerMentions(engine: BrainEngine, sourceId: string, slug: string, opts: MentionReadPolicy): Promise<NewerMentions | null | 'failed'> {
  try {
    const [page] = await engine.executeRaw<{ d: string | null }>(
      `SELECT to_char(COALESCE(effective_date, updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS d
         FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [sourceId, slug]);
    const since = page?.d ?? null;
    const sinceMs = since ? Date.parse(since) : NaN;
    if (!since || !Number.isFinite(sinceMs)) return null;
    const { rows, truncated } = await readReferrerPage(engine, { slug, sourceId, referrerSources: [sourceId], excludePrivate: opts.excludePrivate,
      pack: null, keepVisibility: opts.keepVisibility, eligibility: opts.eligibility, includeQuarantined: opts.includeQuarantined }, { limit: NEWER_MENTIONS_CAP });
    const newer = rows.filter(r => r.date !== null && Date.parse(r.date) > sinceMs).map((r): NewerMention => ({ date: r.date!, slug: r.slug, title: r.title, preview: r.preview, trust_tier: r.trust_tier, origin: r.origin,
      ...(r.unconfirmed ? { unconfirmed: true as const } : {}), ...(r.quarantined ? { quarantined: true as const } : {}) }));
    return newer.length ? { since, rows: newer, more: truncated && newer.length === rows.length } : null;
  } catch {
    return 'failed';
  }
}

/** The mentions that fit `charBudget`, or null when not even the first does. */
function fitNewerMentions(read: NewerMentions, charBudget: number): NewerMentions | null {
  const budget = Math.min(charBudget, NEWER_MENTIONS_CARD_CHARS);
  let kept = 0;
  for (let used = 0; kept < read.rows.length; kept++) {
    used += renderNewerMentionRow(read.rows[kept]!).length + 1;
    if (used > budget) break;
  }
  return kept ? { ...read, rows: read.rows.slice(0, kept), more: kept < read.rows.length || read.more } : null;
}

/**
 * Reads a pack's newer mentions into `into` (keyed by the card's source and slug), card by card within
 * NEWER_MENTIONS_PACK_CHARS. `cost` prices a card's rendered mentions, `run` is the pack's own access wrapper and `reads` its reads.
 * 'incomplete' means a read failed or did not fit; 'deadline' means no time was left for the next card.
 */
export async function readPackMentions(engine: BrainEngine, cards: readonly EntityCard[], into: Map<string, NewerMentions>, opts: MentionReadPolicy & {
  deadlineAt: number | null; cost: (card: EntityCard) => number; run: <T>(read: () => Promise<T>) => Promise<T>; reads: ReturnType<typeof packReads>;
}): Promise<'complete' | 'incomplete' | 'deadline'> {
  const { deadlineAt, cost, run, reads, ...policy } = opts;
  const mentionsOf = ({ entity }: EntityCard) => [`mentions:${pageKey(entity)}`, () => run(() => readNewerMentions(engine, entity.source_id, entity.slug, policy))] as const;
  for (const card of cards) reads.ahead(...mentionsOf(card));
  let left = NEWER_MENTIONS_PACK_CHARS;
  let missed = false;
  for (const card of cards) {
    if (left <= 0) return 'incomplete';
    if (deadlineAt !== null && Date.now() >= deadlineAt) return 'deadline';
    const read = await reads.get(...mentionsOf(card));
    const m = read && read !== 'failed' ? fitNewerMentions(read, left) : null;
    if (read && !m) missed = true;
    if (!m) continue;
    into.set(pageKey(card.entity), m);
    left -= cost({ ...card, newer_mentions: m });
  }
  return missed ? 'incomplete' : 'complete';
}
