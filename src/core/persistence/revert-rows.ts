/**
 * What `revert_version` keeps of the page it replaces. A page's facts, takes and links stand in tables inside its text, so
 * going back to an older text used to take away every row saved since. The tables record what was saved, the text around
 * them what somebody wrote: a revert puts back the text and keeps the rows. A row only the older text has comes back too,
 * and so does one an edit reworded in between, beside the row that is there now.
 */
import type { WriteRequest } from './model.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, type ParsedFact } from '../facts-fence.ts';
import { addFactRow } from '../facts/fence-in-place.ts';
import { assertFenceRewritable, FenceRewriteRefusal } from '../fence-shared.ts';
import { indexOfOutsideCode, locateOutsideCode } from '../fence-scan.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END, linksFenceKey, parseLinksFence, renderLinksFence, replaceOrInsertLinksFence } from '../links-fence.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END, upsertTakeRow, type ParsedTake } from '../takes-fence.ts';

export type RevertTable = 'facts' | 'takes' | 'links';
/** Rows the replaced text had and the older one did not: row numbers for facts and takes, a count for links. */
export interface RowsKept { facts: ParsedFact[]; takes: number[]; links: number }

/** A table that cannot be merged without losing a row or a line of it, so the revert must not happen. */
export class RevertTableRefusal extends Error {
  constructor(readonly table: RevertTable) {
    super(`The ${table} table cannot be merged.`);
    this.name = 'RevertTableRefusal';
  }
}

interface Text { compiled_truth: string; timeline: string }
interface Found { section: keyof Text; start: number; end: number; block: string }
interface Numbered { rowNum: number }

const MARKERS: Record<RevertTable, [begin: string, end: string]> = {
  facts: [FACTS_FENCE_BEGIN, FACTS_FENCE_END], takes: [TAKES_FENCE_BEGIN, TAKES_FENCE_END], links: [LINKS_FENCE_BEGIN, LINKS_FENCE_END],
};

/** The tables of one kind a page holds. A marker without its partner is a refusal: the rows after it belong to nothing. */
function findTables(page: Text, table: RevertTable): Found[] {
  const [begin, end] = MARKERS[table];
  const found: Found[] = [];
  for (const section of ['compiled_truth', 'timeline'] as const) {
    const text = page[section];
    for (let from = 0; ;) {
      const start = indexOfOutsideCode(text, begin, from), stop = indexOfOutsideCode(text, end, from);
      if (start === -1 && stop === -1) break;
      const next = start === -1 ? -1 : indexOfOutsideCode(text, begin, start + begin.length);
      if (start === -1 || stop < start || (next !== -1 && next < stop)) throw new RevertTableRefusal(table);
      from = stop + end.length;
      found.push({ section, start, end: from, block: text.slice(start, from) });
    }
  }
  return found;
}

/**
 * The older rows that the replaced table does not hold under any number, each at its old number or, where that now names
 * another row, at a fresh one. `numbers` says where every older row stands now, for the rows that name another by number.
 */
function rowsToBringBack<T extends Numbered>(now: readonly T[], older: readonly T[], key: (row: T) => string, removed: ReadonlySet<number>, floor: number) {
  const byKey = new Map(now.map(row => [key(row), row.rowNum]));
  const used = new Set([...now.map(row => row.rowNum), ...removed]);
  let next = Math.max(floor, ...used, ...older.map(row => row.rowNum), 0) + 1;
  const numbers = new Map<number, number>();
  const back: T[] = [];
  for (const row of older) {
    const held = byKey.get(key(row));
    if (held !== undefined) { numbers.set(row.rowNum, held); continue; }
    if (removed.has(row.rowNum)) continue;
    const rowNum = used.has(row.rowNum) ? next++ : row.rowNum;
    used.add(rowNum);
    numbers.set(row.rowNum, rowNum);
    back.push({ ...row, rowNum });
  }
  return { back, numbers };
}

