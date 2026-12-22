import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { parseAllFactsFencesFor, parseFactsFenceFor, hasRepeatedFactsFenceMarker, renderFactsTable, restoreHiddenFactRows, settleRepeatedHiddenRows, factsGapWarning, replaceOrInsertFactsFence } from './facts-fence.ts';
import { fenceRewriteWarnings } from './fence-shared.ts';
import { loadFenceChunkOverlay } from './eligibility/fence-overlay.ts';
import { fenceBody } from './page-body/page-shape.ts';
import { fenceOperationError, targetFenceRefusal } from './fence-repair/refusal.ts';
import { isInt4RowRef } from './facts/supersede-resolve.ts';

/**
 * #2044 / #4548: row-level, visibility-aware fence merge for one page
 * column on the remote write-back boundary. Restores non-'world' fence
 * rows that are missing from the incoming body (a remote get_page/fetch
 * stripped them before the caller ever saw them, so their absence is not
 * an intentional delete). World-visible rows are never restored — the
 * caller saw those in full, so an edit/deletion is honored as written.
 * See restoreHiddenFactRows() in facts-fence.ts for the merge rules
 * (stable rowNums, collision renumbering, idempotence, warnings gate).
 *
 * Returns the (possibly merged) body. Emits console.warn for the two
 * surfaced conditions: a caller-authored row renumbered off a hidden
 * rowNum, and the residual malformed-fence case where the merge could not
 * run and hidden rows are genuinely dropped (factsGapWarning).
 */
function mergeHiddenFactRowsIntoBody(
  slug: string,
  sourceId: string,
  section: 'body' | 'timeline',
  incomingBody: string,
  existingBody: string | null | undefined,
  repeated: boolean,
  held?: ReadonlySet<number>,
  kept?: { count: number; renumbered: number },
  rowCounter?: { max: number },
  legacyPage = false,
  extraReferenced?: ReadonlySet<number>,
  ownerRemoteWriter = false,
  existingDeleted = false,
): string {
  if (!existingBody) return incomingBody;
  const incomingFacts = parseFactsFenceFor(incomingBody, { slug });
  const existingFacts = parseAllFactsFencesFor(existingBody, { slug });
  const location = { fence: 'facts' as const, section, rows: [], columns: [], line: null };
  if (repeated) {
    if (fenceRewriteWarnings(existingFacts).length) throw targetFenceRefusal({ ...location, reason: 'repeated_marker' }, slug, sourceId);
    if (fenceRewriteWarnings(incomingFacts).length || hasRepeatedFactsFenceMarker(incomingBody)) {
      throw fenceOperationError({ ...location, reason: fenceRewriteWarnings(incomingFacts).length ? 'unparseable' : 'repeated_marker' }, slug, sourceId);
    }
    const settled = settleRepeatedHiddenRows(incomingFacts.facts, existingFacts.facts, { held, minNextRowNum: rowCounter?.max, edits: true, extraReferenced });
    if ('refused' in settled || (settled.moved > 0 && !isInt4RowRef(settled.max))) {
      throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
    }
    existingFacts.facts = settled.facts;
    if (rowCounter) rowCounter.max = settled.max;
  } else if (legacyPage) {
    if (fenceRewriteWarnings(existingFacts).length) throw targetFenceRefusal({ ...location, reason: 'unparseable' }, slug, sourceId);
    if ((incomingFacts.rewriteWarnings?.length ?? 0) > 0
      || (incomingFacts.warnings.length > 0 && existingFacts.facts.some(f => f.visibility !== 'world' || held?.has(f.rowNum)))) {
      throw fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId);
    }
    for (const f of existingFacts.facts) {
      if (f.visibility !== 'world' && incomingFacts.facts.some(c => c.rowNum === f.rowNum && c.claim === f.claim && c.visibility === 'world')) {
        throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
      }
    }
  } else if (existingFacts.warnings.length === 0 && incomingFacts.warnings.length === 0) {
    const incomingLossy = (incomingFacts.rewriteWarnings?.length ?? 0) > 0;
    const existingLossy = (existingFacts.rewriteWarnings?.length ?? 0) > 0;
    if (!ownerRemoteWriter) {
      if (incomingLossy) throw fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId);
      if (existingLossy && !existingDeleted) throw targetFenceRefusal({ ...location, reason: 'target_fence_malformed' }, slug, sourceId);
    } else if (incomingLossy) {
      const incomingByRowNum = new Map(incomingFacts.facts.map((f) => [f.rowNum, f]));
      const needsRestore = existingFacts.facts.some((h) => {
        if (h.visibility === 'world' && !held?.has(h.rowNum)) return false;
        const inc = incomingByRowNum.get(h.rowNum);
        return !inc || inc.claim !== h.claim || h.visibility === 'world';
      });
      if (needsRestore) throw fenceOperationError({ ...location, reason: 'unparseable' }, slug, sourceId);
      return incomingBody;
    }
  }
  const existingForRestore = (ownerRemoteWriter || existingDeleted) && existingFacts.warnings.length === 0
    && (existingFacts.rewriteWarnings?.length ?? 0) > 0 && (incomingFacts.rewriteWarnings?.length ?? 0) === 0
    ? { facts: existingFacts.facts, warnings: existingFacts.warnings }
    : existingFacts;
  const merge = restoreHiddenFactRows(incomingFacts, existingForRestore, held, rowCounter?.max ?? 0);
  if (merge && merge.renumbered.some(r => !isInt4RowRef(r.to))) {
    throw targetFenceRefusal({ ...location, reason: 'row_collision' }, slug, sourceId);
  }
  if (merge && rowCounter) {
    for (const r of merge.merged) if (r.rowNum > rowCounter.max) rowCounter.max = r.rowNum;
  }
  if (merge) {
    if (kept) {
      const active = merge.restored.filter(f => f.visibility !== 'world' && f.active);
      kept.count += active.length;
      kept.renumbered += merge.renumbered.filter(r => active.some(f => f.rowNum === r.from)).length;
    }
    if (merge.renumbered.length > 0) {
      console.warn(
        `[gbrain] #2044 merge on ${slug}: ${merge.renumbered.length} incoming fact row(s) reused ` +
        `row number(s) belonging to privacy-hidden row(s) and were renumbered ` +
        `(${merge.renumbered.map((r) => `#${r.from}->#${r.to}`).join(', ')}); ` +
        `the hidden row(s) keep their original numbers.`,
      );
    }
    // Shared #4756 placement rule (the column is already split at the
    // sentinel here, so this is dedup, not a behaviour change for the importer).
    return replaceOrInsertFactsFence(incomingBody, renderFactsTable(merge.merged));
  }
  const gapWarning = factsGapWarning(slug, incomingFacts, existingFacts, false);
  if (gapWarning) console.warn(gapWarning);
  return incomingBody;
}

