/**
 * After a restore, a source with a fact or page that may be a purged one is closed until the owner decides at the machine: it reads
 * as nobody's for every remote caller, the owner's own remote logins included, through the coverage rows the folder rules use
 * (access/folder-rules.ts), so no search for the words has to be right, and no remote caller writes there. `gbrain export` leaves the source out.
 * The owner's own jobs go on, with the models the owner set up. When the record of purges is not whole, nothing says where such a fact is, and
 * every source closes.
 *
 * Each replay that leaves something undecided puts its own mark on that coverage row, with what it found. A source is closed while a mark is there,
 * whatever it says, and only `openClosedSources` (`gbrain beliefs open`, by the owner at a terminal) removes one: no purge, deletion, later replay,
 * restart, sync, import, upgrade or retention does.
 */
import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { readConfigWithPrefix } from '../engine-sql/config.ts';
import { readWithheldLeft } from '../engine-sql/facts-purge.ts';
import { addClosingMark, CLOSED_KEY, dropClosingMarks, hasClosingMarks, listFactPages, listPagesById, listPagesOfFacts, listWithheldStatements, readClosingMarks } from '../engine-sql/closed-sources.ts';
import { settleReplayed, type ReplayDetail } from './purge-mirror.ts';

/** The migration that made the coverage rows. */
export const MARKS_SINCE = 283;
/** A mark of a backup older than that, until the migration makes the table and moves it there. */
const WAITING_KEY = 'purge_replay.mark.';

/** What one replayed purge left undecided. */
export type MarkedPurge = Pick<ReplayDetail, 'withheld' | 'withheld_takes' | 'withheld_pages' | 'linked' | 'open_pages' | 'named_facts' | 'named_takes'>;
/** What one replay left undecided in a source. `backup`: its record of purges was not whole, and this is when the backup was made. */
export interface ReplayMark { at: string; backup?: string; purges: Record<string, MarkedPurge> }
/** A source's marks, and `text` as they were read: null when this database role may not read them. */
export interface ClosedSource { source_id: string; text: string | null; marks: ReplayMark[] }

/** Closes these sources with a mark of its own for this run and returns every closed one. A brain that gets the table with its next upgrade keeps the marks until then. */
export async function closeAfterReplay(tx: BrainEngine, run: string, sources: Readonly<Record<string, ReplayMark>>): Promise<string[]> {
  const raw = tx.executeRaw.bind(tx), marks = Object.entries(sources);
  if (!await hasClosingMarks(raw)) {
    if (marks.length) await tx.setConfig(`${WAITING_KEY}${run}`, JSON.stringify(sources));
    return listWaiting(tx);
  }
  for (const [source, mark] of marks) await addClosingMark(raw, source, run, JSON.stringify(mark));
  return (await readClosingMarks(raw)).map(row => row.source_id);
}
const isOlder = (engine: BrainEngine): Promise<boolean> => engine.readStoredConfigValue('version').then(version => Number(version) < MARKS_SINCE);
const listWaiting = async (engine: BrainEngine): Promise<string[]> =>
  [...new Set((await readConfigWithPrefix(engine.executeRaw.bind(engine), WAITING_KEY)).flatMap(({ value }) => Object.keys(JSON.parse(value) as Record<string, ReplayMark>)))].sort();
/** The marks by source. A database role without the right to read them learns only which sources are closed, from `config`. */
async function readMarks(engine: BrainEngine): Promise<Array<{ source_id: string; marks: string | null }>> {
  const raw = engine.executeRaw.bind(engine);
  try { return await readClosingMarks(raw); }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '42501') throw error;
    return (await readConfigWithPrefix(raw, CLOSED_KEY)).map(({ key }) => ({ source_id: key.slice(CLOSED_KEY.length), marks: null }));
  }
}
/** What to do about marks this database role may not read. */
export const HIDDEN_MARKS = 'This database role may not read the table access_pending_coverage, where a restore notes what it could not decide. Give the role the policies in docs/ENGINES.md ("Folder access tables"), or use the role that owns that table.';