const savedSince = <T extends Numbered>(now: readonly T[], older: readonly T[], key: (row: T) => string): T[] => {
  const had = new Set(older.map(key));
  return now.filter(row => !had.has(key(row)));
};
/** A row the older text's table lost to a line that cannot be read, and that the replaced table does not have as it is. */
const unread = (older: readonly string[], now: readonly string[]) => older.some(warning => !now.includes(warning));

function mergeFacts(now: string, older: string | null, slug: string, floor: number): { block: string; kept: ParsedFact[] } {
  const current = parseFactsFenceFor(now, { slug });
  const before = older === null ? { facts: [], warnings: [] } : parseFactsFenceFor(older, { slug });
  if (unread(before.warnings, current.warnings)) throw new RevertTableRefusal('facts');
  const key = (fact: ParsedFact) => `${fact.claim}\0${fact.entity ?? ''}`;
  const { back, numbers } = rowsToBringBack(current.facts, before.facts, key, new Set(), floor);
  let block = now;
  for (const fact of back) {
    const by = fact.supersededBy === undefined ? undefined : numbers.get(fact.supersededBy);
    block = addFactRow(block, by === undefined || by === fact.supersededBy ? fact : { ...fact, supersededBy: by, context: `superseded by #${by}` } as ParsedFact, { slug });
  }
  // A row that was private in the older text goes back to private: the edit being undone may have opened it.
  const narrowed = new Set(before.facts.filter(fact => fact.visibility === 'private').map(key));
  const opened = new Set(current.facts.filter(fact => fact.visibility !== 'private' && narrowed.has(key(fact))).map(fact => fact.rowNum));
  if (opened.size) {
    const merged = parseFactsFenceFor(block, { slug });
    assertFenceRewritable('facts', merged);
    block = renderFactsTable(merged.facts.map(fact => opened.has(fact.rowNum) ? { ...fact, visibility: 'private' } : fact));
  }
  return { block, kept: savedSince(current.facts, before.facts, key) };
}

