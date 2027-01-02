/**
 * `gbrain repair long-numbers`: the ID of a post has 19 digits and JavaScript keeps about 16, so older versions saved such a
 * number in a page's frontmatter with other last digits. This puts the right ones back, in the row and in the page's file.
 *
 * Where the digits come from. The same field: in the page's file, in an older version of the file in Git, in the page's kept
 * versions. Or the page itself: its slug, title or path, its other fields, its text. A number counts only when rounding it
 * gives exactly the stored one, and only when all of these places name the same. Everything else is listed and stays: a number
 * the page's name has too (it is right), places that disagree, none that names one, one so short that a neighbour would round
 * to it, and a file that says otherwise, has uncommitted edits or cannot be written here. A number found only on another page
 * of the source is counted and applied with `--class other-page`.
 *
 * Explicit-only, preview-bound, local CLI only. An apply works through batches of the approved pages: first the files, in one
 * commit, then the rows, some hundred per transaction. Between the two a sync sees what it treats as equal. No write request is
 * queued and nothing is embedded or read by a model again: the row's text is unchanged, and what records that a page was
 * already read moves to its new content hash. Before each batch the ledger gets the old and new numbers, so `--class restore`
 * takes the whole repair back where a number is still the one it wrote.
 */
import { withCoordinatedWrite, withTrustKeep, withWriteAttribution } from '../persistence/context.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { EXACT_AUTHOR_MARK } from '../persistence/content-author-schema.ts';
import { readBlobs, readBlobSizes, readHeadTree, readPathHistory, worktreeBlobOid, type HeadTree } from '../persistence/git-gap.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { segmentedContentHash } from '../persistence/page-prepare.ts';
import { clearApprovedSet, loadApprovedSet, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { parseDataFrontmatter } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { longNumbers, sameButRounded } from '../exact-json.ts';
import { NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE } from '../facts/audit-sources.ts';
import { regularPageVersionToken } from '../facts/conversation-window-extract.ts';
import { OperationError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { readSegmentedBody } from '../page-body/ingest.ts';
import { privacyPartSql } from '../search/private-visibility.ts';
import { contentHash } from '../utils.ts';
import { afterCursor, type RepairHandler, type RepairItem, type RepairItemOutcome } from './core.ts';
import { editNumbers, pageFile, sourceFiles, valueAt, writeNumbers, type Json, type NumberChange, type SourceFiles } from './long-numbers-files.ts';

const KIND = 'long-numbers';
const DOCS = 'docs/guides/repair.md#long-numbers';
/** Pages of one commit, of one transaction, and of one read of the preview. */
const BATCH = 1_000, ROWS = 200, READ = 1_000;
/** Below this a double is less than 8 from the next, and an ID beside the stored one would round to it. */
const SHORT = 2 ** 56;
const CLASSES = ['other-page', 'restore'];

/** `file`: the number is rounded in the page's file too, so the file is written with the row. */
type Change = NumberChange & { file: boolean };
interface NumbersPage { id: number; source_id: string; slug: string; revision: string; changes: Change[] }
export interface LongNumbersLine { at: string; brain_id: string; run: string; mode: 'put-back' | 'restore'; pages?: NumbersPage[]; done?: number[] }
export interface LongNumbersFiles {
  ledger: { path: string; lines: unknown[]; record(line: LongNumbersLine): void };
  /** Saves the whole list of a preview on the owner's disk and returns its path. */
  list(rows: string[][]): string;
}
interface BatchItem extends RepairItem { pages: NumbersPage[]; mode: LongNumbersLine['mode']; hash: string; brain_id: string; ledger: LongNumbersFiles['ledger'] }

type Place = 'file' | 'version' | 'commit' | 'name' | 'field' | 'text' | 'other-page';
/** `repeated`: its list has the same number at the same place of another item; then `unclear` holds what the page says somewhere, which may mean either. `others`: what an older list with other items held. */
interface Found { path: string[]; stored: string | number; places: Map<Place, Set<string>>; others: Set<string>; unclear: Set<string>; repeated: boolean; named: boolean; written: boolean }
interface ScannedPage { id: number; slug: string; title: string | null; source_path: string | null; frontmatter: Json; revision: string; segmented: boolean; numbers: Found[];
  file: { state: 'none' | 'unreadable' | 'edited' } | { state: 'read'; bytes: Buffer; data: Json } }
interface Verdict { page: ScannedPage; found: Found; to?: string; outcome: string }

const LONG = /(?<!\d)[1-9]\d{15,24}(?!\d)/g;
const bare = (value: string | number) => String(value).replace('-', '');
/** A whole number past what JavaScript counts exactly, that it also writes after rounding: what an older version left, or by chance a right one. */
const looksRounded = (value: unknown): value is string | number => typeof value === 'number' ? Number.isInteger(value) && Math.abs(value) > 2 ** 53 && Math.abs(value) < 1e21
  : typeof value === 'string' && /^-?\d{16,25}$/.test(value) && Math.abs(Number(value)) > 2 ** 53 && String(Number(value)) === value;
const roundsTo = (digits: string, stored: string | number) => digits !== bare(stored) && Number(digits) === Math.abs(Number(stored));

function* leaves(value: unknown, path: string[] = []): Generator<{ path: string[]; value: string | number }> {
  if (typeof value === 'string' || typeof value === 'number') yield { path, value };
  else if (value !== null && typeof value === 'object') for (const [key, item] of Object.entries(value)) yield* leaves(item, [...path, key]);
}
const isId = (value: string | number) => /^-?\d{16,25}$/.test(String(value));
const note = (found: Found, place: Place, digits: Iterable<string>) => {
  // What the page says somewhere doesn't tell which of two alike numbers of a list it means.
  const unclear = found.repeated && !['file', 'version', 'commit'].includes(place);
  for (const one of digits) if (roundsTo(one, found.stored)) { if (unclear) found.unclear.add(one); else found.places.set(place, (found.places.get(place) ?? new Set()).add(one)); }
};
/** What an older or other copy of the frontmatter has at the same place. A place in a list counts only where nothing else in the list changed. */
function noteSameField(page: ScannedPage, place: Place, data: unknown): void {
  const lists = new Map<string, { same: boolean; fit: Map<number, string[]> }>();
  for (const found of page.numbers) {
    const list = found.path.map((_, n) => found.path.slice(0, n)).find(path => Array.isArray(valueAt(page.frontmatter, path)));
    if (list) {
      const key = list.join('\0'), old = valueAt(data, list);
      if (!lists.has(key)) lists.set(key, { same: sameButRounded(old, valueAt(page.frontmatter, list)), fit: Map.groupBy([...longNumbers(old)].map(bare), Number) });
      const { same, fit } = lists.get(key)!;
      if (!same) {
        const digits = fit.get(Math.abs(Number(found.stored))) ?? [];
        // Beside a whole number, one that ends in zeros may be whole as well; alone it is the same damage, and twice it may be two numbers, of which one is left.
        if (digits.some(one => roundsTo(one, found.stored)) || digits.length > 1 && !found.repeated) for (const one of digits) found.others.add(one);
        continue;
      }
    }
    const said = valueAt(data, found.path);
    if ((typeof said === 'string' || typeof said === 'number') && isId(said)) note(found, place, [bare(said)]);
  }
}

type Runs = Map<number, Array<{ from: number; changes: Change[] }>>;
/** What earlier runs of this repair wrote, by page. `from` is a minute early: the clocks of Git and the database may differ from this machine's. */
function earlierRuns(ledger: LongNumbersFiles['ledger'], brainId: string): Runs {
  const runs: Runs = new Map();
  for (const line of ledger.lines as LongNumbersLine[]) if (line?.brain_id === brainId && line.mode === 'put-back') for (const page of line.pages ?? []) runs.set(page.id, [...runs.get(page.id) ?? [], { from: Date.parse(line.at) - 60_000, changes: page.changes }]);
  return runs;
}
/** A file or an older version of it without what an earlier run wrote there, which would prove that run right by itself. */
function withoutRuns(runs: Runs, page: ScannedPage, data: Json, at: number): Json {
  const ours = (runs.get(page.id) ?? []).filter(run => at >= run.from).flatMap(run => run.changes).filter(change => change.file && String(valueAt(data, change.path)) === String(change.to));
  return ours.length ? withNumbers(data, ours.map(({ path, from, to }) => ({ path, from: to, to: from }))) : data;
}

function scanned(row: Omit<ScannedPage, 'numbers' | 'file'>): ScannedPage | null {
  const numbers: Found[] = [];
  const all = [...leaves(row.frontmatter)];
  for (const { path, value } of all) if (path[0] !== 'tags' && looksRounded(value)) numbers.push({ path, stored: value, places: new Map(), others: new Set(), unclear: new Set(), repeated: false, named: false, written: false });
  if (!numbers.length) return null;
  const spot = (path: string[], value: string | number) => JSON.stringify([path.map((key, n) => Array.isArray(valueAt(row.frontmatter, path.slice(0, n))) ? null : key), Math.abs(Number(value))]);
  const spots = Map.groupBy(all.filter(leaf => isId(leaf.value)), leaf => spot(leaf.path, leaf.value));
  for (const found of numbers) found.repeated = (spots.get(spot(found.path, found.stored))?.length ?? 0) > 1;
  const name: string[] = [row.slug, row.title, row.source_path].join('\n').match(LONG) ?? [];
  for (const found of numbers) {
    found.named = name.includes(bare(found.stored));
    note(found, 'name', name);
    for (const { path, value } of all) {
      if (path.join('\0') === found.path.join('\0')) continue;
      // Another ID field names another thing, or has the same damage; inside an address or a sentence somebody wrote the number.
      if (isId(value)) continue;
      const said: string[] = String(value).match(LONG) ?? [];
      note(found, 'field', said);
      found.written ||= said.includes(bare(found.stored));
    }
  }
  return { ...row, numbers, file: { state: 'none' } };
}

function noteText(page: ScannedPage, said: readonly string[]): void {
  for (const found of page.numbers) { note(found, 'text', said); found.written ||= said.includes(bare(found.stored)); }
}

async function longNumbersOfBody(engine: BrainEngine, page: ScannedPage, sourceId: string): Promise<string[]> {
  const said = new Set<string>(), decoder = new TextDecoder();
  let held = '';
  for await (const part of readSegmentedBody(engine, page.id, sourceId)) {
    const text = held + decoder.decode(part.bytes, { stream: true });
    held = /\d*$/.exec(text)![0];
    for (const digits of text.slice(0, text.length - held.length).match(LONG) ?? []) said.add(digits);
  }
  for (const digits of held.match(LONG) ?? []) said.add(digits);
  return [...said];
}

function judge(page: ScannedPage, found: Found, files: SourceFiles): Verdict {
  const same = (['file', 'version', 'commit'] as const).flatMap(place => [...found.places.get(place) ?? []]);
  const all = new Set([...found.places].filter(([place]) => place !== 'other-page').flatMap(([, digits]) => [...digits]));
  const left = (outcome: string): Verdict => ({ page, found, outcome });
  if (found.named) return left('right_as_its_name');
  if (all.size > 1 || all.size && !same.length && found.written) return left('places_disagree');
  if (all.size && !found.places.has('file') && Math.abs(Number(found.stored)) < SHORT) return left('too_short');
  if (!all.size && (found.unclear.size || found.others.size > 1)) return left('several_fit');
  const other = found.places.get('other-page');
  if (!all.size && !(other?.size === 1 && !found.written && Math.abs(Number(found.stored)) >= SHORT)) return left('nothing_found');
  const to = `${String(found.stored).startsWith('-') ? '-' : ''}${[...all.size ? all : other!][0]}`;
  // An older list with other items held a number that fits as well, and the file doesn't say which one stayed.
  if (!found.places.has('file') && [...found.others].some(digits => digits !== bare(to))) return left('places_disagree');
  const outcome = all.size ? 'put_back' : 'other_page';
  if (files.closed === 'files_elsewhere') return left('files_elsewhere');
  if (page.file.state === 'none') return { page, found, to, outcome };
  if (page.file.state !== 'read') return left(page.file.state === 'edited' ? 'uncommitted_edits' : 'file_unreadable');
  const said = String(valueAt(page.file.data, found.path));
  if (said === to) return { page, found, to, outcome };
  if (said !== String(found.stored) || !editNumbers(page.file.bytes, [{ path: found.path, from: found.stored, to }])) return left('file_says_otherwise');
  return files.closed ? left(files.closed) : { page, found, to, outcome };
}

const needsFile = (page: ScannedPage, path: string[], to: string) => page.file.state === 'read' && String(valueAt(page.file.data, path)) !== to;

/** Every number of the source that looks rounded, with what is to become of it. Reads only. */
async function examine(engine: BrainEngine, sourceId: string, runs: Runs, progress: (pages: number) => void): Promise<{ verdicts: Verdict[]; warnings: string[] }> {
  const files = await sourceFiles(engine, sourceId), pages: ScannedPage[] = [], warnings: string[] = [];
  for (let after = 0; ;) {
    const rows = await engine.executeRaw<Omit<ScannedPage, 'numbers' | 'file'>>(`SELECT id::int AS id, slug, title, source_path, frontmatter, knowledge_revision::text AS revision, body_storage = 'segmented' AS segmented
      FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND id > $2 AND page_kind = 'markdown' AND frontmatter::text ~ '[0-9]{16}' ORDER BY id LIMIT ${READ}`, [sourceId, after]);
    if (!rows.length) break;
    after = Number(rows.at(-1)!.id);
    const hurt = rows.flatMap(row => scanned(row) ?? []), byId = new Map(hurt.map(page => [page.id, page]));
    if (hurt.length) {
      const said = await engine.executeRaw<{ id: number; said: string[] }>(`SELECT p.id::int AS id, ARRAY(SELECT DISTINCT m[1] FROM regexp_matches(COALESCE(p.compiled_truth, '') || E'\\n' || COALESCE(p.timeline, ''), '([0-9]{16,})', 'g') m) AS said
        FROM pages p WHERE p.id = ANY($1::int[])`, [[...byId.keys()]]);
      for (const row of said) noteText(byId.get(row.id)!, row.said.flatMap(digits => digits.match(LONG) ?? []));
      for (const page of hurt) if (page.segmented) noteText(page, await longNumbersOfBody(engine, page, sourceId));
      const versions = await engine.executeRaw<{ page_id: number; frontmatter: Json; at: number }>('SELECT page_id::int AS page_id, frontmatter, (extract(epoch FROM snapshot_at) * 1000)::float8 AS at FROM page_versions WHERE page_id = ANY($1::int[])', [[...byId.keys()]]);
      for (const { page_id, frontmatter, at } of versions) { const page = byId.get(page_id)!; noteSameField(page, 'version', withoutRuns(runs, page, frontmatter, Number(at))); }
      pages.push(...hurt);
    }
    progress(pages.length);
  }
  if (pages.length && files.root) await examineFiles(files, pages, runs, warnings);
  await examineOtherPages(engine, sourceId, pages);
  return { verdicts: pages.flatMap(page => page.numbers.map(found => judge(page, found, files))), warnings };
}

async function examineFiles(files: SourceFiles, pages: ScannedPage[], runs: Runs, warnings: string[]): Promise<void> {
  const tree: HeadTree | null = files.gitRoot ? await readHeadTree(files.root!) : null;
  if (files.gitRoot && !tree) throw new OperationError('git_unavailable', `Git could not list the files of source ${files.source_id}.`, 'Run git status in its folder, then preview again.');
  const byPath = new Map<string, ScannedPage[]>();
  for (const page of pages) {
    const file = pageFile(files, page);
    if (!file) continue;
    byPath.set(file.rel, [...byPath.get(file.rel) ?? [], page]);
    if (!file.bytes) continue;
    // silent-read-ok: a file that does not parse is listed with its page as file_unreadable
    try { page.file = { state: 'read', bytes: file.bytes, data: parseDataFrontmatter(file.bytes.toString('utf8')).data }; } catch { page.file = { state: 'unreadable' }; continue; }
    noteSameField(page, 'file', withoutRuns(runs, page, page.file.data, Date.now()));
    const head = tree?.blobs.get(file.rel);
    if (head && await worktreeBlobOid(file.path, tree!.format) !== head.oid) page.file = { state: 'edited' };
  }
  if (!tree?.commit) return;
  const scope = files.root === files.gitRoot ? '' : files.root!.slice(files.gitRoot!.length + 1);
  const history = await readPathHistory(files.root!, tree.commit, scope, new Set(byPath.keys()), Infinity, 3_600_000);
  if (!history) { warnings.push(`Git could not read the history of source ${files.source_id}, so older versions of its files were not asked.`); return; }
  const older = [...history].flatMap(([path, entries]) => [...new Map(entries.map(entry => [entry.oid, entry.at]))].filter(([oid]) => oid !== tree.blobs.get(path)?.oid).map(([oid, at]) => ({ path, oid, at: at * 1000 })));
  for (let at = 0; at < older.length; at += READ) {
    const some = older.slice(at, at + READ), sizes = await readBlobSizes(files.root!, some.map(blob => blob.oid));
    const blobs = sizes && await readBlobs(files.root!, [...sizes].map(([oid, size]) => ({ oid, size, mode: '100644' })));
    if (!blobs) { warnings.push(`Git could not read some older files of source ${files.source_id}, so not all of them were asked.`); return; }
    for (const { path, oid, at } of some) {
      const bytes = blobs.get(oid);
      if (!bytes) continue;
      let data: Json;
      // silent-read-ok: an old version that does not parse names no number
      try { data = parseDataFrontmatter(bytes.toString('utf8')).data; } catch { continue; }
      for (const page of byPath.get(path)!) noteSameField(page, 'commit', withoutRuns(runs, page, data, at));
    }
  }
}

/** Numbers that no place of their own page names, looked for in the names and fields of the source's other open pages, in one pass. */
async function examineOtherPages(engine: BrainEngine, sourceId: string, pages: ScannedPage[]): Promise<void> {
  const wanted = new Map<number, Found[]>();
  for (const page of pages) for (const found of page.numbers) if (!found.places.size && !found.named) { const key = Math.abs(Number(found.stored)); wanted.set(key, [...wanted.get(key) ?? [], found]); }
  for (let after = 0; wanted.size;) {
    const rows = await engine.executeRaw<{ id: number; said: string[] | null }>(`SELECT p.id::int AS id, ARRAY(SELECT DISTINCT m[1] FROM regexp_matches(p.slug || ' ' || p.frontmatter::text, '([0-9]{16,})', 'g') m) AS said
      FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.id > $2 AND (p.slug ~ '[0-9]{16}' OR p.frontmatter::text ~ '[0-9]{16}') AND ${privacyPartSql('p')} ORDER BY p.id LIMIT ${READ * 5}`, [sourceId, after]);
    if (!rows.length) return;
    after = Number(rows.at(-1)!.id);
    for (const row of rows) for (const digits of row.said ?? []) for (const found of wanted.get(Number(digits)) ?? []) if (digits.length <= 25) note(found, 'other-page', [digits]);
  }
}

const field = (path: string[]) => path.join('.');
const hashOf = (brain: string, sources: string[], choice: string, pages: NumbersPage[]) => previewHash(['long-numbers-v1', brain, sources, choice, pages]);

/** What `--class restore` takes back: the last number the ledger says it wrote, where the row still has it. */
async function planRestore(engine: BrainEngine, ledger: LongNumbersFiles['ledger'], brainId: string, sources: string[]): Promise<{ pages: NumbersPage[]; left: string[][] }> {
  const wrote = new Map<number, NumbersPage>(), unsure = new Set<number>(), place = (change: NumberChange) => change.path.join('\0');
  let open: NumbersPage[] = [];
  const add = (page: NumbersPage) => {
    const news = new Set(page.changes.map(place));
    wrote.set(page.id, { ...page, changes: [...(wrote.get(page.id)?.changes ?? []).filter(change => !news.has(place(change))), ...page.changes] });
  };
  // A batch that was cut off has no line of what it did: its rows say it.
  const cutOff = () => { for (const page of open) { add(page); unsure.add(page.id); } open = []; };
  for (const line of ledger.lines as LongNumbersLine[]) {
    if (line?.brain_id !== brainId) continue;
    if (line.pages) cutOff();
    if (line.mode === 'restore') { for (const id of line.done ?? []) wrote.delete(id); continue; }
    if (line.pages) open = line.pages;
    if (line.done) { const done = new Set(line.done); open.filter(page => done.has(page.id)).forEach(add); open = []; }
  }
  cutOff();
  const pages: NumbersPage[] = [], left: string[][] = [], wanted = [...wrote.values()].filter(page => sources.includes(page.source_id));
  for (let at = 0; at < wanted.length; at += READ) {
    const some = wanted.slice(at, at + READ), live = new Map((await readRows(engine, some.map(page => page.id))).map(row => [row.id, row]));
    for (const page of some) {
      const row = live.get(page.id), has = (change: NumberChange, number: unknown) => !!row && String(valueAt(row.frontmatter, change.path)) === String(number);
      // Taking back writes the row before the file. A run that was cut off in between left its number in the file alone.
      const fileOnly = page.changes.some(change => change.file) && page.changes.every(change => has(change, change.from));
      const changes = page.changes.filter(change => fileOnly || row && valueAt(row.frontmatter, change.path) === change.to);
      for (const change of page.changes) if (!changes.includes(change) && !unsure.has(page.id)) left.push([page.source_id, page.slug, field(change.path), String(change.to), String(change.from), row ? 'changed_since' : 'page_gone', '']);
      if (changes.length) pages.push({ ...page, revision: row!.revision, changes: changes.map(({ path, from, to, file }) => ({ path, from: to, to: from, file })) });
    }
  }
  return { pages, left };
}

interface Row { id: number; source_id: string; slug: string; title: string; type: string; compiled_truth: string | null; timeline: string | null; body_storage: string; frontmatter: Json;
  content_hash: string | null; revision: string; sealed: boolean; effective_date: Date | string | null; tags: string[]; source_path: string | null }
const readRows = async (engine: BrainEngine, ids: number[]): Promise<Row[]> => (await engine.executeRaw<Row>(`SELECT p.id::int AS id, p.source_id, p.slug, p.title, p.type, p.compiled_truth, p.timeline, p.body_storage, p.frontmatter, p.content_hash,
    p.knowledge_revision::text AS revision, (p.text_projection_revision = p.knowledge_revision) IS TRUE AS sealed, p.effective_date, p.source_path,
    COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id = p.id), '[]'::jsonb) AS tags
  FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL`, [ids])).map(row => ({ ...row, frontmatter: row.frontmatter ?? {} }));

type RowState = 'write' | 'already' | 'changed_since_preview';
/** A row takes the numbers only as the preview saw it; one that has them already, from a sync or an interrupted run, is done. */
function stateOf(page: NumbersPage, row: Row | undefined): RowState {
  if (!row || row.source_id !== page.source_id) return 'changed_since_preview';
  if (page.changes.every(change => String(valueAt(row.frontmatter, change.path)) === String(change.to))) return 'already';
  return row.revision === page.revision && page.changes.every(change => valueAt(row.frontmatter, change.path) === change.from) ? 'write' : 'changed_since_preview';
}

const withNumbers = (frontmatter: Json, changes: NumberChange[]): Json => {
  const copy = structuredClone(frontmatter);
  for (const { path, to } of changes) (valueAt(copy, path.slice(0, -1)) as Json)[path.at(-1)!] = to;
  return copy;
};
/** `value` with the keys in `order`'s order: the content hash is over the bytes, and an import hashed the file's order. */
function inOrderOf(value: unknown, order: unknown): unknown {
  if (Array.isArray(value)) return value.map((item, n) => inOrderOf(item, Array.isArray(order) ? order[n] : undefined));
  if (value === null || typeof value !== 'object') return value;
  const own = order !== null && typeof order === 'object' ? order as Json : {}, first = Object.keys(own).filter(key => Object.hasOwn(value, key));
  return Object.fromEntries([...first, ...Object.keys(value).filter(key => !Object.hasOwn(own, key))].map(key => [key, inOrderOf((value as Json)[key], own[key])]));
}

async function hashAfter(tx: BrainEngine, row: Row, changes: NumberChange[], files: SourceFiles): Promise<string> {
  const next = withNumbers(row.frontmatter, changes);
  if (row.body_storage === 'segmented') {
    const snapshot = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id });
    if (!snapshot) throw new OperationError('page_not_found', `Page ${row.slug} went away while its numbers were written.`, 'Run the same command again: it skips that page and goes on.');
    return segmentedContentHash(tx, snapshot, row.tags, next);
  }
  const hash = (frontmatter: Json) => contentHash({ title: row.title, type: row.type, compiled_truth: row.compiled_truth ?? '', timeline: row.timeline ?? '', frontmatter, tags: row.tags } as never);
  if (hash(row.frontmatter) === row.content_hash) return hash(next);
  const file = pageFile(files, row);
  if (file?.bytes) {
    // silent-read-ok: without a readable file the row's own order is the only one
    try {
      const order = parseDataFrontmatter(file.bytes.toString('utf8')).data;
      if (hash(inOrderOf(row.frontmatter, order) as Json) === row.content_hash) return hash(inOrderOf(next, order) as Json);
    } catch { return hash(next); }
  }
  return hash(next);
}