/** The closed sources with what their marks say. A mark that cannot be understood stands for a record that was not whole. */
export async function readClosed(engine: BrainEngine, source?: string): Promise<ClosedSource[]> {
  if (lacksRawSql(engine)) return [];
  return (await readMarks(engine)).filter(row => !source || row.source_id === source).map(({ source_id, marks }) => {
    const all = marks === null ? null : JSON.parse(marks) as unknown;
    return { source_id, text: marks, marks: all && typeof all === 'object' && Object.keys(all).length ? Object.values(all).map(mark => isMark(mark) ? mark : { at: '', backup: '', purges: {} }) : [{ at: '', backup: '', purges: {} }] };
  });
}
const isMark = (mark: unknown): mark is ReplayMark => !!mark && typeof mark === 'object' && 'purges' in mark && !!mark.purges && typeof mark.purges === 'object' && Object.values(mark.purges).every(purge => !!purge && typeof purge === 'object' && Object.entries(purge).every(([key, list]) => Array.isArray(list) && list.every(item => ['withheld_takes', 'open_pages', 'named_facts', 'named_takes'].includes(key) ? !!item && typeof item.id === 'number' : typeof item === (key === 'withheld_pages' ? 'string' : 'number'))));

export type Undecided = { source_id: string; request_id: string } & (
  | { kind: 'fact'; id: number; pages: string[]; gone?: true; other_name?: true }
  | { kind: 'take'; id: number; slug: string; row: number | null; gone?: true; other_name?: true }
  | { kind: 'entry'; ids: number[]; pages: string[] }
  | { kind: 'page'; id: number; slug: string; gone?: true }
  | { kind: 'unknown'; backup: string });
/** Everything these marks name, once each and without a word of what it says. `other_name`: it says the same under another name than the purge recorded, and is not hidden. `gone`: no longer where the restore found it, such as after a deletion or a rename. */
export async function listUndecided(engine: BrainEngine, closed: readonly ClosedSource[]): Promise<Undecided[]> {
  const out: Undecided[] = [], raw = engine.executeRaw.bind(engine);
  for (const { source_id, marks } of closed) {
    const purges = new Map<string, MarkedPurge[]>(), seen = new Set<string>(), once = (key: string) => !seen.has(key) && !!seen.add(key);
    const hidden = new Set(marks.flatMap(mark => Object.values(mark.purges)).flatMap(p => [...(p.withheld ?? []).map(id => `fact ${id}`), ...(p.withheld_takes ?? []).map(t => `take ${t.id}`)]));
    for (const mark of marks) for (const [id, purge] of Object.entries(mark.purges)) purges.set(id, [...purges.get(id) ?? [], purge]);
    for (const [request_id, found] of [...purges].sort(([a], [b]) => a < b ? -1 : 1)) {
      const at = { source_id, request_id }, facts = found.flatMap(p => p.withheld ?? []).filter(id => once(`fact ${id}`)), takes = found.flatMap(p => p.withheld_takes ?? []).filter(t => once(`take ${t.id}`));
      const pages = found.flatMap(p => p.open_pages ?? []).filter(p => once(`page ${p.id}`)), linked = found.flatMap(p => p.linked ?? []).filter(id => once(`entry ${id}`));
      const here = await readWithheldLeft(raw, source_id, facts, takes), named = await listPagesById(raw, source_id, pages.map(p => p.id));
      const on = here.facts.length ? [...new Set([...found.flatMap(p => p.withheld_pages ?? []), ...await listPagesOfFacts(raw, source_id, here.facts)])].sort() : [];
      for (const id of facts) out.push({ ...at, kind: 'fact', id, ...(here.facts.includes(id) ? { pages: on } : { pages: [], gone: true }) });
      for (const take of takes) out.push({ ...at, kind: 'take', ...(here.takes.find(t => t.id === take.id) ?? { ...take, gone: true }) });
      const sameFacts = found.flatMap(p => p.named_facts ?? []).filter(f => !hidden.has(`fact ${f.id}`) && once(`fact ${f.id}`)), sameTakes = found.flatMap(p => p.named_takes ?? []).filter(t => !hidden.has(`take ${t.id}`) && once(`take ${t.id}`));
      const factsLeft = await listFactPages(raw, source_id, sameFacts), { takes: takesLeft } = await readWithheldLeft(raw, source_id, [], sameTakes);
      for (const { id, slug } of sameFacts) { const left = factsLeft.find(f => f.id === id); out.push({ ...at, kind: 'fact', id, pages: [left?.slug ?? slug], ...(left ? {} : { gone: true }), other_name: true }); }
      for (const take of sameTakes) out.push({ ...at, kind: 'take', ...(takesLeft.find(t => t.id === take.id) ?? { ...take, gone: true }), other_name: true });
      for (const page of pages) out.push({ ...at, kind: 'page', ...(named.find(p => p.id === page.id) ?? { ...page, gone: true }) });
      if (linked.length) out.push({ ...at, kind: 'entry', ids: linked, pages: await listPagesOfFacts(raw, source_id, linked) });
    }
  }
  // The sort is stable, so one purge's rows stay as they are.
  const at = (o: Undecided) => `${o.source_id}\0${['fact', 'take', 'page', 'entry'].indexOf(o.kind)}\0${o.kind === 'page' || o.kind === 'take' ? o.slug : ''}`;
  out.sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
  for (const { source_id, marks } of closed) for (const backup of new Set(marks.flatMap(mark => mark.backup ?? []))) out.push({ source_id, request_id: '', kind: 'unknown', backup });
  return out;
}

