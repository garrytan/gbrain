/**
 * Passages that have waited more than two days for their vector, and why (doctor `embeddings`).
 *
 * The backlog counters leave out what no run may embed (engine-sql/chunks.ts staleChunkWhere), so a page held for
 * approval, at its spend cap or marked `embed_skip` once read as "100% coverage, 0 missing". This reads every live
 * passage without a vector in the active column by `embedding_pending_since` and gives each page one reason, the first
 * that applies. `needsRepair` reasons should have ended by themselves; the others are the owner's choice or limit and
 * are only told (doctor `partial_embedding` warns on holds and caps, with the approve command).
 */
import type { BrainEngine } from './engine.ts';
import { EMBED_SKIP_KEY } from './embed-skip.ts';
import { outdatedSizeMarkSql, readReleaseAsk } from './embedding-release.ts';
import { effectiveBytesBlock } from './import-screen.ts';
import { AMOUNT_HOLD_REASONS, RELEASABLE_HOLD_REASONS } from './page-embedding-budget.ts';
import { budgetRowAppliesFilter } from './page-size-policy.ts';
import { embeddingWriteTarget } from './page-state/projections.ts';
import { QUARANTINE_FILTER_FRAGMENT } from './quarantine.ts';
import { quoteIdentifier } from './search/embedding-column.ts';
import { chunkGenerationFilter } from './search/safe-chunks.ts';

export const EMBEDDING_WAIT_DAYS = 2;

export interface WaitingReason { reason: string; passages: number; pages: number; oldest: string; needs_repair: boolean; why: string }
export interface WaitingPassages { passages: number; pages: number; oldest: string; reasons: WaitingReason[]; needs_repair: boolean; needs_approval: boolean }

const WHY: Record<string, string> = {
  outdated_size_mark: 'an old size mark (embed_skip) from an earlier gbrain; the next gbrain embed --stale takes it off, and gbrain reindex --oversized names a page it cannot save',
  archived_source: 'their source is archived',
  over_size_limit: 'the page is larger than content_sanity.bytes_block',
  embed_skip: 'the page is marked embed_skip',
  capped: 'the page reached its spend cap (embed.max_usd_per_page)',
  'held:call_import': 'an imported call waits for your approval',
  'held:paid_calls_off': 'saved by a client in mcp.paid_calls_off',
  ...Object.fromEntries(AMOUNT_HOLD_REASONS.map(reason => [`held:paid_calls_off:${reason}`, 'saved by a client in mcp.paid_calls_off while it waited for your approval'])),
  rebuild_pending: 'the page changed and its passages are not rebuilt yet',
  not_reached: 'no embed run has reached them, or the provider refused them',
};
const RELEASABLE = RELEASABLE_HOLD_REASONS.map(reason => `held:${reason}`);
const NEEDS_REPAIR = ['outdated_size_mark', 'rebuild_pending'];

/** Null when nothing waits that long. */
export async function readWaitingPassages(engine: BrainEngine, days = EMBEDDING_WAIT_DAYS): Promise<WaitingPassages | null> {
  const column = `cc.${quoteIdentifier((await embeddingWriteTarget(engine)).column.name)}`;
  const block = await effectiveBytesBlock(engine);
  const skip = `COALESCE(p.frontmatter, '{}'::jsonb) ? '${EMBED_SKIP_KEY}'`;
  const rows = await engine.executeRaw<{ reason: string; passages: number; pages: number; oldest: Date | string }>(`WITH pending AS (
      SELECT cc.page_id, count(*) AS passages, min(cc.embedding_pending_since) AS oldest FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE ${column} IS NULL AND cc.embedding_pending_since < now() - make_interval(days => $2::int) AND p.deleted_at IS NULL AND ${chunkGenerationFilter('p', 'cc')}
      GROUP BY cc.page_id)
    SELECT w.reason, sum(w.passages)::int AS passages, count(*)::int AS pages, min(w.oldest) AS oldest FROM (
      SELECT pending.passages, pending.oldest, CASE
          WHEN s.archived THEN 'archived_source'
          WHEN ${outdatedSizeMarkSql('p', '$1')} THEN 'outdated_size_mark'
          WHEN ${skip} AND p.frontmatter->'${EMBED_SKIP_KEY}'->>'reason' = 'oversized' THEN 'over_size_limit'
          WHEN ${skip} THEN 'embed_skip'
          WHEN ${budgetRowAppliesFilter('b', 'p')} THEN CASE WHEN b.state = 'capped' THEN 'capped' ELSE 'held:' || COALESCE(b.reason, 'awaiting_approval') END
          WHEN p.text_projection_revision IS DISTINCT FROM p.knowledge_revision THEN 'rebuild_pending'
          ELSE 'not_reached' END AS reason
      FROM pending JOIN pages p ON p.id = pending.page_id JOIN sources s ON s.id = p.source_id LEFT JOIN page_embedding_budget b ON b.page_id = p.id
      WHERE ${QUARANTINE_FILTER_FRAGMENT}) w
    GROUP BY 1 ORDER BY 2 DESC, 1`, [block, days]);
  if (!rows.length) return null;
  const ask = await readReleaseAsk(engine);
  const reasons = rows.map(row => ({ reason: row.reason, passages: Number(row.passages), pages: Number(row.pages), oldest: new Date(row.oldest).toISOString(),
    needs_repair: NEEDS_REPAIR.includes(row.reason),
    why: RELEASABLE.includes(row.reason)
      ? ask ? 'held for your approval: embedding what waited costs more than gbrain spends without asking' : 'held by an earlier gbrain or by the conversation archive; the next gbrain embed --stale opens them, or asks'
      : WHY[row.reason] ?? `held for your approval (${row.reason.replace(/^held:/, '')})` }));
  const sum = (key: 'passages' | 'pages') => reasons.reduce((total, reason) => total + reason[key], 0);
  return { passages: sum('passages'), pages: sum('pages'), oldest: reasons.map(reason => reason.oldest).sort()[0]!, reasons,
    needs_repair: reasons.some(reason => reason.needs_repair), needs_approval: !!ask && reasons.some(reason => RELEASABLE.includes(reason.reason)) };
}

/** One sentence for doctor. */
export function waitingPassagesLine(waiting: WaitingPassages): string {
  return `${waiting.passages} passage(s) on ${waiting.pages} page(s) have waited more than ${EMBEDDING_WAIT_DAYS} days for their vector, the oldest since ${waiting.oldest.slice(0, 10)}, `
    + `and are found by their words only: ${waiting.reasons.map(reason => `${reason.passages} on ${reason.pages} page(s): ${reason.why}`).join('; ')}.`;
}
