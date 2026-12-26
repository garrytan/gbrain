/**
 * Where a purged fact's words may still be, for the user to act on. It is help, not proof: a purge deletes the fact, and
 * whether its text is gone everywhere else stays `incomplete` whatever this search finds.
 *
 * It reads the tables and columns the live database has (engine-sql/purge-places.ts lists the few exceptions, each with a
 * reason), text stored in pieces joined again, and the Markdown files of the source's page folder. Two rules decide:
 * `fact_id=<id>` with no digit after it, anywhere, and the fact's letters and digits in order, whatever stands between
 * them. Both can name a place that only mentions the fact.
 *
 * `--status` has only the ids, so what the last search with the text found is kept (`readPurgeCheck`), without the words:
 * only another search with the text replaces it.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isOnThisHost, readEveryMarkdownFile } from '../disk-walk.ts';
import type { BrainEngine } from '../engine.ts';
import { getCode } from '../retry-matcher.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { sourcePageFolder } from '../page-folder.ts';
import { readConfigWithPrefix } from '../engine-sql/config.ts';
import { PURGED_FACT_IDS_KEY } from '../engine-sql/timeline.ts';
import { advanceFactIds, COMPARED, listLoosePieces, listPieceBodies, listPurgePlaceTables, listUploads, placeNeedles, readOneSnapshot, readPieces, readSeparateFacts, readUploadPart, searchPurgePlaceTable,
  squeeze, staleSearchIndex, type PieceBody, type PlaceNeedles, type SeparateFact } from '../engine-sql/purge-places.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { dropPurgedFenceRows } from './purge-overlay.ts';

/** A place that holds the words (`found`) or was not read to its end (`unchecked`, with the `reason`). */
export interface PurgePlace {
  place: string;
  status: 'found' | 'unchecked';
  /** `linked`: `fact_id=<id>`. `quoted`: the fact's own words. `both`. */
  holds?: 'linked' | 'quoted' | 'both';
  /** Where, 20 at most: page slugs, or file paths for `page_files`. A name that itself states the fact is withheld. */
  where: string[];
  /** Pages (or rows, for a table without pages) that hold it. */
  count: number;
  reason?: string;
  /** Plain words: what may still be readable, and where. */
  say: string;
}
export interface PlaceSearch {
  places: PurgePlace[];
  /** The same statement saved as a fact about another entity: this purge did not ask for those, so they stay. Looked up each time, never stored. */
  separate: SeparateFact[];
  /** Hashes of names that state the fact, so a later search without the text withholds them too. */
  withheld: string[];
}

/** Past it, what is left is `unchecked`. */
export const PURGE_PLACE_BUDGET_MS = 120_000;
let budgetMs = PURGE_PLACE_BUDGET_MS;
/** Test seam: shrink the search's budget (null restores it). */
export function __setPurgePlaceBudgetForTests(ms: number | null): void { budgetMs = ms ?? PURGE_PLACE_BUDGET_MS; }
class SearchStopped extends Error {}

/** Said with every answer: GBrain cannot see a copy in any of these. */
export const NOT_SEARCHED = 'GBrain does not search other sources, Git history, backups, attachments and other files that are not Markdown, files outside the page folder, logs, or copies on other machines, and a backup made before the purge still has the text. It recognizes the fact in other words only where they name its id.';

