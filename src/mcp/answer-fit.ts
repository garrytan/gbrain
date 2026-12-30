/**
 * Fits a `search`, `query` or `recall` answer into what the agent's client
 * shows (sizes and why: `src/core/search/answer-size.ts`).
 *
 * Rows leave in rank order, whole, until the size is reached. The rest is not
 * dropped silently: a line after the rows says how many there are, names their
 * pages and gives the next call, complete. That call is the same one with
 * `cursor: "rows:<n>"`. Dispatch strips the cursor, runs the same search and
 * leaves out the first n rows, so the parts join with no gap and no repeat.
 * An offset would not do: it counts ranked chunks, and the delivered rows are
 * merged from them. A keyword cursor travels inside (`rows:<n>:<cursor>`), and
 * `recall` counts its two lists (`rows:<facts>.<results>`).
 */
import { compactText, ROOM_ACCESS_ROW_OVERHEAD_BYTES } from './recall-inline-budget.ts';

export const FITTED_TOOLS: ReadonlySet<string> = new Set(['search', 'query', 'recall']);

const ROWS_CURSOR = /^rows:(\d{1,4})(?:\.(\d{1,4}))?(?::([\s\S]+))?$/;
/** One part of a `recall` that names no size: the answer stands in the first pages, and every row is paid for. Short pages leave room for more of them. */
export const RECALL_ENOUGH = { results: 8, bytes: 9_700 };
/** Room for recall's notices beside its body. */
export const RECALL_BLOCKS_BYTES = 1_000;
/** Room for the lines that name the next part and the whole page behind a truncated row. */
export const NEXT_LINE_BYTES = 1_150;
/** Pages named in the "not shown" line. */
const NAMED_PAGES = 8;
/** The least a cut first row keeps, whatever else the answer carries. */
const MIN_CUT_CHARS = 400;

export interface RowsCursor { rows: number; results: number }

/** Takes a `rows:` cursor out of the arguments. Another cursor stays where it is, for the handler to accept or refuse. */
export function takeRowsCursor(tool: string, params: Record<string, unknown>): { params: Record<string, unknown>; at: RowsCursor | null } {
  const m = FITTED_TOOLS.has(tool) && typeof params.cursor === 'string' ? ROWS_CURSOR.exec(params.cursor) : null;
  if (!m || (tool === 'recall') !== (m[2] !== undefined) || (m[3] !== undefined && tool !== 'search')) return { params, at: null };
  const { cursor: _taken, ...rest } = params;
  return { params: m[3] === undefined ? rest : { ...rest, cursor: m[3] }, at: { rows: Number(m[1]), results: Number(m[2] ?? 0) } };
}

/** The arguments that continue after `at`: the caller's own, with only the cursor changed. */
export function nextRowsCall(params: Record<string, unknown>, at: string): Record<string, unknown> {
  const { cursor, ...rest } = params;
  return { ...rest, cursor: `rows:${at}${typeof cursor === 'string' ? `:${cursor}` : ''}` };
}

interface Row { slug?: unknown; source_id?: unknown; chunk_text?: unknown; quoted?: unknown }

