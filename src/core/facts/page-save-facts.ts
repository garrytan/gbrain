/**
 * What a page save may do to the facts already filed on the page.
 *
 * - An automatic fact is retired once the text it was extracted from is gone (filed-facts.ts). A save without a
 *   `## Facts` table used to keep every automatic fact of every earlier save active (held `fence_absent`), and the next
 *   extraction wrote them all back beside the new values.
 * - A fact someone added (remembered, written into the file, corrected by hand) is retired only by a writer that had it
 *   in front of it (`settlePageFacts`). `expected_revision` does not prove that: a revision can be read without the
 *   body. A whole-page save counts as having seen the page's facts when its table is explicitly empty or still carries a
 *   row the writer did not author; otherwise the fact goes back into the table and the reply says so (`withKeptFacts`, persistence/kept-facts.ts).
 */
import type { BrainEngine } from '../engine.ts';
import type { ParsedFact } from '../facts-fence.ts';
import { parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows } from '../facts-fence.ts';
import { readFenceBlocks } from '../generations/fence.ts';
import { fenceRefKey, pageFenceRowKeys } from '../generations/fence-evidence.ts';
import { filedFacts, goneAutomaticFacts, type Body, type FiledFact } from './filed-facts.ts';
import { heldFenceFactRows } from './unfenced-facts.ts';

/** The added facts a save's facts table leaves out, and whether its writer had the page's facts in front of it (see the module comment). */
function omittedAddedFacts(filed: readonly FiledFact[], table: readonly ParsedFact[]): { omitted: FiledFact[]; seen: boolean } {
  const claims = new Set(table.map(row => row.claim)), labels = new Set(table.map(row => row.source ?? ''));
  const authored = (row: FiledFact) => !row.automatic && !row.added && labels.has(row.source);
  const authoredLabels = new Set(filed.filter(authored).map(row => row.source));
  return { omitted: filed.filter(row => !row.automatic && !claims.has(row.fact) && !authored(row)),
    seen: filed.some(row => !authored(row) && !authoredLabels.has(row.source)
      && table.some(mine => (mine.source ?? '') === row.source && (mine.claim === row.fact || (!!row.source && mine.rowNum === row.row_num)))) };
}

export interface SettledPageFacts<T> { page: T; /** Added facts the save left out unseen. */ kept: number[]; /** Row numbers of automatic facts whose text is gone, for the hidden-row merge to leave out. */ gone: number[] }

/**
 * A whole-page save (`put_page`, `capture`) with the unseen added facts put back into its facts table. They keep their
 * row numbers, and so their ids and history; a row of the save on one of those numbers moves to a fresh one. With
 * `hidden` the writer's reads leave private rows out, so a private fact is never one it saw; those in the stored table
 * are restored by the import (import-hidden-rows.ts), which also writes the table a save without one then gets.
 */
export async function settlePageFacts<T extends { compiled_truth: string; timeline: string }>(engine: BrainEngine,
  input: { sourceId: string; slug: string; page: T; prior: Body; hidden: boolean }): Promise<SettledPageFacts<T>> {
  const { sourceId, slug, page, prior, hidden } = input;
  const none = { page, kept: [], gone: [] };
  const state = readFenceBlocks(page, 'facts').state;
  if ((state !== 'parsed' && state !== 'absent') || (state === 'absent' && !hidden)) return none;
  const filed = await filedFacts(engine, sourceId, slug);
  if (!filed.length) return none;
  const gone = hidden ? (await goneAutomaticFacts(engine, { sourceId, slug, before: prior, after: page })).map(row => row.row_num) : [];
  const priorKeys = await pageFenceRowKeys(engine, prior, slug, sourceId);
  const merged = new Set(hidden ? filed.filter(row => row.visibility !== 'world' && !gone.includes(row.row_num) && priorKeys.has(fenceRefKey(row))).map(row => row.row_num) : []);
  if (state === 'absent' && !merged.size) return { page, kept: [], gone };
  const table = (['compiled_truth', 'timeline'] as const).map(section => ({ section, parsed: parseFactsFenceFor(page[section], { slug }) }));
  const rows = table.flatMap(part => part.parsed.facts);
  const { omitted, seen } = omittedAddedFacts(filed, rows);
  const unseen = seen || (state === 'parsed' && !rows.length) ? omitted.filter(row => hidden && row.visibility !== 'world' && !merged.has(row.row_num)) : omitted;
  const numbers = new Set(unseen.map(row => row.row_num));
  const back = numbers.size ? (await heldFenceFactRows(engine, sourceId, slug, priorKeys)).filter(row => numbers.has(row.rowNum)) : [];
  if (!back.length) return { page, kept: [], gone };
  const target = table.find(part => part.parsed.facts.length) ?? table[0]!;
  const taken = Math.max(0, ...rows.map(row => row.rowNum), ...merged);
  const restored = restoreHiddenFactRows(target.parsed, { facts: back.filter(row => !merged.has(row.rowNum)), warnings: [] }, numbers, taken);
  const backNumbers = new Set(back.map(row => row.rowNum));
  return { gone, kept: unseen.filter(row => backNumbers.has(row.row_num)).map(row => row.id),
    page: restored ? { ...page, [target.section]: replaceOrInsertFactsFence(page[target.section], renderFactsTable(restored.merged)) } : page };
}