const list = (names: readonly string[], count: number) => names.length ? `${names.join(', ')}${count > names.length ? ` and ${count - names.length} more` : ''}` : `${count} row(s)`;
const NAMES: Record<string, (where: string) => string> = {
  pages: w => `the page text of ${w}`,
  trashed_pages: w => `the trashed page ${w}, which can still be restored`,
  page_versions: w => `saved versions of ${w}`,
  persistence_requests: w => `the record of the write that added it to ${w} (gbrain write-request shows it)`,
  queued_writes: w => `a write to ${w} that is still queued and will publish it`,
  unfinished_uploads: w => `an unfinished upload to ${w}`,
  timeline_entries: w => `the timeline of ${w}`,
  content_chunks: w => `the search index of ${w}`,
  chunk_fts: () => 'the search index, which is out of step with its pages',
  page_segment_texts: w => `stored page segments no page uses any more${/row\(s\)$/.test(w) ? '' : ` (from ${w})`}`,
  page_files: w => `the file ${w}`,
  facts: w => `other facts of ${w}`,
  access_tokens: w => `the name of an access token (${w})`,
  oauth_clients: w => `the name of a connected client (${w})`,
  sources: w => `the name of a source (${w})`,
};
const saying = (place: string, where: string) => NAMES[place]?.(where) ?? `the ${place} table${/row\(s\)$/.test(where) ? ` (${where})` : `, for ${where}`}`;
/** Whether `text` states the claim: its letters and digits in order. */
export const statesClaim = (text: string, claims: readonly string[]): boolean => new Finder(placeNeedles([], claims)).states(text);
export const unchecked = (place: string, reason: string): PurgePlace => ({ place, status: 'unchecked', where: [], count: 0, reason,
  say: `${place === 'page_files' ? 'the files of the page folder' : place === 'every_place' ? 'every place GBrain stores text' : NAMES[place]?.('the source\'s pages') ?? `the ${place} table`}` });

interface Held { linked: boolean; quoted: boolean }
/** The same two patterns in JavaScript, for text that is read here: page files, and bodies joined from their pieces. */
class Finder {
  private readonly link: RegExp | null;
  private readonly linkBeforeMore: RegExp | null;
  private readonly words: RegExp | null;
  constructor(needles: PlaceNeedles) {
    const link = needles.linked.join('|');
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- placeNeedles builds each source from ids, or from single letters, digits and escaped symbols with one class of other characters between them, so nothing the user typed is regex syntax and no part can match the same text twice
    const pattern = (source: string) => new RegExp(source, 'u');
    this.link = link ? pattern(link) : null;
    this.linkBeforeMore = link ? pattern(`(?:${link})(?=[^])`) : null;
    this.words = needles.words.length ? pattern(needles.words.join('|').toLowerCase()) : null;
  }
  /** `more`: the text goes on, so an id at its very end may still get another digit. */
  in(text: string, more = false): Held {
    return { linked: (more ? this.linkBeforeMore : this.link)?.test(text) ?? false, quoted: this.words?.test(text.toLowerCase()) ?? false };
  }
  states(name: string): boolean { return this.words?.test(name.toLowerCase()) ?? false; }
}
const EDGE = 2 * COMPARED + 64;
/** The start or end of a text with what stands between its letters shortened: all of it a match across the edge can use. */
function edge(text: string, at: 'start' | 'end'): string {
  for (let size = 4 * EDGE; ; size *= 4) {
    const part = squeeze(at === 'start' ? text.slice(0, size) : text.slice(-size));
    if (part.length >= EDGE || size >= text.length) return at === 'start' ? part.slice(0, EDGE) : part.slice(-EDGE);
  }
}
interface Piece extends Held { start: string; end: string }
/** Reads pieces in order as one text. */
class Joined implements Held {
  linked = false; quoted = false;
  private tail = '';
  constructor(private readonly finder: Finder) {}
  add(piece: Piece): void {
    const across = this.finder.in(this.tail + piece.start, true);
    this.linked ||= piece.linked || across.linked;
    this.quoted ||= piece.quoted || across.quoted;
    this.tail = piece.end.length < EDGE ? (this.tail + piece.end).slice(-EDGE) : piece.end;
  }
  end(): Held { return { linked: this.linked || this.finder.in(this.tail).linked, quoted: this.quoted }; }
}