/**
 * The owner saw what these marks name and opens their sources: all of them, or none when one has another mark by now. Its purges are settled
 * first and the mark goes last, the order a replay writes in, so neither can miss the other.
 */
export async function openClosedSources(engine: BrainEngine, shown: readonly ClosedSource[]): Promise<boolean> {
  const changed = new Error('another mark');
  try {
    await engine.transaction(async tx => {
      for (const { source_id, marks } of shown) await settleReplayed(tx, source_id, [...new Set(marks.flatMap(mark => Object.keys(mark.purges)))]);
      for (const { source_id, text } of shown) if (text === null || !await dropClosingMarks(tx.executeRaw.bind(tx), source_id, text)) throw changed;
    });
    return true;
  } catch (error) { if (error === changed) return false; throw error; }
}

/** The closed sources. Only a brain older than the table has no row to read; whenever else it cannot be read, a source may be closed. */
export async function readClosedSources(engine: BrainEngine): Promise<string[]> {
  if (lacksRawSql(engine)) return [];
  try { return (await readMarks(engine)).map(row => row.source_id); }
  catch (error) {
    if (!isMissingSchemaObject(error, 'table', ['access_pending_coverage'])) throw error;
    try { if (await isOlder(engine)) return await listWaiting(engine); }
    catch (older) { if (isMissingSchemaObject(older, 'table', ['config'])) return []; }
    throw error;
  }
}
/** No source is closed now, so a group of reads can go without testing each row for it. False whenever that can't be told. */
export async function noSourceIsClosed(engine: BrainEngine): Promise<boolean> {
  try { return !lacksRawSql(engine) && (await readClosedSources(engine)).length === 0; }
  catch { return false; } // silent-read-ok: every read then keeps the test itself
}
/** The statements withheld in this source, for a page whose stored text has a crossed-out row. */
export async function readWithheldStatements(engine: BrainEngine, sourceId: string, stored: ReadonlyArray<string | undefined>): Promise<string[]> {
  if (!stored.some(text => text?.includes('~~') && text.includes('gbrain:facts:begin'))) return [];
  return listWithheldStatements(engine.executeRaw.bind(engine), sourceId, (await readClosed(engine, sourceId)).flatMap(c => c.marks.flatMap(mark => Object.values(mark.purges).flatMap(purge => purge.withheld ?? []))));
}
