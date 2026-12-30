/**
 * What a page save may do to the facts already filed on the page.
 *
 * - An automatic fact is retired once the text it was extracted from is gone (filed-facts.ts). A save without a
 *   `## Facts` table used to keep every automatic fact of every earlier save active (held `fence_absent`), and the next
 *   extraction wrote them all back beside the new values.
 * - A fact someone added (remembered, written into the file, corrected by hand) is retired only by a writer that had it
 *   in front of it (`settlePageFacts`). `expected_revision` does not prove that: a revision can be read without the
 *   body. A whole-page save counts as having seen the page's facts when its table is explicitly empty or still states a
 *   row no whole-page save under one of its labels wrote. With `force` the writer says its read may be old, so only an empty table does.
 *   Otherwise the fact goes back into the table and the reply says so (`withKeptFacts`, persistence/kept-facts.ts).
 */
import { isDeepStrictEqual } from 'node:util';
import type { BrainEngine } from '../engine.ts';
import type { ParsedFact } from '../facts-fence.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows } from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { readFenceBlocks } from '../generations/fence.ts';
import { fenceRefKey, pageFenceRowKeys } from '../generations/fence-evidence.ts';
import { FENCE_SOURCE_DEFAULT } from './extract-from-fence.ts';
import { fenceBody } from '../page-body/page-shape.ts';
import { filedFacts, goneAutomaticFacts, rememberedIds, type Body, type FiledFact } from './filed-facts.ts';
import { heldFenceFactRows } from './unfenced-facts.ts';
import { fenceOperationError } from '../fence-repair/refusal.ts';
import type { WriteTrust } from '../trust/tier.ts';

const label = (row: ParsedFact) => row.source ?? FENCE_SOURCE_DEFAULT;
const SECTIONS = ['compiled_truth', 'timeline'] as const;
const tables = (page: PageText, slug: string) => SECTIONS.map(section => ({ section, parsed: parseFactsFenceFor(page[section], { slug }) }));

