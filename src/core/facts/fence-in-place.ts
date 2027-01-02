/**
 * #13277 / #13266: change one row of a `## Facts` table that also holds a person's own text.
 *
 * A re-render (`renderFactsTable`) writes the table's rows and nothing else, so a table with other lines inside its
 * markers is never re-rendered (#13031, `rewriteWarnings`). An automatic writer that stops there loses the page's new
 * facts, and a fact it ends in the database alone comes back with the next read of the page. The writers here add
 * their row after the last table line, or strike or relabel their own row, and keep every other line as it is.
 *
 * A table with a row the parser could not read (`warnings`), or a section that repeats its markers, still refuses: which
 * row a number names is unknown there.
 */
import { assertFenceRewritable, escapeFenceCell, FenceRewriteRefusal, isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import {
  FACTS_FENCE_BEGIN, FACTS_FENCE_COLUMNS, FACTS_FENCE_END, factsFenceEditor, factsHeaderLayout, hasRepeatedFactsFenceMarker, hasRepeatedSectionFactsFence,
  HOLDING_FACTS_COLUMNS, isHoldingSlug, normalizeClaimWhitespace, parseAllFactsFencesFor, parseFactsFenceFor, renderFactsTable, replacedFact, replaceOrInsertFactsFence, upsertFactRow,
  type FactsFenceColumn, type FactsFenceParseOpts, type FactsFenceParseResult, type NewFactRow, type ParsedFact,
} from '../facts-fence.ts';
import { FENCE_SOURCE_DEFAULT } from './extract-from-fence.ts';
import type { ClaimOrigin } from './claim-origin.ts';
import { strikeFactsFenceRows } from './withdrawal-overlay.ts';

type NumberedRow = NewFactRow & { rowNum: number };

/** What the index says about the fact that a row held when the page was last read. */
export interface IndexedFact { fact: string; source: string | null; entity_slug: string | null }

/** Whether `row` is still the one `fact` was indexed from: the same claim and source and, on a holding page, the same entity. */
export function rowHoldsFact(row: ParsedFact, fact: IndexedFact, slug: string | null | undefined): boolean {
  return normalizeClaimWhitespace(row.claim) === normalizeClaimWhitespace(fact.fact)
    && (row.source ?? FENCE_SOURCE_DEFAULT) === (fact.source ?? FENCE_SOURCE_DEFAULT)
    && (!isHoldingSlug(slug) || (row.entity ?? null) === fact.entity_slug);
}

const besideText = (parsed: FactsFenceParseResult): boolean => parsed.warnings.length === 0 && (parsed.rewriteWarnings?.length ?? 0) > 0;

/** Whether the facts tables of `body` (a section, or a whole page file with one table in each) read every row and hold other text, so rows go in beside it. */
export function factsTableHoldsText(body: string, opts?: FactsFenceParseOpts): boolean {
  return !hasRepeatedSectionFactsFence(body) && besideText(parseAllFactsFencesFor(body, opts));
}

function sameRows(before: readonly ParsedFact[], after: FactsFenceParseResult, changed: ReadonlySet<number>): boolean {
  const byNumber = new Map(after.facts.map(fact => [fact.rowNum, JSON.stringify(fact)]));
  return before.every(fact => changed.has(fact.rowNum) || byNumber.get(fact.rowNum) === JSON.stringify(fact));
}

/**
 * `body` with row `rowNum` replaced by `end(row)`, an ended row: the table is re-rendered when it holds only rows, and
 * only that line changes when it holds other text. Null when the table lacks the row or its markers, has a row that
 * cannot be read, or holds other text in a section that repeats the markers. `opts.slug` names the page, so a holding
 * page's `entity` column is read. `opts.fact` is the fact to end: a row that no longer holds it took the
 * number since the caller read the fact, and is not ended.
 */
export function endFactRow(body: string, rowNum: number, end: (fact: ParsedFact) => ParsedFact, opts?: FactsFenceParseOpts & { fact?: IndexedFact }): string | null {
  const parsed = parseFactsFenceFor(body, opts);
  const target = parsed.facts.find(fact => fact.rowNum === rowNum);
  if (parsed.warnings.length > 0 || !target) return null;
  if (opts?.fact && !rowHoldsFact(target, opts.fact, opts.slug)) return null;
  const ended = end(target);
  if (!besideText(parsed)) return replaceOrInsertFactsFence(body, renderFactsTable(parsed.facts.map(fact => fact === target ? ended : fact)));
  if (hasRepeatedSectionFactsFence(body)) return null;
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const blockEnd = endIdx + FACTS_FENCE_END.length;
  const next = body.slice(0, beginIdx) + strikeFactsFenceRows(body.slice(beginIdx, blockEnd), new Map([[rowNum, ended]])) + body.slice(blockEnd);
  const after = parseFactsFenceFor(next, opts);
  return after.warnings.length === 0 && after.facts.some(fact => fact.rowNum === rowNum && !fact.active) && sameRows(parsed.facts, after, new Set([rowNum])) ? next : null;
}

/** One cell of a table line up to its closing pipe; an escaped pipe belongs to the cell. */
const CELL_RE = /(?:\\\||[^|])*/y;

/**
 * `body` with the visibility cell of row `rowNum` set to `to(row)`, and every other byte as it was, a person's lines in the
 * table included. Null when `to` answers null, when the table lacks the row or has one that cannot be read, and when the
 * row no longer holds `opts.fact`, whose number another row may have taken since. `opts.slug` names the page, so a holding
 * page's `entity` column is read. A struck row is never opened.
 */
export function setFactRowVisibility(body: string, rowNum: number, to: (fact: ParsedFact) => ParsedFact['visibility'] | null, opts: FactsFenceParseOpts & { fact: IndexedFact }): string | null {
  const parsed = parseFactsFenceFor(body, opts);
  const target = parsed.facts.find(fact => fact.rowNum === rowNum);
  const visibility = target && parsed.warnings.length === 0 && rowHoldsFact(target, opts.fact, opts.slug) ? to(target) : null;
  if (!visibility || (visibility === 'world' && !target!.active)) return null;
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const lines = body.slice(beginIdx, endIdx).split('\n');
  const headerAt = lines.findIndex(line => parseRowCells(line) !== null);
  const header = factsHeaderLayout(parseRowCells(lines[headerAt] ?? '') ?? [], isHoldingSlug(opts.slug) ? HOLDING_FACTS_COLUMNS : FACTS_FENCE_COLUMNS);
  if ('problem' in header) return null;
  const [numberAt, visibilityAt] = [header.layout.indexOf('#'), header.layout.indexOf('visibility')];
  const at = lines.findIndex((line, i) => i > headerAt && parseInt(parseRowCells(line)?.[numberAt] ?? '', 10) === rowNum);
  if (at === -1) return null;
  const line = lines[at]!;
  let start = line.indexOf('|') + 1;
  const cellEnd = () => { CELL_RE.lastIndex = start; return start + CELL_RE.exec(line)![0].length; };
  for (let i = 0; i < visibilityAt; i++) start = cellEnd() + 1;
  lines[at] = `${line.slice(0, start)} ${visibility} ${line.slice(cellEnd())}`;
  const next = body.slice(0, beginIdx) + lines.join('\n') + body.slice(endIdx);
  const after = parseFactsFenceFor(next, opts);
  return after.warnings.length === 0 && after.facts.length === parsed.facts.length && sameRows(parsed.facts.map(fact => fact === target ? { ...fact, visibility } : fact), after, new Set()) ? next : null;
}

/** The `facts` whose row this table states, unstruck, at `visibility`: those setFactRowVisibility can change. None when the table cannot be read. */
export function factsStatedIn<T extends IndexedFact & { row_num: number | null }>(body: string, facts: readonly T[], visibility: ParsedFact['visibility'], opts: FactsFenceParseOpts): T[] {
  const parsed = parseFactsFenceFor(body, opts);
  if (parsed.warnings.length > 0) return [];
  const rows = new Map(parsed.facts.map(row => [row.rowNum, row]));
  return facts.filter(fact => {
    const row = fact.row_num === null ? undefined : rows.get(fact.row_num);
    return !!row && row.active && row.visibility === visibility && rowHoldsFact(row, fact, opts.slug);
  });
}

/**
 * `endFactRow` on the section of `page` that holds the fact: above the `<!-- timeline -->` marker, else below it
 * (#13338). Both tables can use the number, so the row has to state the fact. Null when no section holds it.
 */
export function endFactRowInPage<T extends { compiled_truth: string | null; timeline?: string | null }>(page: T, rowNum: number, end: (fact: ParsedFact) => ParsedFact,
  opts: FactsFenceParseOpts & { fact: IndexedFact }): T | null {
  for (const key of ['compiled_truth', 'timeline'] as const) {
    const next = endFactRow(page[key] ?? '', rowNum, end, opts);
    if (next !== null) return { ...page, [key]: next };
  }
  return null;
}

/** `body` with the note of row `rowNum` naming `origin`, or none (claim-origin.ts); every other line and cell stays. Null when the table cannot be read or no longer holds the row. */
export function noteFactRow(body: string, rowNum: number, origin: ClaimOrigin | undefined, opts?: FactsFenceParseOpts): string | null {
  const parsed = parseFactsFenceFor(body, opts);
  const target = parsed.facts.find(fact => fact.rowNum === rowNum);
  if (parsed.warnings.length > 0 || !target || hasRepeatedSectionFactsFence(body)) return null;
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const blockEnd = endIdx + FACTS_FENCE_END.length;
  const next = body.slice(0, beginIdx) + strikeFactsFenceRows(body.slice(beginIdx, blockEnd), new Map([[rowNum, { ...target, origin }]]), true) + body.slice(blockEnd);
  const after = parseFactsFenceFor(next, opts);
  return after.warnings.length === 0 && after.facts.find(fact => fact.rowNum === rowNum)?.origin === origin && sameRows(parsed.facts, after, new Set([rowNum])) ? next : null;
}

/** `body` with `rows` added after the last line of its facts table, which holds other text too. Throws `FenceRewriteRefusal` when that cannot keep the rows it has. */
function appendBesideText(body: string, rows: readonly NumberedRow[], opts?: FactsFenceParseOpts): string {
  const rendered = renderFactsTable(rows.map(row => ({ active: true, ...row })))
    .slice(FACTS_FENCE_BEGIN.length, -FACTS_FENCE_END.length).split('\n').filter(line => line.trim());
  return appendLines(body, rendered, opts);
}

/**
 * `body` with `rows` added to its facts table, each cell as given and every row the table has as it is. A body without a
 * table gets one. Throws `FenceRewriteRefusal` when a row cannot go in.
 */
export function appendFactCells(body: string, rows: ReadonlyArray<ReadonlyMap<string, string>>, opts?: FactsFenceParseOpts): string {
  const { warnings } = parseFactsFenceFor(body, opts);
  if (warnings.length || hasRepeatedFactsFenceMarker(body)) throw new FenceRewriteRefusal('facts', warnings);
  const columns = (isHoldingSlug(opts?.slug) ? HOLDING_FACTS_COLUMNS : FACTS_FENCE_COLUMNS).filter((column, i) => i < 10 || rows.some(row => row.get(column)));
  const lines = [columns, columns.map(() => '---'), ...rows.map(row => columns.map(column => escapeFenceCell(row.get(column) ?? '')))].map(cells => `| ${cells.join(' | ')} |`);
  if (locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END).beginIdx === -1) return replaceOrInsertFactsFence(body, [FACTS_FENCE_BEGIN, ...lines, FACTS_FENCE_END].join('\n'));
  return appendLines(body, lines, opts);
}

