/**
 * Purge mode of the import overlay: fence rows whose claim matches a purge
 * tombstone (fact_purges, take_purges) are dropped from incoming Markdown,
 * not struck, before hashing, chunking and projection. A stale file, a
 * re-sync or a revert to an older body therefore cannot bring a purged claim
 * back into canonical text, chunks, facts or takes. Malformed fences are left
 * for the withdrawal path's diagnostics (it refuses a purged claim inside one).
 */

import type { BrainEngine } from '../engine.ts';
import {
  FACTS_FENCE_BEGIN,
  FACTS_FENCE_END,
  HOLDING_FACTS_COLUMNS,
  factsHeaderLayout,
  factsRowProblem,
  renderFactsTable,
  type FactsFenceColumn,
} from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { escapeFenceCell, fenceRewriteWarnings, isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import {
  TAKES_FENCE_BEGIN,
  TAKES_FENCE_END,
  TAKE_RESERVATION_CLAIM,
  TAKE_RESERVATION_SOURCE,
  parseTakesFence,
  renderTakesFence,
} from '../takes-fence.ts';
import { withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';

/**
 * Surgically drop only the physical lines matching `dropRowNums` from a facts
 * fence block that carries lossy/unpreserved content (`rewriteWarnings`), so
 * purged claims are stripped without deleting non-table notes or surviving rows.
 */
function dropFactsBlockRowsPreservingLines(blockText: string, dropRowNums: ReadonlySet<number>): string {
  const inner = blockText.slice(FACTS_FENCE_BEGIN.length, blockText.length - FACTS_FENCE_END.length);
  const lines = inner.split('\n');
  let sawHeader = false;
  let layout: FactsFenceColumn[] = [];
  let named = 0;
  let rowNumCol = 0;
  const kept: string[] = [];
  for (const line of lines) {
    if (!line.trim()) { kept.push(line); continue; }
    const cells = parseRowCells(line);
    if (!cells) { kept.push(line); continue; }
    if (!sawHeader) {
      const lower = cells.map(c => c.toLowerCase());
      if (lower.includes('claim') && lower.includes('kind')) {
        sawHeader = true;
        const header = factsHeaderLayout(cells, HOLDING_FACTS_COLUMNS);
        if (!('problem' in header)) {
          ({ layout, named } = header);
          rowNumCol = layout.indexOf('#');
        }
      }
      kept.push(line);
      continue;
    }
    if (isSeparatorRow(cells) || !layout.length || factsRowProblem(layout, named, cells)) {
      kept.push(line);
      continue;
    }
    const rowNum = parseInt(cells[rowNumCol] ?? '', 10);
    if (Number.isFinite(rowNum) && dropRowNums.has(rowNum)) continue;
    kept.push(line);
  }
  return FACTS_FENCE_BEGIN + kept.join('\n') + FACTS_FENCE_END;
}

/**
 * Surgically replace only the physical lines matching `dropRowNums` with
 * reservation rows inside a takes fence block carrying lossy/unpreserved
 * content (`rewriteWarnings`), stripping purged claims while preserving
 * non-table notes, custom columns, and surviving rows verbatim.
 */
function replaceTakesBlockRowsWithReservations(blockText: string, dropRowNums: ReadonlySet<number>): string {
  const inner = blockText.slice(TAKES_FENCE_BEGIN.length, blockText.length - TAKES_FENCE_END.length);
  const lines = inner.split('\n');
  let sawHeader = false;
  let widenedHeader = false;
  let widenedSeparator = false;
  let headerWidth = 7;
  const kept: string[] = [];
  for (const line of lines) {
    if (!line.trim()) { kept.push(line); continue; }
    const cells = parseRowCells(line);
    if (!cells) { kept.push(line); continue; }
    if (!sawHeader) {
      const lower = cells.map(c => c.toLowerCase());
      if (lower.includes('claim') && lower.includes('kind')) {
        sawHeader = true;
        headerWidth = cells.length;
        if (dropRowNums.size > 0 && headerWidth === 6) {
          const cr = line.endsWith('\r') ? '\r' : '';
          headerWidth = 7;
          widenedHeader = true;
          kept.push(`| ${[...cells.map(c => escapeFenceCell(c)), 'source'].join(' | ')} |${cr}`);
          continue;
        }
      }
      kept.push(line);
      continue;
    }
    if (isSeparatorRow(cells)) {
      if (widenedHeader && !widenedSeparator) {
        widenedSeparator = true;
        const cr = line.endsWith('\r') ? '\r' : '';
        kept.push(`| ${[...cells, '---'].join(' | ')} |${cr}`);
      } else {
        kept.push(line);
      }
      continue;
    }
    if (cells.length < 6) { kept.push(line); continue; }
    const rowNum = parseInt(cells[0] ?? '', 10);
    if (Number.isFinite(rowNum) && dropRowNums.has(rowNum)) {
      const cr = line.endsWith('\r') ? '\r' : '';
      const extra = Math.max(0, headerWidth - 7);
      const pad = extra > 0 ? '  |'.repeat(extra) : '';
      kept.push(`| ${rowNum} | ~~${TAKE_RESERVATION_CLAIM}~~ | take | world | 0.0 |  | ${TAKE_RESERVATION_SOURCE} |${pad}${cr}`);
      continue;
    }
    kept.push(line);
  }
  return TAKES_FENCE_BEGIN + kept.join('\n') + TAKES_FENCE_END;
}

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
      const replacement = fenceRewriteWarnings(block.parsed).length
        ? dropFactsBlockRowsPreservingLines(body.slice(block.start, block.end), drop)
        : renderFactsTable(block.parsed.facts.filter(f => !drop.has(f.rowNum)));
      body = body.slice(0, block.start) + replacement + body.slice(block.end);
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
    const endPos = endIdx + TAKES_FENCE_END.length;
    const replacement = fenceRewriteWarnings(parsed).length
      ? replaceTakesBlockRowsWithReservations(body.slice(beginIdx, endPos), drop)
      : renderTakesFence(parsed.takes.filter(t => !drop.has(t.rowNum)), [...parsed.reservedRowNums, ...drop]);
    body = body.slice(0, beginIdx) + replacement + body.slice(endPos);
  }
  return body;
}

/** Pure: drop fact fence rows by row number in every complete fence block (used by purge on stored bodies). */
export function dropFactFenceRowsByNumber(body: string, keep: (row: { rowNum: number; claim: string; visibility: string }) => boolean): string {
  if (!body.includes('gbrain:facts:begin')) return body;
  for (const block of withdrawalFenceBlocks(body).reverse()) {
    if (block.parsed.warnings.length) continue;
    const drop = new Set<number>();
    const kept = block.parsed.facts.filter(f => {
      const ok = keep({ rowNum: f.rowNum, claim: f.claim, visibility: f.visibility });
      if (!ok) drop.add(f.rowNum);
      return ok;
    });
    if (drop.size) {
      const replacement = fenceRewriteWarnings(block.parsed).length
        ? dropFactsBlockRowsPreservingLines(body.slice(block.start, block.end), drop)
        : renderFactsTable(kept);
      body = body.slice(0, block.start) + replacement + body.slice(block.end);
    }
  }
  return body;
}