/** Whether the facts table has lines that are not table rows; rendering it again would drop them. */
function holdsOtherText(text: string): boolean {
  const { beginIdx, endIdx } = locateOutsideCode(text, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  return beginIdx !== -1 && endIdx !== -1 && text.slice(beginIdx + FACTS_FENCE_BEGIN.length, endIdx).split('\n').some(line => line.trim() && !line.trimStart().startsWith('|'));
}

/**
 * Whether `table` answers for `row`: it holds the fact, or strikes it. A struck row the page had before the save (`stored`) ended an earlier copy, which a
 * correction or a repeated fact leaves, and says nothing about the fact that holds. So a strike counts at the fact's own number, or when it is one more than before.
 */
function states(table: readonly ParsedFact[], stored: readonly ParsedFact[], row: FiledFact): boolean {
  const same = (rows: readonly ParsedFact[]) => rows.filter(mine => mine.claim === row.fact && label(mine) === row.source), mine = same(table);
  const struck = (rows: readonly ParsedFact[]) => rows.filter(copy => !copy.active).length;
  return mine.some(copy => copy.active || copy.rowNum === row.row_num) || struck(mine) > struck(same(stored));
}

interface PageText { compiled_truth: string; timeline: string }
/**
 * What an import does around its hidden-row merge: leave the `gone` rows out of it, treat a row of the save on the number
 * of an `apart` one as another row even when it states the same claim (the writer cannot have read that row, so nothing
 * may tell it that it guessed right), then put the unseen facts back into the page it made.
 */
export interface SettledPageFacts { gone: ReadonlySet<number>; apart: ReadonlySet<number>; restore(page: PageText): Promise<void> }

/** The added facts `table` leaves out, and whether its writer had the page's facts in front of it (see the module comment). */
function omittedAddedFacts(filed: readonly FiledFact[], table: readonly ParsedFact[], stored: readonly ParsedFact[], remembered: ReadonlySet<number>,
  visible: (row: FiledFact) => boolean, readable: (row: FiledFact) => boolean): { omitted: FiledFact[]; stated: boolean } {
  const labels = new Set(table.map(label));
  const own = (row: FiledFact) => !row.automatic && row.by_save && labels.has(row.source), ownLabels = new Set(filed.filter(own).map(row => row.source));
  const kept = (row: FiledFact) => remembered.has(row.id) || !row.automatic && (row.added || !own(row));
  return { omitted: filed.filter(row => kept(row) && !(readable(row) && states(table, stored, row))), stated: filed.some(row => visible(row) && !ownLabels.has(row.source) && states(table, stored, row)) };
}

/**
 * Settles a whole-page save (`put_page`, `capture`) with the added facts of the page it replaces. `page` is the caller's
 * page after its fences were normalized and before the hidden-row merge. The restored facts keep their row numbers, and
 * so their ids and history; a row of the save on one of those numbers moves to a fresh one. With `hidden` the merge
 * restores private rows, so leaving a private fact out withdraws nothing, and it can give a save without a table one
 * (import-hidden-rows.ts); `reads` says the writer may read those rows all the same. A table the facts cannot be written into is refused, never published without them.
 * A held row (the table says `world`, the fact is narrower until the owner accepts the widening) stays with that merge:
 * its stored cells win over the writer's. A writer that may read it may drop it, unless its read may be old (`force`), while the confirmed fact it
 * restates stays in the table with every cell as it was: a changed cell restamps that fact with the writer's own trust, and the next save could drop it.
 * `keep` receives the facts the reply reports.
 */
export async function settlePageFacts(engine: BrainEngine, input: { sourceId: string; slug: string; page: PageText; prior: Body; hidden: boolean; reads: boolean; forced: boolean; writer: WriteTrust | null;
  keep(facts: FiledFact[]): void }): Promise<SettledPageFacts | null> {
  const { sourceId, slug, page, prior, hidden } = input;
  const state = readFenceBlocks(page, 'facts').state;
  if (state === 'absent' && !hidden) return null;
  const filed = await filedFacts(engine, sourceId, slug);
  if (!filed.length) return null;
  const before = await pageFenceRowKeys(engine, prior, slug, sourceId);
  const held = (row: FiledFact) => row.visibility !== 'world' && before.has(fenceRefKey({ ...row, visibility: 'world' }));
  const gone = new Set(hidden ? (await goneAutomaticFacts(engine, { sourceId, slug, before: prior, after: page, writer: input.writer })).map(row => row.row_num) : []);
  const sent = tables(page, slug), rows = sent.flatMap(part => part.parsed.facts);
  const stored = tables(fenceBody(prior as Parameters<typeof fenceBody>[0]), slug).flatMap(part => part.parsed.facts);
  const visible = (row: FiledFact) => !hidden || row.visibility === 'world';
  const readable = (row: FiledFact) => input.reads || visible(row);
  const remembered = await rememberedIds(engine, sourceId, filed.filter(row => (row.automatic || !row.added) && !gone.has(row.row_num) && !(readable(row) && states(rows, stored, row))).map(row => row.id));
  const { omitted: added, stated } = omittedAddedFacts(filed, rows, stored, remembered, visible, readable);
  // The merge may give this save a table. Without one it retires only the gone facts, so every other one belongs in it.
  const absent = state === 'absent' ? filed.filter(row => !gone.has(row.row_num)) : added;
  const unchanged = (row: FiledFact) => { const at = (table: ParsedFact[]) => table.filter(have => have.rowNum === row.row_num), mine = at(rows); return mine.length === 1 && mine[0]!.active && mine[0]!.claim === row.fact && isDeepStrictEqual(mine, at(stored)); };
  const omitted = absent.filter(row => !(!input.forced && held(row) && readable(row) && filed.some(twin => twin.id !== row.id && twin.trusted && twin.fact === row.fact && unchanged(twin))));
  const seen = stated && !input.forced;
  const emptied = state === 'parsed' && !rows.length && !sent.some(part => part.parsed.warnings.length || holdsOtherText(page[part.section]));
  const unseen = seen || emptied ? omitted.filter(row => !visible(row)) : omitted;
  const apart = new Set(unseen.filter(row => !readable(row) && !row.by_save && !held(row)).map(row => row.row_num));
  return { gone, apart, restore: async merged => {
    if (!unseen.length || readFenceBlocks(merged, 'facts').state === 'absent') return;
    const holds = (row: FiledFact) => tables(merged, slug).some(part => part.parsed.facts.some(have => have.rowNum === row.row_num && have.claim === row.fact && have.active && label(have) === row.source && (readable(row) || have.visibility === row.visibility || have.visibility === 'world' && held(row))));
    const missing = unseen.filter(row => !holds(row));
    const back = missing.length ? await heldFenceFactRows(engine, sourceId, slug, { prior: before, added: new Set(missing.filter(row => row.added).map(row => row.id)) }) : [];
    const numbers = new Set(missing.map(row => row.row_num)), restoring = back.filter(row => numbers.has(row.rowNum));
    if (restoring.length) {
      const parts = tables(merged, slug), target = parts.find(part => part.parsed.facts.length) ?? parts[0]!;
      const taken = Math.max(0, ...parts.flatMap(part => part.parsed.facts.map(row => row.rowNum)));
      const restored = holdsOtherText(merged[target.section]) ? null : restoreHiddenFactRows(target.parsed, { facts: restoring, warnings: [] }, numbers, taken,
        new Set(missing.filter(row => row.visibility !== 'world').map(row => row.row_num)));
      if (restored) merged[target.section] = replaceOrInsertFactsFence(merged[target.section], renderFactsTable(restored.merged));
      if (missing.some(row => restoring.some(fact => fact.rowNum === row.row_num) && !holds(row))) {
        throw fenceOperationError({ fence: 'facts', section: target.section === 'timeline' ? 'timeline' : 'body', reason: 'unparseable', rows: [], columns: [], line: null }, slug, sourceId);
      }
    }
    if (state !== 'absent') input.keep((seen || emptied ? missing : unseen).filter(holds));
  } };
}
