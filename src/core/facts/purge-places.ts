/**
 * One list of every place that can still hold a purged fact's words, searched by one piece of code. A purge receipt,
 * `gbrain forget --purge --status`, a restore's purge replay and `gbrain doctor` all ask it, and a purge is `complete`
 * only when it read every place and found nothing.
 *
 * The list is the deletion inventory (every table with memory text), plus the bodies stored in segments, which are read
 * whole because a stored cut can split a line, plus the source's page files. It looks for two things: an entry linked to
 * the fact by its exact id (a line reading `fact_id=<id>`), which needs no claim text, and the claim's own words when
 * the caller still has them. `--status` and `gbrain doctor` have only the ids, so what the last full search found is kept
 * (`readPurgeCheck`), without the words, until someone supplies them again.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { getCode } from '../retry-matcher.ts';
import { readSegmentedBody } from '../page-body/ingest.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { PURGED_FACT_IDS_KEY } from '../engine-sql/timeline.ts';
import { mirroredFactTimelineDetails } from '../engine-sql/facts-purge.ts';
import { linkedEntryPatterns, listPurgePlaceBodies, listPurgePlaceTables, listPurgePlaceVersionBodies, readOneSnapshot, readSeparateFacts, searchPurgePlaceTable, squashBlanks, type PlaceBody, type PlaceNeedles, type PlaceTable } from '../engine-sql/purge-places.ts';

/** A place that holds the words (`found`) or was not read to its end (`unchecked`, with the `reason`). */
export interface PurgePlace {
  place: string;
  status: 'found' | 'unchecked';
  /** `linked`: an entry reading `fact_id=<id>`. `quoted`: the claim's own words. */
  holds?: 'linked' | 'quoted';
  /** Where, 20 at most: page slugs, or file paths for `page_files`. */
  where: string[];
  /** Pages (or rows, for a table without pages) that hold it. */
  count: number;
  reason?: string;
  /** Plain words: what may still be readable, and where. */
  say: string;
}
export interface PlaceSearch {
  places: PurgePlace[];
  /** Tables read to their end. */
  checked: string[];
  /** Files of the purged pages that hold the words until the purge's file rewrite has run, with the bytes they had. */
  awaiting: Array<{ path: string; sha256: string }>;
  /** Other entities the same statement is saved about as a fact of its own: this purge did not ask for those, so they stay and do not keep it open. */
  separate: string[];
}

/** The search decides completion, so its budget is large enough to read a whole brain; past it, what is left is `unchecked`. */
export const PURGE_PLACE_BUDGET_MS = 600_000;
let budgetMs = PURGE_PLACE_BUDGET_MS;
/** Test seam: shrink the search's budget (null restores it). */
export function __setPurgePlaceBudgetForTests(ms: number | null): void { budgetMs = ms ?? PURGE_PLACE_BUDGET_MS; }
class SearchStopped extends Error {}

const list = (names: readonly string[], count: number) => names.length ? `${names.join(', ')}${count > names.length ? ` and ${count - names.length} more` : ''}` : `${count} row(s)`;
const NAMES: Record<string, (where: string) => string> = {
  pages: w => `the page text of ${w}`,
  trashed_pages: w => `the trashed page ${w}, which can still be restored`,
  page_versions: w => `saved versions of ${w}`,
  persistence_requests: w => `the record of the write that added it to ${w} (gbrain write-request shows it)`,
  queued_writes: w => `a write to ${w} that is still queued and will publish it`,
  timeline_entries: w => `the timeline of ${w}`,
  content_chunks: w => `the search index of ${w}`,
  page_segment_texts: () => 'stored page segments no page uses any more',
  page_files: w => `the file ${w}`,
  facts: w => `other facts of ${w}`,
};
const saying = (place: string, where: string) => NAMES[place]?.(where) ?? `the ${place} table${/row\(s\)$/.test(where) ? ` (${where})` : `, for ${where}`}`;
export const unchecked = (place: string, reason: string, where: string[] = []): PurgePlace => ({ place, status: 'unchecked', where, count: 0, reason,
  say: `${place === 'page_files' ? `the page files${where.length ? ` under ${where.join(', ')}` : ''}` : place === 'every_place' ? 'every place GBrain stores text' : NAMES[place]?.('the source\'s pages') ?? `the ${place} table`}` });