/** The rows of some pages, in one transaction. `updated_at` stays: the page was not edited, and what looks for new pages goes by it. */
async function writeRows(engine: BrainEngine, pages: NumbersPage[], files: SourceFiles): Promise<Map<number, RowState>> {
  return engine.transaction(async tx => {
    const managed = await readManagedMode(tx, { refusal: { subject: 'repair long-numbers' } });
    const attribution = await maintenanceAttribution(tx);
    const write = () => withTrustKeep(tx, ['pages'], async () => {
      await tx.lockPageKeys(pages.map(page => ({ sourceId: page.source_id, slug: page.slug })));
      const live = new Map((await readRows(tx, pages.map(page => page.id))).map(row => [row.id, row]));
      const states = new Map(pages.map(page => [page.id, stateOf(page, live.get(page.id))]));
      const rows = await Promise.all(pages.filter(page => states.get(page.id) === 'write').map(async page => {
        const row = live.get(page.id)!, hash = await hashAfter(tx, row, page.changes, files), token = (content_hash: string | null) => regularPageVersionToken({ ...row, content_hash } as never);
        return { id: page.id, slug: row.slug, hash, before: row.content_hash, revision: row.revision, sealed: row.sealed, changes: page.changes, token: token(hash), token_before: token(row.content_hash) };
      }));
      if (!rows.length) return states;
      const written = await tx.executeRaw<{ id: number }>(`WITH RECURSIVE put AS (
          SELECT c.id, c.hash, c.changes, 0 AS n, p.frontmatter AS fm FROM jsonb_to_recordset($1::text::jsonb) AS c(id int, hash text, revision uuid, changes jsonb)
            JOIN pages p ON p.id = c.id AND p.knowledge_revision = c.revision
          UNION ALL SELECT id, hash, changes, n + 1, jsonb_set(fm, ARRAY(SELECT jsonb_array_elements_text(changes->n->'path')), changes->n->'to', false) FROM put WHERE n < jsonb_array_length(changes))
        UPDATE pages p SET frontmatter = put.fm, content_hash = put.hash, content_author = p.content_author,
          content_author_hash = CASE WHEN p.content_author_hash = p.content_hash THEN '${EXACT_AUTHOR_MARK}' END
        FROM put WHERE p.id = put.id AND put.n = jsonb_array_length(put.changes) RETURNING p.id::int AS id`, [JSON.stringify(rows)]);
      if (written.length !== rows.length) throw new OperationError('revision_conflict', 'A page changed while its numbers were written; nothing of this group was saved.', 'Run the same command again.');
      const sealed = rows.filter(row => row.sealed).map(row => row.id);
      if (sealed.length) await tx.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = ANY($1::int[])', [sealed]);
      await carryMarks(tx, pages[0]!.source_id, rows);
      return states;
    });
    return managed ? withCoordinatedWrite(tx, [pages[0]!.source_id], write, attribution) : withWriteAttribution(tx, attribution, write);
  });
}