export interface PlaceSearchInput {
  sourceId: string;
  factIds: readonly number[];
  /** The purge, as its tombstones name it: whose fact it was (`readSeparateFacts`). Absent: no copy counts as a separate fact. */
  request?: string;
  /** Purges whose sweep of stored derivation results may still run: the rows it deletes are not reported. */
  sweeps?: readonly string[];
  /** The claim as each store writes it (plain, and as a fence cell); none when only the ids are known. */
  claims?: readonly string[];
  /** The claim when it is not searched for: a name that states it is withheld all the same. */
  names?: readonly string[];
  /** Files whose rewrite by this purge is still queued, by path, with their page. */
  rewriting?: ReadonlyMap<string, string>;
  /** Pages whose entries this purge deletes: the answer names them. */
  planned?: readonly string[];
  /** Hashes of names an earlier search with the text withheld. */
  withheld?: readonly string[];
  /** Inside a restore's own transaction, whose statement timeout stays its own. `folder` says where the restore put a source's files; the source itself may have no folder yet. */
  restore?: { folder: (path: string | null, sourceId: string) => string | null };
}

/**
 * The database is read in one snapshot, so a page that moves between inline and segmented storage meanwhile is seen in one
 * of them. What the budget, a permission, a missing folder or an error kept it from reading is `unchecked`; it never fails
 * the purge or restore that asks.
 */