/** Adds the rows of the table `rendered` (its header, separator and rows) after the last line of the one facts table `body` has. */
function appendLines(body: string, rendered: readonly string[], opts?: FactsFenceParseOpts): string {
  const parsed = parseFactsFenceFor(body, opts);
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const start = beginIdx + FACTS_FENCE_BEGIN.length;
  const lines = body.slice(start, endIdx).split('\n');
  const isTableLine = (line: string) => parseRowCells(line) !== null;
  const headerAt = lines.findIndex(isTableLine);
  const cr = (lines.length > 1 ? lines[0]!.endsWith('\r') : body.includes('\r\n')) ? '\r' : '';
  if (headerAt === -1) {
    const last = lines.pop()!;
    lines.push(...(last.trim() ? [last + cr] : []), cr, ...rendered.map(line => line + cr), '');
  } else {
    const [columns, , ...added] = rendered.map(line => parseRowCells(line)!) as [FactsFenceColumn[], string[], ...string[][]];
    const headerCells = parseRowCells(lines[headerAt]!)!;
    const header = factsHeaderLayout(headerCells, isHoldingSlug(opts?.slug) ? HOLDING_FACTS_COLUMNS : FACTS_FENCE_COLUMNS);
    if ('problem' in header) throw new FenceRewriteRefusal('facts', [header.problem]);
    const missing = columns.filter((column, i) => !header.layout.includes(column) && added.some(cells => cells[i]?.trim()));
    const layout = [...header.layout, ...missing];
    if (missing.length) {
      const widen = (at: number, cells: readonly string[]) => {
        lines[at] = `${lines[at]!.trimEnd().replace(/\|?$/, '|')} ${cells.join(' | ')} |${lines[at]!.endsWith('\r') ? '\r' : ''}`;
      };
      widen(headerAt, missing);
      if (isSeparatorRow(parseRowCells(lines[headerAt + 1] ?? '') ?? [])) widen(headerAt + 1, missing.map(() => '---'));
    }
    const written = added.map(cells => {
      const row = layout.map(column => escapeFenceCell(cells[columns.indexOf(column)] ?? ''));
      while (row.length > header.named && !row.at(-1)) row.pop();
      return `| ${row.join(' | ')} |${cr}`;
    });
    const lastTableLine = lines.findLastIndex(isTableLine);
    if (lastTableLine === lines.length - 1) {
      lines[lastTableLine] += cr;
      lines.push('');
    }
    lines.splice(lastTableLine + 1, 0, ...written);
  }
  const next = body.slice(0, start) + lines.join('\n') + body.slice(endIdx);
  const after = parseFactsFenceFor(next, opts);
  if (after.warnings.length || !sameRows(parsed.facts, after, new Set())) throw new FenceRewriteRefusal('facts', after.warnings);
  return next;
}