/** What says that a page's text was already read, or looked at by its owner, names the page's content: it goes on naming it. */
async function carryMarks(tx: BrainEngine, sourceId: string, rows: ReadonlyArray<{ id: number; slug: string; hash: string; before: string | null; revision: string; token: string; token_before: string }>): Promise<void> {
  const moved = JSON.stringify(rows.map(({ id, slug, hash, before, revision, token, token_before }) => ({ id, slug, hash, before, revision, token, token_before })));
  const FROM = 'jsonb_to_recordset($2::text::jsonb) AS c(id int, slug text, hash text, before text, revision text, token text, token_before text)';
  await tx.executeRaw(`UPDATE facts f SET source_session = left(f.source_session, length(f.source_session) - length(c.token_before)) || c.token FROM ${FROM}
    WHERE f.source_id = $1 AND f.source_markdown_slug = c.slug AND f.expired_at IS NULL AND f.source = ANY(ARRAY[$3,$4]::text[]) AND right(f.source_session, length(c.token_before) + 1) = ':' || c.token_before`,
  [sourceId, moved, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE]);
  await tx.executeRaw(`INSERT INTO extract_atoms_page_state(source_incarnation, page_id, content_hash, fail_count, tombstoned, partial_input_chars, input_sha256, updated_at)
    SELECT s.source_incarnation, s.page_id, c.hash, s.fail_count, s.tombstoned, s.partial_input_chars, s.input_sha256, s.updated_at
      FROM ${FROM} JOIN extract_atoms_page_state s ON s.page_id = c.id AND s.content_hash = c.before JOIN sources src ON src.id = $1 AND src.incarnation = s.source_incarnation
    UNION ALL SELECT src.incarnation, c.id, c.hash, 0, true, NULL, NULL, now() FROM ${FROM} JOIN sources src ON src.id = $1
      WHERE NOT EXISTS (SELECT 1 FROM extract_atoms_page_state s WHERE s.page_id = c.id AND s.source_incarnation = src.incarnation)
        AND EXISTS (SELECT 1 FROM pages atom WHERE atom.type = 'atom' AND atom.source_id = $1 AND atom.deleted_at IS NULL AND atom.frontmatter->>'source_hash' = left(c.before, 16)
          AND COALESCE(atom.frontmatter->>'managed_extraction', '') <> 'true')
    ON CONFLICT DO NOTHING`, [sourceId, moved]);
  await tx.executeRaw(`INSERT INTO chronicle_page_state(source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, principal_kind, principal_id, no_extract, attempts, next_attempt_at,
      cost_usd, unpriced, event_slugs, event_hashes, decided_at, updated_at, pricing_policy, judge_input_hash, judge_window_chars, judge_window_hash, judge_input_failures)
    SELECT s.source_id, s.page_id, c.hash, s.extractor_version, s.slug, s.state, s.reason, s.trigger, s.principal_kind, s.principal_id, s.no_extract, s.attempts, s.next_attempt_at,
      0, false, s.event_slugs, s.event_hashes, s.decided_at, s.updated_at, s.pricing_policy, s.judge_input_hash, s.judge_window_chars, s.judge_window_hash, s.judge_input_failures
    FROM ${FROM} JOIN chronicle_page_state s ON s.source_id = $1 AND s.page_id = c.id AND s.content_hash = c.before AND s.state IN ('extracted', 'skipped') ON CONFLICT DO NOTHING`, [sourceId, moved]);
  await tx.executeRaw(`UPDATE write_gate_receipts r SET acknowledged_revision = p.knowledge_revision::text FROM ${FROM} JOIN pages p ON p.id = c.id AND p.source_id = $1
    WHERE r.target_table = 'pages' AND r.target_id = c.id::text AND r.acknowledged_revision = c.revision`, [sourceId, moved]);
}