/**
 * The remote write-back merge of both page columns against the stored page (mergeHiddenFactRowsIntoBody), in place. With
 * `restoreHeld` (GST-2891: the writer's fact reads were world-only) the world rows held from it are restored too.
 * Returns the private rows kept as stored (left out or reworded) and the reworded rows renumbered beside them (GST-3064).
 */
export async function mergeHiddenFactRows(engine: BrainEngine, slug: string, parsed: { compiled_truth: string; timeline: string }, existing: Page,
  restoreHeld?: boolean, ownerRemoteWriter = false): Promise<{ count: number; renumbered: number }> {
  const kept = { count: 0, renumbered: 0 };
  const existingDeleted = existing.deleted_at != null;
  const stored = fenceBody(existing);
  const held = restoreHeld ? (await loadFenceChunkOverlay(engine, { sourceId: existing.source_id, slug, ...stored }, { hideHeld: true }))?.held : undefined;
  const columns = ['compiled_truth', 'timeline'] as const;
  const repeatedCols = columns.map(column => hasRepeatedFactsFenceMarker(stored[column]));
  const legacy = repeatedCols.some(Boolean);
  const rowCounter = legacy ? { max: 0 } : undefined;
  const pageReferenced = legacy ? new Set<number>() : undefined;
  if (rowCounter) {
    for (const column of columns) {
      for (const f of parseAllFactsFencesFor(stored[column], { slug }).facts) {
        rowCounter.max = Math.max(rowCounter.max, f.rowNum);
        if (f.supersededBy != null) pageReferenced!.add(f.supersededBy);
      }
      for (const f of parseFactsFenceFor(parsed[column], { slug }).facts) {
        rowCounter.max = Math.max(rowCounter.max, f.rowNum);
        if (f.supersededBy != null) pageReferenced!.add(f.supersededBy);
      }
    }
  }
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i]!;
    parsed[column] = mergeHiddenFactRowsIntoBody(slug, existing.source_id, column === 'timeline' ? 'timeline' : 'body',
      parsed[column], stored[column], repeatedCols[i]!, held, kept, rowCounter, legacy, pageReferenced, ownerRemoteWriter, existingDeleted);
  }
  if (legacy) {
    const seenRowNums = new Set<number>();
    for (const column of columns) {
      for (const fact of parseFactsFenceFor(parsed[column], { slug }).facts) {
        if (seenRowNums.has(fact.rowNum)) {
          throw targetFenceRefusal({ fence: 'facts', section: column === 'timeline' ? 'timeline' : 'body', reason: 'row_collision', rows: [], columns: [], line: null }, slug, existing.source_id);
        }
        seenRowNums.add(fact.rowNum);
      }
    }
  }
  return kept;
}

/** Puts back the facts a restore withheld that a file leaves out or rewords: they stay on their page until the owner decides. */
export async function keepWithheldRows(engine: BrainEngine, slug: string, parsed: { compiled_truth: string; timeline: string }, existing: Page | null): Promise<void> {
  if (!existing) return;
  const { readWithheldStatements } = await import('./belief/closed-sources.ts'), stored = fenceBody(existing);
  const withheld = new Set((await readWithheldStatements(engine, existing.source_id, Object.values(stored))).map(claim => claim.trim()));
  if (withheld.size) for (const column of ['compiled_truth', 'timeline'] as const) {
    const facts = parseAllFactsFencesFor(stored[column], { slug }).facts.filter(f => !f.active && withheld.has(f.claim.trim()));
    const merge = restoreHiddenFactRows(parseFactsFenceFor(parsed[column], { slug }), { facts, warnings: [] }, new Set(facts.map(f => f.rowNum)));
    if (merge) parsed[column] = replaceOrInsertFactsFence(parsed[column], renderFactsTable(merge.merged));
  }
}
