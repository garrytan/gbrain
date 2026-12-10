/**
 * #6764: what doctor `unlinked_facts` and `gbrain facts relink --conversation`
 * remember about a conversation page's unlinked derived rows, so the free
 * pass, then the paid fallback, then the manual route converge instead of
 * cycling. All of it lives in `fact_relink_attempts` (no new table):
 *
 * - Free outcome, per fact row (`outcome = conversation_unresolved`, `reason`
 *   the subject-inference miss). Only the reasons `RELINK_REASONS` memoizes
 *   (`ambiguous`, `unverified_match`: the user has to act) stay tried for
 *   good. Any other miss (`no_page`, `no_mention`, `withdrawn`) is re-armed
 *   by a page created in the source after the attempt, since a new entity page
 *   can resolve it for free; until then the paid fallback is next. Any miss,
 *   memoized or not, is re-armed when the row's page gains an authored link
 *   after the attempt (#10588), since its new hints can resolve it for free.
 * - Paid attempt, per page and content (`tier = paid_reextract`, `target_slug`
 *   the page, `reason` its `content_hash`, `fact_id` the page's completion
 *   outcome row): written whenever an extraction of the page completes,
 *   because the extractor already ran with entity hints and write-time
 *   inference on that content. While it matches the page's current content,
 *   rows still unresolved there are informational (link by hand); a content
 *   change re-arms the paid fallback.
 */
import type { BrainEngine } from '../engine.ts';
import { TERMINAL_AUDIT_SOURCE } from './audit-sources.ts';
import { CONVERSATION_UNRESOLVED, RELINK_REASONS } from './relink-reasons.ts';
import { AUTHORED_LINK_SOURCES } from './conversation-entity-hints.ts';

export const PAID_REEXTRACT = 'paid_reextract';

const REARMED = Object.entries(RELINK_REASONS).filter(([, r]) => !r.memoized).map(([code]) => `'${code}'`).join(', ');

const AUTHORED = [...AUTHORED_LINK_SOURCES].map(source => `'${source}'`).join(', ');

/**
 * SQL (fact alias `f`): the free relink already tried this row, no page created since has re-armed an unmemoized miss,
 * and (#10588) the row's page gained no authored link since, which hands the relink new hints for any miss.
 */
export const conversationTriedSql = `EXISTS (SELECT 1 FROM fact_relink_attempts a WHERE a.source_id = f.source_id AND a.fact_id = f.id
  AND a.outcome = '${CONVERSATION_UNRESOLVED}'
  AND NOT (a.reason IN (${REARMED}) AND EXISTS (SELECT 1 FROM pages np WHERE np.source_id = f.source_id AND np.deleted_at IS NULL AND np.created_at > a.attempted_at))
  AND NOT EXISTS (SELECT 1 FROM pages cp JOIN links l ON l.from_page_id = cp.id
    WHERE cp.source_id = f.source_id AND cp.slug = f.source_markdown_slug AND l.link_source IN (${AUTHORED}) AND l.created_at > a.attempted_at)
  AND NOT EXISTS (SELECT 1 FROM pages cp JOIN links l ON l.origin_page_id = cp.id
    WHERE cp.source_id = f.source_id AND cp.slug = f.source_markdown_slug AND l.link_source = 'frontmatter' AND l.created_at > a.attempted_at))`;

/** SQL (fact alias `f`): an extraction of this row's page completed on the page's current content and effective date. */
export const conversationPaidSql = `EXISTS (SELECT 1 FROM fact_relink_attempts pa JOIN pages pp ON pp.source_id = pa.source_id AND pp.slug = pa.target_slug AND pp.deleted_at IS NULL
  LEFT JOIN facts tf ON tf.source_id = pa.source_id AND tf.id = pa.fact_id AND tf.source = '${TERMINAL_AUDIT_SOURCE}'
  WHERE pa.source_id = f.source_id AND pa.tier = '${PAID_REEXTRACT}' AND pa.target_slug = f.source_markdown_slug AND pa.reason = COALESCE(pp.content_hash, '')
    AND (tf.source_session IS NULL
      OR LEFT(tf.source_session, length('${TERMINAL_AUDIT_SOURCE}:' || pp.slug || ':page-')) <> '${TERMINAL_AUDIT_SOURCE}:' || pp.slug || ':page-'
      OR COALESCE(pp.content_hash, '') = ''
      OR tf.source_session = '${TERMINAL_AUDIT_SOURCE}:' || pp.slug || ':page-' || pp.content_hash || '-' || COALESCE(to_char(pp.effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'none')))`;

function inlineTerminalVersion(slug: string, sourceSession: string | null): { hash: string; effectiveDate: string } | null {
  const prefix = `${TERMINAL_AUDIT_SOURCE}:${slug}:page-`;
  if (!sourceSession?.startsWith(prefix)) return null;
  const match = /^(.*)-(\d{4}-\d{2}-\d{2}|none)$/.exec(sourceSession.slice(prefix.length));
  return match ? { hash: match[1]!, effectiveDate: match[2]! } : null;
}

/** After a page's extraction completes: its paid-attempt memo for the content version that completed (replacing older ones). */
export async function recordReextractMemo(db: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const [table] = await db.executeRaw<{ t: string | null }>(`SELECT to_regclass('fact_relink_attempts')::text AS t`);
  if (!table?.t) return;
  const [outcome] = await db.executeRaw<{ id: number | string; hash: string; effective_date: Date | string | null; source_session: string | null }>(
    `SELECT f.id, f.source_session, COALESCE(p.content_hash, '') AS hash, p.effective_date FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source = $3 AND f.expired_at IS NULL ORDER BY f.id DESC LIMIT 1`, [sourceId, slug, TERMINAL_AUDIT_SOURCE]);
  if (!outcome) return;
  const terminal = inlineTerminalVersion(slug, outcome.source_session);
  const currentEffectiveDate = outcome.effective_date ? new Date(outcome.effective_date).toISOString().slice(0, 10) : 'none';
  await db.executeRaw(`DELETE FROM fact_relink_attempts WHERE source_id = $1 AND tier = $2 AND target_slug = $3`, [sourceId, PAID_REEXTRACT, slug]);
  if (terminal && outcome.hash && terminal.effectiveDate !== currentEffectiveDate) return;
  const memoHash = outcome.hash && terminal !== null ? terminal.hash : outcome.hash;
  await db.executeRaw(`INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
    VALUES ($1, $2, $3, $4, $3, NULL, $5, NULL, now())
    ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, tier = EXCLUDED.tier, target_slug = EXCLUDED.target_slug, attempted_at = EXCLUDED.attempted_at`,
  [sourceId, Number(outcome.id), PAID_REEXTRACT, memoHash, slug]);
}