function mergeTakes(now: string, older: string | null, floor: number): { block: string; kept: number[] } {
  const current = parseTakesFence(now);
  const before = older === null ? { takes: [], warnings: [] } : parseTakesFence(older);
  if (unread(before.warnings, current.warnings)) throw new RevertTableRefusal('takes');
  const key = (take: ParsedTake) => `${take.claim}\0${take.kind}\0${take.holder}`;
  const { back, numbers } = rowsToBringBack(current.takes, before.takes, key, new Set(current.reservedRowNums), floor);
  const kept = savedSince(current.takes, before.takes, key).map(take => take.rowNum);
  if (!back.length) return { block: now, kept };
  assertFenceRewritable('takes', current);
  const takes = back.map(take => ({ ...take, ...(take.source ? { source: take.source.replace(/superseded by #(\d+)/i, (cell, n: string) => numbers.has(Number(n)) ? `superseded by #${numbers.get(Number(n))}` : cell) } : {}) }));
  return { block: renderTakesFence([...current.takes, ...takes].sort((a, b) => a.rowNum - b.rowNum), current.reservedRowNums), kept };
}

function mergeLinks(now: string, older: string | null): { block: string; kept: number } {
  const current = parseLinksFence(now);
  const before = older === null ? { rows: [], warnings: [] } : parseLinksFence(older);
  if (unread(before.warnings, current.warnings)) throw new RevertTableRefusal('links');
  const keys = new Set(current.rows.map(linksFenceKey)), had = new Set(before.rows.map(linksFenceKey));
  const back = before.rows.filter(row => !keys.has(linksFenceKey(row)));
  if (back.length && current.warnings.length) throw new RevertTableRefusal('links');
  return { block: back.length ? renderLinksFence([...current.rows, ...back]) : now, kept: current.rows.filter(row => !had.has(linksFenceKey(row))).length };
}

/** `block` put where the older text has its table, or under a heading of its own on the side of the timeline it stands on now. */
function place(page: Text, table: RevertTable, at: Found | undefined, { section }: Found, block: string): Text {
  if (at) return { ...page, [at.section]: page[at.section].slice(0, at.start) + block + page[at.section].slice(at.end) };
  if (table === 'facts') return { ...page, [section]: replaceOrInsertFactsFence(page[section], block) };
  if (table === 'links') return { ...page, [section]: replaceOrInsertLinksFence(page[section], block) };
  const { body } = upsertTakeRow(page[section], { claim: '-', kind: 'take', holder: 'brain', weight: 0.5, active: true });
  const { beginIdx, endIdx } = locateOutsideCode(body, TAKES_FENCE_BEGIN, TAKES_FENCE_END);
  return { ...page, [section]: body.slice(0, beginIdx) + block + body.slice(endIdx + TAKES_FENCE_END.length) };
}

/** Whether every row the tables `now` hold stands in the tables `older` as it is, so the older ones lose nothing. */
function nothingSince(slug: string, table: RevertTable, now: readonly Found[], older: readonly Found[]): boolean {
  const rows = (found: readonly Found[]) => found.flatMap(({ block }): unknown[] => {
    if (table === 'links') { const { rows, warnings } = parseLinksFence(block); return [...rows, ...warnings]; }
    if (table === 'facts') { const { facts, warnings } = parseFactsFenceFor(block, { slug }); return [...facts, ...warnings]; }
    const { takes, warnings, reservedRowNums } = parseTakesFence(block);
    return [...takes, ...warnings, ...reservedRowNums];
  }).map(row => JSON.stringify(row));
  const had = new Set(rows(older));
  return rows(now).every(row => had.has(row));
}

/**
 * The older text `older` of page `slug` with the tables of `now`, the text it replaces, and the rows `now` has that `older`
 * did not. `floor` is the highest row number the page ever used. Throws `RevertTableRefusal` when a table that differs
 * between the two cannot be merged.
 */
export function revertKeepingRows(slug: string, now: Text, older: Text, floor: number): { page: Text; kept: RowsKept } {
  let page = older;
  const kept: RowsKept = { facts: [], takes: [], links: 0 };
  for (const table of ['facts', 'takes', 'links'] as const) {
    if (MARKERS[table].every(marker => ![now, older].some(text => text.compiled_truth.includes(marker) || text.timeline.includes(marker)))) continue;
    const current = findTables(now, table);
    if (!current.length) continue;
    const at = findTables(page, table);
    if (nothingSince(slug, table, current, at)) continue;
    if (current.length > 1 || at.length > 1) throw new RevertTableRefusal(table);
    const block = current[0]!.block, before = at[0]?.block ?? null;
    try {
      const merged = table === 'facts' ? mergeFacts(block, before, slug, floor) : table === 'takes' ? mergeTakes(block, before, floor) : mergeLinks(block, before);
      page = place(page, table, at[0], current[0]!, merged.block);
      Object.assign(kept, { [table]: merged.kept });
    } catch (error) {
      if (error instanceof FenceRewriteRefusal) throw new RevertTableRefusal(table);
      throw error;
    }
  }
  return { page, kept };
}

/** #13053: the rows a revert kept although the older text did not have them. Numbers and counts only; a remote caller learns of no private row, none that is `held` from him and no take. */
export function revertKeptAdvisory(row: WriteRequest, kept: RowsKept, timelineRows: number, held?: ReadonlySet<number>): Record<string, unknown> {
  const facts = kept.facts.filter(fact => !row.authority.remote || (fact.visibility === 'world' && !held?.has(fact.rowNum))).map(fact => fact.rowNum);
  const takes = row.authority.remote ? [] : kept.takes;
  if (!facts.length && !takes.length && !kept.links && !timelineRows) return {};
  return { saved_since_kept: { ...(facts.length ? { facts } : {}), ...(takes.length ? { takes } : {}), ...(kept.links ? { links: kept.links } : {}), ...(timelineRows ? { timeline_rows: timelineRows } : {}),
    message: `The text of ${row.slug} went back; what the older version did not have in its facts, takes, links and timeline was kept (row numbers for facts and takes, counts for the rest). To drop one of them, use forget_fact, takes_remove, remove_link or edit_page.` } };
}
