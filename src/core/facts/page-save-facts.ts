/**
 * What a page save may do to the facts already filed on the page.
 *
 * - An automatic fact is retired once the text it was extracted from is gone (filed-facts.ts). A save without a
 *   `## Facts` table used to keep every automatic fact of every earlier save active (held `fence_absent`), and the next
 *   extraction wrote them all back beside the new values.
 * - A fact someone added (remembered, written into the file, corrected by hand) is retired only by a writer that had it
 *   in front of it (`settlePageFacts`). `expected_revision` does not prove that: a revision can be read without the
 *   body. A whole-page save counts as having seen the page's facts when its table is explicitly empty or still states a
 *   row the writer did not author. With `force` the writer says its read may be old, so only an empty table does.
 *   Otherwise the fact goes back into the table and the reply says so (`withKeptFacts`, persistence/kept-facts.ts).
 */
import type { BrainEngine } from '../engine.ts';
import type { ParsedFact } from '../facts-fence.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, restoreHiddenFactRows } from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { readFenceBlocks } from '../generations/fence.ts';
import { pageFenceRowKeys } from '../generations/fence-evidence.ts';
import { FENCE_SOURCE_DEFAULT } from './extract-from-fence.ts';
import { filedFacts, goneAutomaticFacts, rememberedIds, type Body, type FiledFact } from './filed-facts.ts';
import { heldFenceFactRows } from './unfenced-facts.ts';
import { fenceOperationError } from '../fence-repair/refusal.ts';

const label = (row: ParsedFact) => row.source ?? FENCE_SOURCE_DEFAULT;
const SECTIONS = ['compiled_truth', 'timeline'] as const;
const tables = (page: PageText, slug: string) => SECTIONS.map(section => ({ section, parsed: parseFactsFenceFor(page[section], { slug }) }));

/** Whether the facts table has lines that are not table rows; rendering it again would drop them. */
function holdsOtherText(text: string): boolean {
  const { beginIdx, endIdx } = locateOutsideCode(text, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  return beginIdx !== -1 && endIdx !== -1 && text.slice(beginIdx + FACTS_FENCE_BEGIN.length, endIdx).split('\n').some(line => line.trim() && !line.trimStart().startsWith('|'));
}

interface PageText { compiled_truth: string; timeline: string }
/** What an import does around its hidden-row merge: leave the `gone` rows out of it, then put the unseen facts back into the page it made. */
export interface SettledPageFacts { gone: ReadonlySet<number>; restore(page: PageText): Promise<void> }

/** The added facts `table` leaves out, and whether its writer had the page's facts in front of it (see the module comment). */
function omittedAddedFacts(filed: readonly FiledFact[], table: readonly ParsedFact[], visible: (row: FiledFact) => boolean): { omitted: FiledFact[]; stated: boolean } {
  const labels = new Set(table.map(label));
  const authored = (row: FiledFact) => !row.automatic && !row.added && labels.has(row.source);
  const authoredLabels = new Set(filed.filter(authored).map(row => row.source));
  const stated = (row: FiledFact) => table.some(mine => mine.claim === row.fact && label(mine) === row.source);
  return { omitted: filed.filter(row => !row.automatic && !authored(row) && !stated(row)),
    stated: filed.some(row => visible(row) && !authored(row) && !authoredLabels.has(row.source) && stated(row)) };
}

/**
 * Settles a whole-page save (`put_page`, `capture`) with the added facts of the page it replaces. `page` is the caller's
 * page after its fences were normalized and before the hidden-row merge. The restored facts keep their row numbers, and
 * so their ids and history; a row of the save on one of those numbers moves to a fresh one. With `hidden` the writer's
 * reads leave private rows out, so a private fact is never one it saw, and the merge can give a save without a table one
 * (import-hidden-rows.ts). A table the facts cannot be written into is refused, never published without them.
 * `keep` receives the facts the reply reports.
 */
export async function settlePageFacts(engine: BrainEngine, input: { sourceId: string; slug: string; page: PageText; prior: Body; hidden: boolean; forced: boolean;
  keep(facts: FiledFact[]): void }): Promise<SettledPageFacts | null> {
  const { sourceId, slug, page, prior, hidden } = input;
  const state = readFenceBlocks(page, 'facts').state;
  if (state === 'absent' && !hidden) return null;
  const filed = await filedFacts(engine, sourceId, slug);
  if (!filed.length) return null;
  const gone = new Set(hidden ? (await goneAutomaticFacts(engine, { sourceId, slug, before: prior, after: page })).map(row => row.row_num) : []);
  const sent = tables(page, slug), rows = sent.flatMap(part => part.parsed.facts);
  const claims = new Set(rows.map(row => row.claim));
  const remembered = await rememberedIds(engine, sourceId, filed.filter(row => (row.automatic || !row.added) && !gone.has(row.row_num) && !claims.has(row.fact)).map(row => row.id));
  const visible = (row: FiledFact) => !hidden || row.visibility === 'world';
  const { omitted, stated } = omittedAddedFacts(filed.map(row => remembered.has(row.id) ? { ...row, automatic: false, added: true } : row), rows, visible);
  const seen = stated && !input.forced;
  const emptied = state === 'parsed' && !rows.length && !sent.some(part => part.parsed.warnings.length || holdsOtherText(page[part.section]));
  const unseen = seen || emptied ? omitted.filter(row => !visible(row)) : omitted;
  return { gone, restore: async merged => {
    if (!unseen.length || readFenceBlocks(merged, 'facts').state === 'absent') return;
    const holds = (row: FiledFact) => tables(merged, slug).some(part => part.parsed.facts.some(have => have.rowNum === row.row_num && have.claim === row.fact && have.active && label(have) === row.source));
    const missing = unseen.filter(row => !holds(row));
    const back = missing.length ? await heldFenceFactRows(engine, sourceId, slug, { prior: await pageFenceRowKeys(engine, prior, slug, sourceId), added: new Set(missing.filter(row => row.added).map(row => row.id)) }) : [];
    const numbers = new Set(missing.map(row => row.row_num)), restoring = back.filter(row => numbers.has(row.rowNum));
    if (restoring.length) {
      const parts = tables(merged, slug), target = parts.find(part => part.parsed.facts.length) ?? parts[0]!;
      const taken = Math.max(0, ...parts.flatMap(part => part.parsed.facts.map(row => row.rowNum)));
      const restored = holdsOtherText(merged[target.section]) ? null : restoreHiddenFactRows(target.parsed, { facts: restoring, warnings: [] }, numbers, taken);
      if (restored) merged[target.section] = replaceOrInsertFactsFence(merged[target.section], renderFactsTable(restored.merged));
      if (missing.some(row => restoring.some(fact => fact.rowNum === row.row_num) && !holds(row))) {
        throw fenceOperationError({ fence: 'facts', section: target.section === 'timeline' ? 'timeline' : 'body', reason: 'unparseable', rows: [], columns: [], line: null }, slug, sourceId);
      }
    }
    if (state !== 'absent') input.keep((seen || emptied ? missing : unseen).filter(holds));
  } };
}