/** Whether a line of the segmented body reads one of `markers`, or a region of it states one of `words`; a line or a word split by a segment cut is joined, one split by a region is not. */
async function segmentedBodyHolds(engine: BrainEngine, sourceId: string, body: PlaceBody, markers: ReadonlySet<string>, words: readonly string[], inTime: () => void): Promise<{ linked: boolean; quoted: boolean }> {
  const longest = Math.max(0, ...[...markers].map(m => m.length)), keep = Math.max(1, ...words.map(w => w.length)) - 1;
  const utf8 = new TextDecoder();
  let open = '', tail = '', region: string | null = null, linked = false, quoted = false;
  for await (const part of readSegmentedBody(engine, Number(body.page_id), sourceId, body.generation === null ? {} : { generation: Number(body.generation) })) {
    inTime();
    if (part.region !== region) {
      linked ||= markers.has(open.trim());
      open = tail = '';
      region = part.region;
    }
    const text = utf8.decode(part.bytes);
    if (words.length) {
      const joined = squashBlanks(tail + text.toLowerCase());
      quoted ||= words.some(w => joined.includes(w));
      tail = keep ? joined.slice(-keep) : '';
    }
    const lines = (open + text).split('\n');
    const last = lines.pop()!;
    linked ||= lines.some(line => markers.has(line.trim()));
    // An unfinished line keeps only what can still decide it, so a body without line breaks stays bounded.
    const kept = last.trim();
    open = kept.length > longest ? '#'.repeat(longest + 1) : kept && /\s$/.test(last) ? `${kept} ` : kept;
  }
  return { linked: linked || markers.has(open.trim()), quoted };
}

/** A claim as it is looked for in text whose blanks are squashed: lower case, single spaces. */
const quotable = (claims: readonly string[]) => claims.map(c => squashBlanks(c.trim().toLowerCase()));

const MARKDOWN = /\.(md|mdx|markdown)$/i;
async function* markdownFiles(dir: string): AsyncIterable<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(path);
    else if (entry.isFile() && MARKDOWN.test(entry.name)) yield path;
  }
}

/** The Markdown files under `root` that hold a needle. Every one is read; an unreadable tree or file throws. */
export async function searchPageFiles(root: string, factIds: readonly number[], claims: readonly string[], inTime: () => void = () => {}): Promise<Array<{ path: string; sha256: string; linked: boolean; quoted: boolean }>> {
  const markers = new Set(mirroredFactTimelineDetails(factIds)), words = quotable(claims);
  const hits: Array<{ path: string; sha256: string; linked: boolean; quoted: boolean }> = [];
  for await (const file of markdownFiles(root)) {
    inTime();
    const bytes = await readFile(file).catch((error: unknown) => { if (getCode(error) === 'ENOENT') return null; throw error; });
    if (!bytes) continue;
    const text = bytes.toString('utf8');
    const linked = text.includes('fact_id=') && text.split('\n').some(line => markers.has(line.trim()));
    const lower = words.length ? squashBlanks(text.toLowerCase()) : '';
    const quoted = words.some(w => lower.includes(w));
    if (linked || quoted) hits.push({ path: relative(root, file).split(sep).join('/'), sha256: createHash('sha256').update(bytes).digest('hex'), linked, quoted });
  }
  return hits;
}

export interface PlaceSearchInput {
  sourceId: string;
  factIds: readonly number[];
  /** The purge, as its tombstones name it: whose fact it was (`readSeparateFacts`). */
  request?: string;
  /** The claim as each store writes it (plain, and as a fence cell); none when only the ids are known. */
  claims?: readonly string[];
  /** The source's checkout, null for none. */
  root: string | null;
  /** Files whose rewrite by this purge is still queued: a hit there is `awaiting`, not found. */
  rewriting?: ReadonlySet<string>;
  /** A restore searches whole, inside its own transaction, apart from the tables a step after its commit still sweeps. */
  restore?: { sweptLater: ReadonlySet<string> };
}