function itemsOf(pages: NumbersPage[], run: Pick<BatchItem, 'mode' | 'hash' | 'brain_id' | 'ledger'>): BatchItem[] {
  const items: BatchItem[] = [];
  for (const [source, own] of Map.groupBy(pages, page => page.source_id)) for (let at = 0; at < own.length; at += BATCH) {
    const some = own.slice(at, at + BATCH);
    items.push({ cursor: { phase: 0, id: items.length + 1 }, source_id: source, slug: `${some[0]!.slug}${some.length > 1 ? ` and ${some.length - 1} more` : ''}`, chars: 0, action: run.mode, pages: some, ...run });
  }
  return items;
}

const count = (into: Record<string, number>, key: string, by = 1) => { into[key] = (into[key] ?? 0) + by; };

export const longNumbersRepair: RepairHandler = {
  kind: KIND,
  publication: 'projection',
  embeds: false,
  outcomeItemsLimit: 100_000,
  async plan(engine, scope, after, opts) {
    const choice = opts?.driftClass ?? '', own = opts?.longNumbers;
    if (choice && !CLASSES.includes(choice)) throw new OperationError('invalid_params', `long-numbers has no class ${choice}.`, `Pass --class ${CLASSES.join(' or --class ')}, or none.`, DOCS);
    if (!own) throw trustedCliRequired('gbrain repair long-numbers runs only from the local CLI, which keeps its ledger.');
    const mode = choice === 'restore' ? 'restore' as const : 'put-back' as const, run = (hash: string) => ({ mode, hash, brain_id: scope.brain_id, ledger: own.ledger });
    const command = `gbrain repair ${KIND}${scope.source_ids.length === 1 ? ` --source ${scope.source_ids[0]}` : ''}${choice ? ` --class ${choice}` : ''}`;
    if (opts?.apply) {
      if (!opts.expect) throw new OperationError('invalid_params', `gbrain repair ${KIND} --apply writes only what a preview listed.`, `Preview first: ${command}. Then run the apply command it prints.`, DOCS);
      const approved = await loadApprovedSet<NumbersPage>(engine, { command: KIND, hash: opts.expect, previewCommand: command, emptyHash: async () => hashOf(scope.brain_id, scope.source_ids, choice, []) });
      if (hashOf(scope.brain_id, scope.source_ids, choice, approved.items) !== opts.expect) throw new OperationError('preview_changed', 'This preview was of other sources or another class.', `Preview again: ${command}`, DOCS);
      return { items: itemsOf(approved.items, run(opts.expect)).filter(item => afterCursor(item.cursor, after)), preview_hash: opts.expect, residuals: {} };
    }
    const pages: NumbersPage[] = [], rows: string[][] = [], warnings: string[] = [];
    const outcomes: Record<string, number> = {}, from: Record<string, number> = {}, fields: Record<string, Record<string, number>> = {};
    const runs = earlierRuns(own.ledger, scope.brain_id);
    const tally = (source: string, path: string, outcome: string) => { count(outcomes, outcome); count(fields[`${source} ${path.replace(/\.\d+/g, '[]')}`] ??= {}, outcome); };
    if (mode === 'restore') {
      const plan = await planRestore(engine, own.ledger, scope.brain_id, scope.source_ids);
      pages.push(...plan.pages); rows.push(...plan.left);
      for (const page of plan.pages) for (const change of page.changes) { tally(page.source_id, field(change.path), 'take_back'); rows.push([page.source_id, page.slug, field(change.path), String(change.from), String(change.to), 'take_back', 'ledger']); }
      for (const [source, , path, , , outcome] of plan.left) tally(source!, path!, outcome!);
    } else for (const source of scope.source_ids) {
      const { verdicts, warnings: said } = await examine(engine, source, runs, seen => opts?.progress?.heartbeat?.(`${source}: ${seen} pages with a number that looks rounded`));
      warnings.push(...said);
      const changed = new Map<number, NumbersPage>();
      for (const { page, found, to, outcome } of verdicts) {
        const places = [...found.places.keys()].join('+');
        tally(source, field(found.path), outcome);
        rows.push([source, page.slug, field(found.path), String(found.stored), to ?? [...new Set([...found.places.values(), found.others, found.unclear].flatMap(all => [...all]))].join(' or '), outcome, places]);
        if (to === undefined || (outcome === 'other_page') !== (choice === 'other-page')) continue;
        count(from, places);
        const planned = changed.get(page.id) ?? { id: page.id, source_id: source, slug: page.slug, revision: page.revision, changes: [] };
        planned.changes.push({ path: found.path, from: found.stored, to, file: needsFile(page, found.path, to) });
        changed.set(page.id, planned);
      }
      pages.push(...changed.values());
    }
    const hash = hashOf(scope.brain_id, scope.source_ids, choice, pages);
    if (pages.length) await saveApprovedSet<NumbersPage>(engine, { command: KIND, hash }, pages);
    const items = itemsOf(pages, run(hash));
    return { items, preview_hash: hash, residuals: Object.fromEntries(Object.entries(outcomes).filter(([key]) => !(key === 'take_back' || (choice === 'other-page' ? key === 'other_page' : key === 'put_back')))), warnings,
      listing: pages.slice(0, 10).flatMap(page => page.changes.map(change => ({ item: `${page.source_id}:${page.slug}`, class: mode, detail: `${field(change.path)}: ${change.from} -> ${change.to}` }))),
      details: { numbers: pages.reduce((sum, page) => sum + page.changes.length, 0), pages: pages.length, files: pages.filter(page => page.changes.some(change => change.file)).length, batches: items.length, outcomes, found_in: from, fields, list: own.list(rows), ledger: own.ledger.path } };
  },
  async apply(ctx, raw): Promise<RepairItemOutcome> {
    if (ctx.remote !== false) throw trustedCliRequired('gbrain repair long-numbers runs only from the local CLI on the brain host.');
    const { pages, mode, hash, source_id, brain_id, ledger } = raw as BatchItem, { engine } = ctx, files = await sourceFiles(engine, source_id);
    const line = { at: new Date().toISOString(), brain_id, run: hash, mode };
    const left: Record<string, number> = {}, kept: string[] = [], fine: NumbersPage[] = [];
    const leave = (page: NumbersPage, why: string) => { count(left, why); if (kept.length < 20) kept.push(`${page.slug}: ${why}`); };
    const live = new Map<number, Row>();
    for (let at = 0; at < pages.length; at += ROWS) for (const row of await readRows(engine, pages.slice(at, at + ROWS).map(page => page.id))) live.set(row.id, row);
    // What this run changes: a sync that brings the row's digits after the file was corrected did it for this run.
    const ours = new Set<number>();
    for (const page of pages) {
      const state = stateOf(page, live.get(page.id));
      if (state === 'changed_since_preview') { leave(page, state); continue; }
      if (state === 'write') ours.add(page.id);
      fine.push(page);
    }
    if (fine.length) ledger.record({ ...line, pages: fine });
    let commits = 0, already = 0, pagesDone = 0;
    const done: number[] = [];
    const inFiles = (some: NumbersPage[], onlyAsk = false) => writeNumbers(engine, files, some.filter(page => page.changes.some(change => change.file)).map(page => ({ ...page, changes: page.changes.filter(change => change.file), source_path: live.get(page.id)!.source_path })), onlyAsk);
    const putFiles = async (some: NumbersPage[]) => {
      const { left: refused, committed } = await inFiles(some);
      for (const page of some) if (refused.has(page.id)) leave(page, refused.get(page.id)!);
      if (committed) commits++;
      return some.filter(page => !refused.has(page.id));
    };
    const putRows = async (some: NumbersPage[]) => {
      const right: NumbersPage[] = [];
      for (let at = 0; at < some.length; at += ROWS) {
        const group = some.slice(at, at + ROWS), states = await writeRows(engine, group, files);
        for (const page of group) {
          const state = states.get(page.id)!;
          if (state === 'changed_since_preview') { leave(page, state); continue; }
          if (state === 'write') pagesDone++; else already++;
          if (state === 'write' || ours.has(page.id)) done.push(page.id);
          right.push(page);
        }
      }
      return right;
    };
    // Between the two steps the file has the right digits and the row the rounded ones, which a sync takes as the same page.
    // Taking back writes the row first. A page whose file has an edit that isn't committed keeps both, so that the next run can take both back.
    if (mode === 'restore') {
      const { left: refused } = await inFiles(fine, true), ready = fine.filter(page => refused.get(page.id) !== 'uncommitted_edits');
      for (const page of fine) if (!ready.includes(page)) leave(page, 'uncommitted_edits');
      const back = await putFiles(await putRows(ready));
      done.splice(0, done.length, ...back.map(page => page.id));
    } else await putRows(await putFiles(fine));
    if (fine.length) ledger.record({ ...line, done });
    return { applied: pagesDone > 0 || commits > 0, outcome: mode === 'restore' ? 'taken_back' : 'put_back', detail: { pages: pagesDone, already, commits, ...(kept.length ? { left, examples: kept } : {}) } };
  },
  async report(ctx, _scope, result, opts) {
    if (result.mode !== 'apply') return {};
    if (result.complete && !result.failed.length && opts.expect) await clearApprovedSet(ctx.engine, { command: KIND, hash: opts.expect });
    const sum = { pages: 0, already: 0, commits: 0 }, left: Record<string, number> = {}, examples: string[] = [];
    for (const { detail } of result.outcome_items ?? []) {
      for (const key of Object.keys(sum) as Array<keyof typeof sum>) sum[key] += Number(detail?.[key] ?? 0);
      for (const [why, n] of Object.entries(detail?.left ?? {})) count(left, why, n as number);
      examples.push(...(detail?.examples as string[] | undefined ?? []));
    }
    return { repaired: sum.pages, remaining: left, details: { applied: sum, ...(examples.length ? { left: examples.slice(0, 20) } : {}), ledger: opts.longNumbers?.ledger.path } };
  },
  render(details) {
    const plain = (counts: unknown) => Object.entries((counts ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([key, n]) => `${key} ${n}`).join(', ') || 'none';
    if (details.applied) return [`  ${plain(details.applied)}`, ...((details.left ?? []) as string[]).map(line => `  left: ${line}`), `  ledger: ${String(details.ledger)}`];
    return [`  ${details.numbers} number(s) on ${details.pages} page(s), ${details.files} of them with a file to correct, in ${details.batches} batch(es)`, `  all that look rounded: ${plain(details.outcomes)}`, `  found in: ${plain(details.found_in)}`,
      ...Object.entries(details.fields as Record<string, unknown>).slice(0, 40).map(([key, counts]) => `    ${key}: ${plain(counts)}`), `  every number: ${String(details.list)}`, `  ledger: ${String(details.ledger)}`];
  },
};