export async function searchPurgePlaces(engine: BrainEngine, input: PlaceSearchInput): Promise<PlaceSearch> {
  const { sourceId, factIds } = input, claims = [...new Set((input.claims ?? []).filter(c => c.trim()))];
  const deadline = performance.now() + budgetMs;
  const inTime = () => { if (performance.now() >= deadline) throw new SearchStopped('time_limit'); };
  const needles = placeNeedles(factIds, claims), finder = new Finder(needles), namer = input.names ? new Finder(placeNeedles([], input.names)) : finder;
  const out: PlaceSearch = { places: [], separate: [], withheld: [...input.withheld ?? []] };
  if (!needles.linked.length && !needles.words.length) return out;
  const own = { pages: new Set<string>(), files: new Set<string>() };
  const hits = new Map<string, Held & { where: Set<string>; count: number }>();
  const hit = (place: string, where: string | null, held: Held, rows = 1) => {
    if (!held.linked && (!held.quoted || where !== null && (place === 'page_files' ? own.files : own.pages).has(where))) return;
    const at = hits.get(place) ?? { where: new Set<string>(), count: 0, linked: false, quoted: false };
    if (where === null) at.count += rows; else if (!at.where.has(where)) { at.where.add(where); at.count++; }
    at.linked ||= held.linked;
    at.quoted ||= held.quoted;
    hits.set(place, at);
  };
  const reasonOf = (error: unknown): string => error instanceof SearchStopped ? error.message : getCode(error) === '57014' ? 'time_limit' : getCode(error) === '42501' ? 'permission_denied' : 'search_failed';

  const database = async (tx: BrainEngine) => {
    const bound = async () => { inTime(); if (!input.restore) await tx.setPurgeProbeTimeout(Math.max(1, Math.ceil(deadline - performance.now()))); };
    const raw = tx.executeRaw.bind(tx);
    await bound();
    const tables = await listPurgePlaceTables(raw), has = (name: string) => tables.some(t => t.table === name);
    if (input.request) {
      const separate = await readSeparateFacts(raw, sourceId, input.request);
      out.separate = separate.about;
      own.pages = new Set(separate.pages); own.files = new Set(separate.files);
    }
    // A table the search cannot read leaves the others readable: each statement runs in a savepoint of its own.
    const read = async (place: string, fn: (raw: BrainEngine['executeRaw']) => Promise<void>) => {
      try { await bound(); await tx.transaction(sub => fn(sub.executeRaw.bind(sub))); } catch (error) { out.places.push(unchecked(place, reasonOf(error))); }
    };
    const sweeps = has('page_segment_derivations') && (await raw<{ there: boolean }>("SELECT to_regclass('page_segment_derivation_purges') IS NOT NULL AS there"))[0]?.there ? input.sweeps ?? [] : [];
    for (const table of tables) await read(table.table, async sub => {
      for (const row of await searchPurgePlaceTable(sub, table, sourceId, needles, [...own.pages], sweeps, 20)) {
        const place = row.state === 'trashed' ? 'trashed_pages' : row.state === 'queued' ? 'queued_writes' : table.table;
        hit(place, row.slug, row, row.rows);
        if (row.total > 20 && row.slug !== null) hits.get(place)!.count = Math.max(hits.get(place)!.count, row.total);
      }
    });
    if (has('chunk_fts')) await read('chunk_fts', async sub => { if (await staleSearchIndex(sub, sourceId)) out.places.push(unchecked('chunk_fts', 'index_out_of_step')); });
    if (!has('page_body_manifest')) return;
    const utf8 = new TextDecoder();
    const piece = (text: string): Piece => ({ ...finder.in(text, true), start: edge(text, 'start'), end: edge(text, 'end') });
    const readAll = async (sub: BrainEngine['executeRaw'], shas: readonly string[]) => {
      const pieces = new Map<string, Piece>();
      for (let at = 0; at < shas.length; at += 50) {
        inTime();
        for (const [sha, bytes] of await readPieces(sub, sourceId, shas.slice(at, at + 50))) pieces.set(sha, piece(utf8.decode(bytes)));
      }
      return pieces;
    };
    await read('stored_segments', async sub => {
      const at: Record<PieceBody['kind'], string> = { live: 'pages', trashed: 'trashed_pages', version: 'page_versions', retired: 'page_segment_texts', staged: 'unfinished_uploads' };
      for (let after = 0; ;) {
        const batch = await listPieceBodies(sub, sourceId, after);
        if (!batch) break;
        after = batch.last;
        const pieces = await readAll(sub, [...new Set(batch.bodies.flatMap(b => b.pieces))]);
        for (const body of batch.bodies) {
          await faultPoint('purge:marker_page', { sourceId, slug: body.slug ?? '' });
          const joined = new Joined(finder);
          for (const sha of body.pieces) joined.add(pieces.get(sha)!);
          hit(at[body.kind], body.slug, joined.end());
        }
      }
      for (let after = ''; ;) {
        const shas = await listLoosePieces(sub, sourceId, after);
        for (const text of (await readAll(sub, shas)).values()) { const joined = new Joined(finder); joined.add(text); hit('page_segment_texts', null, joined.end()); }
        if (shas.length < 500) break;
        after = shas.at(-1)!;
      }
    });
    await read('unfinished_uploads', async sub => {
      for (const upload of await listUploads(sub, sourceId)) {
        const joined = new Joined(finder), text = new TextDecoder();
        for (let part = await readUploadPart(sub, upload.id, -1); part; part = await readUploadPart(sub, upload.id, part.part_no)) { inTime(); joined.add(piece(text.decode(part.body, { stream: true }))); }
        hit('unfinished_uploads', upload.slug, joined.end());
      }
    });
  };
  await (input.restore ? engine.transaction(database) : engine.transaction(async tx => {
    await readOneSnapshot(tx.executeRaw.bind(tx));
    await database(tx);
  }, { readOnly: true })).catch((error: unknown) => { out.places.push(unchecked('every_place', reasonOf(error))); });

  const folder = await sourcePageFolder(engine, sourceId), root = input.restore ? input.restore.folder(folder?.path ?? null, sourceId) : folder?.path;
  if (root) {
    try {
      if (!isOnThisHost(root)) throw new SearchStopped('folder_not_on_this_host');
      for await (const { path, bytes } of readEveryMarkdownFile(root)) {
        inTime();
        if (folder?.shared && path.startsWith('.sources/')) continue;
        const text = bytes.toString('utf8'), held = finder.in(text), slug = input.rewriting?.get(path);
        // The purge's queued file rewrite removes the fact's own row; what else the file says stays.
        hit('page_files', path, held.quoted && slug !== undefined ? finder.in(await dropPurgedFenceRows(engine, sourceId, text, slug)) : held);
      }
    } catch (error) {
      out.places.push(unchecked('page_files', error instanceof SearchStopped ? error.message : getCode(error) ?? 'unreadable'));
    }
  }
  const withheld = new Set(out.withheld);
  const named = (name: string) => {
    const states = (part: string) => { if (namer.states(part)) withheld.add(nameHash(part)); return withheld.has(nameHash(part)); };
    return withoutWithheld(name, states);
  };
  for (const [place, at] of hits) {
    const where = [...at.where].sort().map(named).slice(0, 20);
    out.places.push({ place, status: 'found', holds: at.linked && at.quoted ? 'both' : at.linked ? 'linked' : 'quoted', where, count: at.count, say: saying(place, list(where, at.count)) });
  }
  out.separate = out.separate.map(s => ({ ...s, about: s.about === null ? null : named(s.about) }));
  // The answer also names the page folder, the pages whose files wait for their rewrite, and those whose entries the purge deletes.
  for (const name of [...input.rewriting?.values() ?? [], ...input.planned ?? [], ...folder ? [folder.path] : []]) named(name);
  out.withheld = [...withheld];
  out.places.sort((a, b) => a.status === b.status ? ORDER(a.place) - ORDER(b.place) || (a.place < b.place ? -1 : 1) : a.status === 'found' ? -1 : 1);
  return out;
}
const WITHHELD = '(a name that states the fact)';
function withoutWithheld(name: string, states: (part: string) => boolean): string {
  const dir = posix.dirname(name), inDir = dir !== '.' && states(dir);
  return !states(name) && !inDir ? name : dir === '.' || inDir ? WITHHELD : `${dir}/${WITHHELD}`;
}
/** A page name as an answer may show it: withheld when an earlier search with the fact's text found that it states the fact. */
export const shownName = (name: string, withheld: readonly string[]): string => withoutWithheld(name, part => withheld.includes(nameHash(part)));
const nameHash = (name: string) => createHash('sha256').update(name).digest('hex');
const FIRST = ['pages', 'timeline_entries', 'trashed_pages', 'page_versions', 'page_files', 'persistence_requests', 'queued_writes'];
const ORDER = (place: string) => { const at = FIRST.indexOf(place); return at < 0 ? FIRST.length : at; };