/**
 * Reads every place. The database is read in one snapshot, so a page that moves between inline and segmented storage
 * meanwhile is seen in one of them. A place the budget, a permission or a missing checkout kept it from reading is
 * `unchecked`: the answer is then not proof of absence.
 */
export async function searchPurgePlaces(engine: BrainEngine, input: PlaceSearchInput): Promise<PlaceSearch> {
  const { sourceId, factIds } = input, claims = [...new Set((input.claims ?? []).filter(c => c.trim()))];
  const deadline = performance.now() + budgetMs;
  const inTime = () => { if (!input.restore && performance.now() >= deadline) throw new SearchStopped('time_limit'); };
  const words = quotable(claims);
  const markers = new Set(mirroredFactTimelineDetails(factIds));
  const needles: PlaceNeedles = { linked: linkedEntryPatterns([...markers]), claims: claims.map(c => squashBlanks(c.trim())), quoted: [...new Set(claims.flatMap(c => [c.trim(), JSON.stringify(c.trim()).slice(1, -1)]).map(squashBlanks))] };
  const out: PlaceSearch = { places: [], checked: [], awaiting: [], separate: [] };
  if (!markers.size && !claims.length) return out;
  const kept = { pages: new Set<string>(), files: new Set<string>() };
  const hits = new Map<string, { where: Set<string>; count: number; linked: boolean }>();
  const hit = (place: string, where: string | null, linked: boolean, rows = 1) => {
    if (!linked && where !== null && (place === 'page_files' ? kept.files : kept.pages).has(where)) return;
    const at = hits.get(place) ?? { where: new Set<string>(), count: 0, linked: false };
    if (where === null) at.count += rows; else if (!at.where.has(where)) { at.where.add(where); at.count++; }
    at.linked ||= linked;
    hits.set(place, at);
  };
  const stopped = (error: unknown): string | null => error instanceof SearchStopped || getCode(error) === '57014' ? 'time_limit' : getCode(error) === '42501' ? 'permission_denied' : null;

  const database = async (tx: BrainEngine) => {
    const bound = async () => { inTime(); if (!input.restore) await tx.setPurgeProbeTimeout(Math.max(1, Math.ceil(deadline - performance.now()))); };
    const raw = tx.executeRaw.bind(tx);
    await bound();
    const tables = await listPurgePlaceTables(raw);
    if (input.request && claims.length) {
      const separate = await readSeparateFacts(raw, sourceId, input.request, claims);
      out.separate = separate.about;
      kept.pages = new Set(separate.pages); kept.files = new Set(separate.files);
    }
    // A table the search cannot read leaves the others readable: each statement runs in a savepoint of its own.
    const read = async (place: string, fn: (sub: BrainEngine) => Promise<void>) => {
      try { await bound(); await tx.transaction(fn); out.checked.push(place); } catch (error) {
        const reason = stopped(error);
        if (!reason || input.restore) throw error;
        out.places.push(unchecked(place, reason));
      }
    };
    for (const table of tables) if (!input.restore?.sweptLater.has(table.table)) await read(table.table, async sub => {
      for (const row of await searchPurgePlaceTable(sub.executeRaw.bind(sub), table, sourceId, needles, [...kept.pages])) {
        const place = row.state === 'trashed' ? 'trashed_pages' : row.state === 'queued' ? 'queued_writes' : table.table;
        hit(place, row.slug, row.linked, row.rows);
        if (row.total > 20 && row.slug !== null) hits.get(place)!.count = Math.max(hits.get(place)!.count, row.total);
      }
    });
    const has = (name: string): PlaceTable | undefined => tables.find(t => t.table === name);
    if (!has('page_body_manifest')) return;
    await read('segmented_pages', async sub => {
      for (let after = 0; ;) {
        const bodies = await listPurgePlaceBodies(sub.executeRaw.bind(sub), sourceId, after);
        for (const body of bodies) {
          await faultPoint('purge:marker_page', { sourceId, slug: body.slug });
          const holds = await segmentedBodyHolds(sub, sourceId, body, markers, words, inTime);
          if (holds.linked || holds.quoted) hit(body.trashed ? 'trashed_pages' : 'pages', body.slug, holds.linked);
        }
        if (bodies.length < 500) break;
        after = Number(bodies.at(-1)!.page_id);
      }
    });
    await read('segmented_versions', async sub => {
      for (let page = 0, generation = 0; ;) {
        const bodies = await listPurgePlaceVersionBodies(sub.executeRaw.bind(sub), sourceId, page, generation);
        for (const body of bodies) {
          const holds = await segmentedBodyHolds(sub, sourceId, body, markers, words, inTime);
          if (holds.linked || holds.quoted) hit('page_versions', body.slug, holds.linked);
        }
        if (bodies.length < 500) break;
        page = Number(bodies.at(-1)!.page_id); generation = Number(bodies.at(-1)!.generation);
      }
    });
  };
  if (input.restore) await database(engine);
  else {
    await engine.transaction(async tx => {
      await readOneSnapshot(tx.executeRaw.bind(tx));
      await database(tx);
    }, { readOnly: true }).catch((error: unknown) => {
      const reason = stopped(error);
      if (!reason) throw error;
      out.places.push(unchecked('every_place', reason));
    });
  }

  if (input.root) {
    try {
      if (!existsSync(input.root)) throw new SearchStopped('checkout_not_on_this_host');
      for (const file of await searchPageFiles(input.root, factIds, claims, inTime)) {
        if (input.rewriting?.has(file.path) && !file.linked) out.awaiting.push({ path: file.path, sha256: file.sha256 });
        else hit('page_files', file.path, file.linked);
      }
      out.checked.push('page_files');
    } catch (error) {
      out.places.push(unchecked('page_files', error instanceof SearchStopped ? error.message : getCode(error) ?? 'unreadable', [input.root]));
    }
  }
  for (const [place, at] of hits) {
    const where = [...at.where].sort().slice(0, 20);
    out.places.push({ place, status: 'found', holds: at.linked ? 'linked' : 'quoted', where, count: at.count, say: saying(place, list(where, at.count)) });
  }
  out.places.sort((a, b) => a.status === b.status ? ORDER(a.place) - ORDER(b.place) || (a.place < b.place ? -1 : 1) : a.status === 'found' ? -1 : 1);
  return out;
}
const FIRST = ['pages', 'timeline_entries', 'trashed_pages', 'page_versions', 'page_files', 'persistence_requests', 'queued_writes'];
const ORDER = (place: string) => { const at = FIRST.indexOf(place); return at < 0 ? FIRST.length : at; };

