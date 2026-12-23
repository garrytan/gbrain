/**
 * Purge mode of the import overlay: fence rows whose claim matches a purge
 * tombstone (fact_purges, take_purges) are dropped from incoming Markdown,
 * not struck, before hashing, chunking and projection. A stale file, a
 * re-sync or a revert to an older body therefore cannot bring a purged claim
 * back into canonical text, chunks, facts or takes. Only the purged rows' own
 * lines change: purge rewrites saved versions too, so a note, a custom column
 * or an unusual cell lost here could never be restored (#13031). Malformed
 * fences are left for the withdrawal path's diagnostics (it refuses a purged
 * claim inside one).
 */

import type { BrainEngine } from '../engine.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { editTableRows } from '../fence-shared.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END, parseTakesFence, renderReservationRow } from '../takes-fence.ts';
import { opError } from '../ops/contract.ts';
import { contentHash } from '../utils.ts';
import { dropFactsFenceRows, withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';

/** True when the source has any fact or take purge tombstone (one indexed probe). */
function sourceHasPurges(engine: BrainEngine, sourceId: string): Promise<{ facts: boolean; takes: boolean }> {
  return engine.readSourcePurgeFlags(sourceId);
}

type FenceFactRow = { rowNum: number; claim: string; visibility: string };

/**
 * The fence rows a fact tombstone names: same visibility and fingerprint, subject '*' or `subject` (without a subject,
 * any subject's tombstone applies). One statement per bounded batch on an engine with raw SQL; an engine without it (Rust) answers a
 * page's rows with one typed `isFactPurged` probe each, the same predicate with the subject bound, from its fact purge
 * ledger. The Rust engine has no subjectless caller to serve, so that case keeps the statement.
 */
async function purgedFenceRows(engine: BrainEngine, sourceId: string, facts: readonly FenceFactRow[], subject: string | undefined): Promise<Set<number>> {
  const drop = new Set<number>();
  if (subject !== undefined && engine.capabilities?.has('raw_sql') === false) {
    for (const f of facts) if (await engine.isFactPurged(sourceId, f.visibility, f.claim, subject)) drop.add(f.rowNum);
    return drop;
  }
  for (const batch of withdrawalMatchBatches(facts.map(f => ({ row_num: f.rowNum, claim: f.claim, visibility: f.visibility })))) {
    const rows = await engine.executeRaw<{ row_num: number }>(`WITH incoming AS MATERIALIZED (
      SELECT i.row_num, i.visibility, gbrain_fact_fingerprint(i.claim) AS fp
      FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer, claim text, visibility text))
    SELECT DISTINCT incoming.row_num FROM incoming JOIN fact_purges p ON p.source_id=$1
      AND p.visibility=incoming.visibility AND p.fact_hash=incoming.fp
      AND ($3::text IS NULL OR p.subject='*' OR p.subject=$3::text)`,
    [sourceId, JSON.stringify(batch), subject ?? null]);
    for (const row of rows) drop.add(Number(row.row_num));
  }
  return drop;
}

/** Drop every fence row naming a purged claim. `subject` is the page slug; without it every subject's tombstone applies. */
export async function dropPurgedFenceRows(engine: BrainEngine, sourceId: string, body: string, subject?: string): Promise<string> {
  const hasFacts = body.includes('gbrain:facts:begin'), hasTakes = body.includes(TAKES_FENCE_BEGIN);
  if (!hasFacts && !hasTakes) return body;
  const purges = await sourceHasPurges(engine, sourceId);
  if (hasFacts && purges.facts) {
    for (const block of withdrawalFenceBlocks(body).reverse()) {
      if (block.parsed.warnings.length || !block.parsed.facts.length) continue;
      const drop = await purgedFenceRows(engine, sourceId, block.parsed.facts, subject);
      if (!drop.size) continue;
      body = body.slice(0, block.start) + dropFactsFenceRows(body.slice(block.start, block.end), drop) + body.slice(block.end);
    }
  }
  if (hasTakes && purges.takes) {
    const parsed = parseTakesFence(body);
    if (parsed.warnings.length || !parsed.takes.length) return body;
    const rows = await engine.listPurgedTakeRows(sourceId, parsed.takes.map(t => ({ row_num: t.rowNum, claim: t.claim })), subject ?? null);
    if (!rows.length) return body;
    const drop = new Set(rows);
    const { beginIdx, endIdx } = locateOutsideCode(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
    if (beginIdx === -1 || endIdx === -1) return body;
    const start = beginIdx + TAKES_FENCE_BEGIN.length;
    body = body.slice(0, start) + editTableRows(body.slice(start, endIdx), drop, () => 0, renderReservationRow) + body.slice(endIdx);
  }
  return body;
}

/** Pure: drop fact fence rows by row number in every complete fence block (used by purge on stored bodies). */
export function dropFactFenceRowsByNumber(body: string, keep: (row: { rowNum: number; claim: string; visibility: string }) => boolean): string {
  if (!body.includes('gbrain:facts:begin')) return body;
  for (const block of withdrawalFenceBlocks(body).reverse()) {
    if (block.parsed.warnings.length) continue;
    const drop = new Set(block.parsed.facts.filter(f => !keep({ rowNum: f.rowNum, claim: f.claim, visibility: f.visibility })).map(f => f.rowNum));
    if (drop.size) body = body.slice(0, block.start) + dropFactsFenceRows(body.slice(block.start, block.end), drop) + body.slice(block.end);
  }
  return body;
}

/**
 * Refuse a page that is saved as it came in under a page purge, when the overlay dropped rows of it: the pages guard only
 * sees the hash without those rows, and the purge computed that one with the page's own frontmatter, not with the file's.
 */
export async function refusePurgedIncoming(engine: BrainEngine, sourceId: string, incoming: Parameters<typeof contentHash>[0], overlaidHash: string): Promise<void> {
  const hash = contentHash(incoming);
  if (hash === overlaidHash || engine.capabilities?.has('raw_sql') === false) return;
  if ((await engine.executeRaw('SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=$2', [sourceId, hash])).length) {
    throw opError('purged_content', 'purged_content: this page was purged from this source and cannot be saved again',
      'Purged content stays out of the brain. Only the owner can let it back in, with gbrain pages unpurge.');
  }
}
