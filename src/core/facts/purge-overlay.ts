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
import { dropFactsFenceRows, withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';
import { unbackedEntitySql } from './withdrawal-schema.ts';

/** True when the source has any fact or take purge tombstone (one indexed probe). */
function sourceHasPurges(engine: BrainEngine, sourceId: string): Promise<{ facts: boolean; takes: boolean }> {
  return engine.readSourcePurgeFlags(sourceId);
}

type FenceFactRow = { rowNum: number; claim: string; visibility: string; entity?: string };

/**
 * The fence rows a fact tombstone names: same visibility and fingerprint, subject '*', `subject` or the entity the row names
 * (without a subject, or for a name without a page, any subject's tombstone applies, as where facts are saved). One statement per bounded batch on an engine with raw SQL; an engine without it answers a page's
 * rows with typed `isFactPurged` probes, the same predicate with the subject bound, from its fact purge ledger.
 */
async function purgedFenceRows(engine: BrainEngine, sourceId: string, facts: readonly FenceFactRow[], subject: string | undefined): Promise<Set<number>> {
  const drop = new Set<number>();
  if (subject !== undefined && engine.capabilities?.has('raw_sql') === false) {
    for (const f of facts) if (await engine.isFactPurged(sourceId, f.visibility, f.claim, subject) || f.entity && await engine.isFactPurged(sourceId, f.visibility, f.claim, f.entity)) drop.add(f.rowNum);
    return drop;
  }
  for (const batch of withdrawalMatchBatches(facts.map(f => ({ row_num: f.rowNum, claim: f.claim, visibility: f.visibility, entity: f.entity ?? null })))) {
    const rows = await engine.executeRaw<{ row_num: number }>(`WITH incoming AS MATERIALIZED (
      SELECT i.row_num, i.visibility, i.entity AS entity_slug, gbrain_fact_fingerprint(i.claim) AS fp
      FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer, claim text, visibility text, entity text))
    SELECT DISTINCT incoming.row_num FROM incoming JOIN fact_purges p ON p.source_id=$1
      AND p.visibility=incoming.visibility AND p.fact_hash=incoming.fp
      AND ($3::text IS NULL OR p.subject='*' OR p.subject=$3::text OR p.subject=incoming.entity_slug OR ${unbackedEntitySql('incoming', '$1')})`,
    [sourceId, JSON.stringify(batch), subject ?? null]);
    for (const row of rows) drop.add(Number(row.row_num));
  }
  return drop;
}

/** The row numbers a purge left out of incoming Markdown. Never the claims: a write receipt is stored, and would keep them. */
export interface PurgedRows { facts: number[]; takes: number[] }

/**
 * Drop every fence row naming a purged claim. `subject` is the page slug; without it every subject's tombstone applies.
 * `left` collects the numbers of the rows dropped.
 */
export async function dropPurgedFenceRows(engine: BrainEngine, sourceId: string, body: string, subject?: string, left?: PurgedRows): Promise<string> {
  const hasFacts = body.includes('gbrain:facts:begin'), hasTakes = body.includes(TAKES_FENCE_BEGIN);
  if (!hasFacts && !hasTakes) return body;
  const purges = await sourceHasPurges(engine, sourceId);
  if (hasFacts && purges.facts) {
    for (const block of withdrawalFenceBlocks(body).reverse()) {
      if (block.parsed.warnings.length || !block.parsed.facts.length) continue;
      const drop = await purgedFenceRows(engine, sourceId, block.parsed.facts, subject);
      if (!drop.size) continue;
      left?.facts.push(...drop);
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
    left?.takes.push(...drop);
    const start = beginIdx + TAKES_FENCE_BEGIN.length;
    body = body.slice(0, start) + editTableRows(body.slice(start, endIdx), drop, () => 0, renderReservationRow) + body.slice(endIdx);
  }
  return body;
}

/**
 * The purged rows numbered as the writer sent them: a save renumbers a table when it joins two or puts stored rows back.
 * A table the save had to repair may not read the same as sent; then the numbers `saved` holds stay.
 */
export async function purgedRowsAsSent(engine: BrainEngine, sourceId: string, slug: string, sent: readonly string[], saved: PurgedRows): Promise<PurgedRows> {
  const left: PurgedRows = { facts: [], takes: [] };
  for (const text of sent) await dropPurgedFenceRows(engine, sourceId, text, slug, left);
  return { facts: left.facts.length === saved.facts.length ? left.facts : saved.facts, takes: left.takes.length === saved.takes.length ? left.takes : saved.takes };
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