/** Plain words for the user: `message` says what was removed and what may remain and where, `next` what they can do. Both empty when nothing is open. */
export function describePlaces(places: readonly PurgePlace[], opts: { again?: string; dryRun?: boolean; separate?: readonly string[] } = {}): { message: string; next: string[] } {
  const separate = opts.separate?.length ? `The same statement is also saved as a separate fact about ${list(opts.separate.slice(0, 20), opts.separate.length)}, which this purge did not remove; purge that fact too if it should go.` : '';
  if (!places.length) return { message: separate, next: [] };
  const found = places.filter(p => p.status === 'found'), open = places.filter(p => p.status === 'unchecked');
  const message: string[] = [], next: string[] = [], at = new Set(found.map(p => p.place));
  if (found.length) message.push(`${opts.dryRun ? 'The purge will remove the fact, but its wording may' : 'The fact was removed, but its wording may still'} appear in ${joined(found.map(p => p.say))}.`);
  if (open.length) message.push(`${found.length ? 'GBrain also' : opts.dryRun ? 'GBrain' : 'The fact was removed, but GBrain'} could not check ${joined(open.map(p => p.say))} (${[...new Set(open.map(p => p.reason))].join(', ')}), so its wording may still be readable there.`);
  if (['page_versions', 'persistence_requests', 'page_segment_texts'].some(p => at.has(p))) message.push('GBrain cannot remove the wording from saved versions, write records or stored segments yet, so treat it as readable there.');
  if (at.has('pages') || at.has('page_files')) next.push('Edit the wording out of each page or file named above.');
  if (at.has('facts')) next.push('List the facts that still say it with gbrain forget --purge --match "<the fact\'s text>", and purge or edit each one.');
  if (at.has('timeline_entries')) next.push('Once no page carries the entry, run gbrain extract timeline --prune-orphans.');
  if (at.has('trashed_pages')) next.push('Purge a trashed page you no longer need with gbrain delete <slug> --purge.');
  if (at.has('queued_writes')) next.push('Let the queued write finish, then edit its page.');
  if (opts.again) next.push(places.every(p => p.holds === 'linked') ? `Then check again with ${opts.again}.`
    : `Then check again with ${opts.again} --match "<the fact's text>"; GBrain does not keep purged wording, so only you can supply it.`);
  if (separate) message.push(separate);
  return { message: message.join(' '), next };
}
const joined = (parts: readonly string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join('; ')}; and ${parts.at(-1)}`;

/** What the last full search left open, without the claim: places holding the claim's words or not read, and files waiting for their rewrite. */
export interface PurgeCheck { quoted: PurgePlace[]; awaiting: PlaceSearch['awaiting']; separate?: string[] }
/** A linked entry needs no claim text, so it is searched for again each time instead of being kept. */
export const keptPlaces = (places: readonly PurgePlace[]): PurgePlace[] => places.filter(p => p.holds !== 'linked');

const CHECK_KEY = 'purge_fact.check.';
/** Written in the purge's own transaction, so a purge whose process died before its search never reads as checked. */
export const openPurgeCheck = (tx: BrainEngine, request: string) => savePurgeCheck(tx, request, { quoted: [unchecked('every_place', 'search_did_not_finish')], awaiting: [] });
/** Every purge keeps its check: a request without one was purged by a version that never searched every place. */
export const savePurgeCheck = (engine: BrainEngine, request: string, check: PurgeCheck) => engine.setConfig(`${CHECK_KEY}${request}`, JSON.stringify(check));
export async function readPurgeCheck(engine: BrainEngine, request: string): Promise<PurgeCheck> {
  const raw = await engine.readStoredConfigValue(`${CHECK_KEY}${request}`);
  return raw ? JSON.parse(raw) as PurgeCheck : { quoted: [unchecked('every_place', 'purged_by_an_older_version')], awaiting: [] };
}

/** Records purged fact ids so no write or extraction files an entry linked to them again (timeline.ts notPurgedMirrorSql). Runs under the source's lock. */
export async function recordPurgedFacts(tx: BrainEngine, sourceId: string, factIds: readonly number[]): Promise<void> {
  if (!factIds.length) return;
  const known = (await tx.readStoredConfigValue(`${PURGED_FACT_IDS_KEY}${sourceId}`) ?? '').split(',').filter(Boolean).map(Number);
  await tx.setConfig(`${PURGED_FACT_IDS_KEY}${sourceId}`, `,${[...new Set([...known, ...factIds])].sort((a, b) => a - b).join(',')},`);
}

/** Files that waited for the purge's rewrite and still have the bytes that held the claim. */
export async function stillAwaiting(root: string | null, awaiting: PurgeCheck['awaiting']): Promise<PurgePlace[]> {
  const same: string[] = [];
  for (const file of awaiting) {
    const bytes = root ? await readFile(join(root, file.path)).catch((error: unknown) => { if (getCode(error) === 'ENOENT') return null; throw error; }) : null;
    if (bytes && createHash('sha256').update(bytes).digest('hex') === file.sha256) same.push(file.path);
  }
  const where = same.slice(0, 20);
  return same.length ? [{ place: 'page_files', status: 'found', holds: 'quoted', where, count: same.length, say: saying('page_files', list(where, same.length)) }] : [];
}