/** `upsertFactRow` for an automatic writer: a table that holds other text takes the row beside it instead of refusing. */
export function addFactRow(body: string, row: NumberedRow, opts?: FactsFenceParseOpts): string {
  return factsTableHoldsText(body, opts) ? appendBesideText(body, [row], opts) : upsertFactRow(body, row, opts).body;
}

/** `factsFenceEditor` for an automatic writer: the same edits, made beside the text a section's table holds. */
export function factRowEditor<T extends { compiled_truth: string; timeline: string; slug?: string }>(page: T, section: 'compiled_truth' | 'timeline'): ReturnType<typeof factsFenceEditor<T>> {
  const opts = { slug: page.slug };
  const sections = ['compiled_truth', 'timeline'] as const;
  if (!sections.some(key => factsTableHoldsText(page[key], opts))) return factsFenceEditor(page, section);
  let current = page;
  let added: NumberedRow[] = [];
  const flush = () => {
    if (!added.length) return;
    const body = current[section];
    current = { ...current, [section]: factsTableHoldsText(body, opts) ? appendBesideText(body, added, opts) : added.reduce((text, row) => upsertFactRow(text, row, opts).body, body) };
    added = [];
  };
  return {
    append(row) {
      if (hasRepeatedFactsFenceMarker(current[section])) throw new FenceRewriteRefusal('facts', ['FACTS_FENCE_REPEATED_MARKER']);
      const { warnings } = parseFactsFenceFor(current[section], opts);
      assertFenceRewritable('facts', { warnings });
      added.push(row);
    },
    strike(rowNum, by, validUntil) {
      flush();
      for (const key of sections) {
        const parsed = parseFactsFenceFor(current[key], opts);
        if (!parsed.facts.some(fact => fact.rowNum === rowNum)) continue;
        const next = hasRepeatedFactsFenceMarker(current[key]) ? null : endFactRow(current[key], rowNum,
          fact => replacedFact(fact, by, validUntil), opts);
        if (next === null) throw new FenceRewriteRefusal('facts', parsed.warnings);
        current = { ...current, [key]: next };
        return;
      }
    },
    page() {
      flush();
      return current;
    },
  };
}