export interface FittedRows {
  rows: unknown[];
  /** `_meta.retrieval` for these rows: keyword paging says which rows these are and what comes next. */
  retrieval: unknown;
  /** The line after the rows; null when the answer is whole, or when the keyword count line says it. */
  line: string | null;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const pageOf = (row: Row) => (typeof row.slug === 'string' ? row.slug : null);

/** The first row alone is over the size: keep its start and name the call that reads the page. */
function cutRow(row: Row, max: number): Row {
  if (typeof row.chunk_text !== 'string') return row;
  const rest = bytesOf({ ...row, chunk_text: '' }) + 200;
  const source = typeof row.source_id === 'string' ? `, "source_id": ${JSON.stringify(row.source_id)}` : '';
  let keep = Math.max(MIN_CUT_CHARS, max - rest);
  for (;;) {
    const cut = compactText(row.chunk_text, keep, dropped => `… [truncated ${dropped} chars: read the page with get_page {"slug": ${JSON.stringify(row.slug)}${source}}]`, Boolean(row.quoted));
    const out = { ...row, chunk_text: cut.text };
    if (keep <= MIN_CUT_CHARS || bytesOf(out) <= max) return out;
    keep = Math.max(MIN_CUT_CHARS, Math.floor(keep * 0.8));
  }
}

/**
 * The rows of a `search` or `query` answer that fit `maxBytes` (null: all of them), after the `at` rows an earlier
 * part showed. `reserve`: bytes of the text blocks that go out beside the rows.
 */
export function fitRows(tool: string, all: unknown[], params: Record<string, unknown>, retrieval: unknown, at: RowsCursor | null, maxBytes: number | null, reserve: number): FittedRows {
  const skip = Math.min(at?.rows ?? 0, all.length);
  const left = all.slice(skip) as Row[];
  if (maxBytes === null && skip === 0) return { rows: all, retrieval, line: null };
  const room = maxBytes === null ? Number.POSITIVE_INFINITY : Math.max(maxBytes - reserve, maxBytes / 2);
  const rows: Row[] = [];
  let used = 2;
  for (const row of left) {
    const cost = bytesOf(row) + 1 + ROOM_ACCESS_ROW_OVERHEAD_BYTES;
    if (used + cost <= room) { rows.push(row); used += cost; continue; }
    if (rows.length === 0) rows.push(cutRow(row, room - ROOM_ACCESS_ROW_OVERHEAD_BYTES - 3));
    break;
  }
  const shown = skip + rows.length;
  const more = left.slice(rows.length);
  if (skip === 0 && more.length === 0) return { rows, retrieval, line: null };
  const next = more.length > 0 ? nextRowsCall(params, String(shown)) : null;
  const paging = retrieval as { match?: unknown; shown_from?: unknown; next?: unknown } | null;
  if (paging?.match === 'keyword') {
    const from = Number(paging.shown_from) || 1;
    return { rows, line: null, retrieval: { ...paging, shown_from: from + skip, shown_to: from + shown - 1, ...(next ? { next } : {}) } };
  }
  const line = next === null
    ? rows.length === 0 ? `[gbrain ${tool}] No more rows: this search returned ${all.length}.` : `[gbrain ${tool}] Rows ${skip + 1}-${shown} of ${all.length}, best first; that was the last part.`
    : `[gbrain ${tool}] Rows ${skip + 1}-${shown} of ${all.length}, best first. The other ${more.length} did not fit in one answer${pagesNamed(more, rows)}. Next part: ${tool} ${JSON.stringify(next)}`;
  return { rows, retrieval, line };
}

/** For an agent that can call `get_page`: which row is the first that was cut, and how to read its whole page. An unmarked row above it can be a passage of a longer page too, so the line never reads as if this were the page to open. */
export function partOfPageLine(tool: string, rows: readonly unknown[]): string | null {
  const at = (rows as Array<Row & { delivered?: { truncated?: unknown } }>).findIndex(r => r.delivered?.truncated === true && pageOf(r) !== null);
  if (at < 0) return null;
  const row = rows[at] as Row;
  const call = { slug: row.slug, ...(typeof row.source_id === 'string' ? { source_id: row.source_id } : {}), include_content: true };
  const above = at === 0 ? '' : ' The rows above it can be passages of longer pages too; get_page reads any of them by its slug.';
  return `[gbrain ${tool}] Row ${at + 1} of this answer was cut to a part of its page.${above} The whole page of row ${at + 1}: get_page ${JSON.stringify(call)}`;
}

/** For an agent that can call `get_page`: what `more_matches` on a row means, and the call that reads such a page. */
export function moreMatchesLine(tool: string, rows: readonly unknown[]): string | null {
  const row = (rows as Array<Row & { more_matches?: unknown }>).find(r => typeof r.more_matches === 'number' && pageOf(r) !== null);
  if (!row) return null;
  const call = { slug: row.slug, ...(typeof row.source_id === 'string' ? { source_id: row.source_id } : {}), include_content: true };
  return `[gbrain ${tool}] A row shows the passages of its page that match best; more_matches counts the other matching ones. To read them all: get_page ${JSON.stringify(call)}`;
}

function pagesNamed(more: Row[], shown: Row[]): string {
  const seen = new Set(shown.map(pageOf));
  const pages = [...new Set(more.map(pageOf))].filter((slug): slug is string => slug !== null && !seen.has(slug));
  if (pages.length === 0) return '';
  const extra = pages.length - NAMED_PAGES;
  return `, from ${pages.slice(0, NAMED_PAGES).join(', ')}${extra > 0 ? ` and ${extra} more pages` : ''}`;
}

/** The line after a cut or continued `recall` body: which facts and results it holds, and the next call. */
export function recallLine(body: unknown, params: Record<string, unknown>, at: RowsCursor | null, reached: RowsCursor | null, whole: unknown): string | null {
  if (!at && !reached) return null;
  const count = (value: unknown, key: 'facts' | 'results') => ((value as Record<string, unknown[] | undefined> | null)?.[key]?.length ?? 0);
  const part = (word: string, key: 'facts' | 'results', from: number) => {
    const all = count(whole, key);
    const n = count(body, key);
    return all === 0 ? [] : [n === 0 ? `no more of the ${all} ${word}` : `${word} ${from + 1}-${from + n} of ${all}`];
  };
  const holds = [...part('facts', 'facts', at?.rows ?? 0), ...part('pages', 'results', at?.results ?? 0)].join(' and ');
  const results = (value: unknown) => ((value as { results?: Row[] } | null)?.results ?? []);
  return reached
    ? `[gbrain recall] This part holds ${holds}, best first. More${pagesNamed(results(whole).slice(reached.results), results(body))}. Next part: recall ${JSON.stringify(nextRowsCall(params, `${reached.rows}.${reached.results}`))}`
    : `[gbrain recall] This part holds ${holds || 'nothing'}; it was the last.`;
}