/** What an earlier full search found or could not read, with what a search without the text found since. Nothing of the earlier answer is dropped. */
export function withKept(kept: readonly PurgePlace[], now: readonly PurgePlace[]): PurgePlace[] {
  const out = kept.map(p => ({ ...p }));
  for (const place of now) {
    const before = out.find(p => p.place === place.place && p.status === place.status);
    if (!before) { out.push(place); continue; }
    if (place.status === 'unchecked') continue;
    const where = [...new Set([...before.where, ...place.where])].slice(0, 20), count = Math.max(before.count, place.count, where.length);
    Object.assign(before, { holds: before.holds === place.holds ? place.holds : 'both', where, count, say: saying(place.place, list(where, count)) });
  }
  return out;
}

/** What a printed command needs to reach this source: nothing for the default one. */
export const sourceArgs = (source: string | undefined): string[] => source === undefined || source === 'default' ? [] : ['--source', source];

/** Plain words for the user: `message` says what the search found and where, `next` what they can do. */
export function describePlaces(places: readonly PurgePlace[], opts: { again?: string; source?: string; separate?: readonly SeparateFact[] } = {}): { message: string; next: string[] } {
  const found = places.filter(p => p.status === 'found'), open = places.filter(p => p.status === 'unchecked'), others = opts.separate ?? [], from = sourceArgs(opts.source).map(a => ` ${a}`).join('');
  const at = new Set(found.map(p => p.place)), message: string[] = [], next: string[] = [];
  message.push(found.length ? `GBrain found its wording, or a mention of its id, in ${joined(found.map(p => p.say))}; there may be other places.` : 'GBrain looked for other copies and found none, but there may be some.');
  if (open.length) message.push(`GBrain could not check ${joined(open.map(p => p.say))} (${[...new Set(open.map(p => p.reason))].join(', ')}).`);
  if (['access_tokens', 'oauth_clients', 'sources'].some(p => at.has(p))) message.push('A purge never changes a token, client or source: it keeps its name until its owner renames or removes it.');
  if (others.length) message.push(`The same statement is also saved as a separate fact about ${list(others.slice(0, 20).map(s => `${s.about ?? 'a private record'} (fact ${s.id})`), others.length)}, which this purge did not remove.`);
  message.push(NOT_SEARCHED);
  if (at.has('pages') || at.has('page_files')) next.push('Look at each page or file named above, and edit the wording out if it is the fact and not only a mention.');
  if (at.has('facts')) next.push('List the facts that still say it with gbrain forget --purge --match "<the fact\'s text>"' + from + ', and purge or edit each one.');
  if (at.has('timeline_entries')) next.push('Once no page carries the entry, run gbrain extract timeline --prune-orphans' + from.replace('--source', '--source-id') + '.');
  if (at.has('trashed_pages')) next.push('Purge a trashed page you no longer need with the command that gbrain delete <slug> --purge --dry-run' + from + ' prints.');
  if (at.has('queued_writes')) next.push('Let the queued write finish, then edit its page.');
  if (opts.again && places.length) next.push(`To look again, run ${opts.again} --match "<the fact's text>"; GBrain does not keep purged wording, so only you can supply it.`);
  if (others.length) next.push(`To see whose fact that is, run gbrain forget ${others.length === 1 ? others[0]!.id : '<id>'} --purge --dry-run${from}${others.length === 1 ? '' : ' with one of those ids'}, which changes nothing; without --dry-run it purges that fact too.`);
  return { message: message.join(' '), next };
}
const joined = (parts: readonly string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join('; ')}; and ${parts.at(-1)}`;

/** What the last full search left open, without the claim. */
export interface PurgeCheck { quoted: PurgePlace[]; withheld?: string[] }
/** A place that only names the fact's id is searched for again each time; anything else stays until a search with the text. */
export const keptPlaces = (places: readonly PurgePlace[]): PurgePlace[] => places.filter(p => p.holds !== 'linked');

const CHECK_KEY = 'purge_fact.check.';
export const SEARCH_DID_NOT_FINISH = 'search_did_not_finish';
/** Written in the purge's own transaction, so a purge whose process died before its search never reads as checked. */
export const openPurgeCheck = (tx: BrainEngine, request: string) => savePurgeCheck(tx, request, { places: [unchecked('every_place', SEARCH_DID_NOT_FINISH)], withheld: [] });
/** Every purge keeps its check: a request without one was purged by a version that never searched every place. */
export const savePurgeCheck = (engine: BrainEngine, request: string, { places, withheld }: Omit<PlaceSearch, 'separate'>) =>
  engine.setConfig(`${CHECK_KEY}${request}`, JSON.stringify({ quoted: keptPlaces(places), withheld } satisfies PurgeCheck));
export async function readPurgeCheck(engine: BrainEngine, request: string): Promise<PurgeCheck> {
  const raw = await engine.readStoredConfigValue(`${CHECK_KEY}${request}`);
  return raw ? JSON.parse(raw) as PurgeCheck : { quoted: [unchecked('every_place', 'purged_by_an_older_version')] };
}

/** Records purged fact ids so no write or extraction files an entry linked to them again (timeline.ts notPurgedMirrorSql). Runs under the source's lock. */
export async function recordPurgedFacts(tx: BrainEngine, sourceId: string, factIds: readonly number[]): Promise<void> {
  if (!factIds.length) return;
  const known = (await tx.readStoredConfigValue(`${PURGED_FACT_IDS_KEY}${sourceId}`) ?? '').split(',').filter(Boolean).map(Number);
  await tx.setConfig(`${PURGED_FACT_IDS_KEY}${sourceId}`, `,${[...new Set([...known, ...factIds])].sort((a, b) => a - b).join(',')},`);
  await skipPurgedFactIds(tx);
}

/** Before a migration copies anything a purged fact's id keeps out. */
export async function copyPurgedFactIds(source: BrainEngine, target: BrainEngine): Promise<void> {
  for (const row of await readConfigWithPrefix(source.executeRaw.bind(source), PURGED_FACT_IDS_KEY)) await target.setConfig(row.key, row.value);
}

/** A restored or migrated brain counts fact ids on from its highest row: a new fact must not get a purged fact's id. */
export async function skipPurgedFactIds(tx: BrainEngine): Promise<void> {
  await advanceFactIds(tx.executeRaw.bind(tx), PURGED_FACT_IDS_KEY);
}
