/**
 * #8819: whether a page's `## Facts` fence ever held a fact row. A writer that retires the fact rows a fence no longer
 * holds (the page publication's projection, the extract_facts reconcile) may retire only a row some fence held at the
 * same row number, claim and visibility: a fact_fence generation of the page recorded it, the page body the writer read
 * carried it, or a stored version of the page did. Any other row attached to the page with a row number (a put_page
 * row, or one an older writer stamped) was never in the fence, so no fence edit can have withdrawn it; it stays active.
 * #13212, #13283: every takes writer asks the same of a page's takes fence before it deletes, replaces or grades a take (splitStoredTakes).
 */
import type { BrainEngine } from '../engine.ts';
import { scanCanonicalFences } from '../fence-repair/refusal.ts';
import { extractFactsFromFenceText } from '../facts/extract-from-fence.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN, type ParsedTake, type ParseResult } from '../takes-fence.ts';
import { factRowIdentity, fenceOwnerKey, fenceRowKey, FACT_FENCE_KIND, publishFenceGeneration, takeRowIdentity, TAKE_FENCE_KIND, type FenceRead } from './fence.ts';
import { takeFenceItems, unstoredTakeItems } from './adapters/take-rows.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { bodyUnread, isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { segmentedFactsFenceView } from '../page-body/segment-facts.ts';
import { parseTakesFenceBlocks, type StreamedTakes } from '../page-body/segment-takes.ts';
import type { BodyStorage } from '../page-body/types.ts';

export interface FenceRowRef { id: number; row_num: number | null; fact: string; visibility: string }
export interface FenceBody { id?: number | string | null; compiled_truth?: string | null; timeline?: string | null; body_storage?: string | null }

/** Stored versions read per batch, and at most in all, newest first. */
const VERSION_BATCH = 50;
const VERSIONS_MAX = 1000;

const rowKey = (row: { row_num: number | null; fact: string; visibility?: string | null }) => `${Number(row.row_num)}\u0000${row.fact}\u0000${row.visibility ?? 'private'}`;

/** The (row number, claim, visibility) of every row a body's facts fence holds; nothing for a body that was not read whole. */
export function fenceRowKeys(body: FenceBody, slug: string, sourceId: string): Set<string> {
  if (bodyUnread(body) || body.compiled_truth == null) return new Set();
  const scan = scanCanonicalFences({ compiled_truth: body.compiled_truth, timeline: body.timeline ?? '', slug });
  return new Set(extractFactsFromFenceText(scan.facts, slug, sourceId).map(rowKey));
}

/** fenceRowKeys of a stored page, a segmented one read from the runs that hold its fence markers. */
export async function pageFenceRowKeys(db: BrainEngine, page: FenceBody, slug: string, sourceId: string): Promise<Set<string>> {
  if (!bodyUnread(page) && (!isSegmentedPage(page as { body_storage?: 'segmented' | null }) || page.compiled_truth != null)) {
    return fenceRowKeys(page, slug, sourceId);
  }
  const view = await segmentedFactsFenceView(db, { id: Number(page.id), slug, source_id: sourceId });
  return new Set(extractFactsFromFenceText([...view.body.facts, ...view.timeline.facts], slug, sourceId).map(rowKey));
}

interface StoredVersion { id: number; compiled_truth: string | null; timeline: string | null; replaced_at: number }

/** The page's stored versions whose body holds `marker`, newest first; ends with null when older ones were left unread (VERSIONS_MAX). */
async function* fenceVersions(db: BrainEngine, sourceId: string, slug: string, marker: string): AsyncGenerator<StoredVersion | null> {
  let before: number | null = null;
  for (let read = 0; ; read += VERSION_BATCH) {
    if (read >= VERSIONS_MAX) { yield null; return; }
    const versions: StoredVersion[] = await db.executeRaw(`SELECT v.id, v.compiled_truth, v.timeline, extract(epoch FROM v.snapshot_at)::float8 AS replaced_at FROM page_versions v
        JOIN pages p ON p.id = v.page_id
       WHERE p.source_id = $1 AND p.slug = $2 AND ($3::bigint IS NULL OR v.id < $3::bigint)
         AND (strpos(v.compiled_truth, $5) > 0 OR (v.compiled_truth IS NOT NULL AND strpos(COALESCE(v.timeline, ''), $5) > 0))
       ORDER BY v.id DESC LIMIT $4`, [sourceId, slug, before, VERSION_BATCH, marker]);
    yield* versions;
    if (versions.length < VERSION_BATCH) return;
    before = Number(versions[versions.length - 1]!.id);
  }
}

/**
 * The ids of `rows` some fence of the page held (see the module comment). `complete` is false when stored versions were
 * left unread (more than VERSIONS_MAX, or a version stored without a body, as a segmented page's are), so a row outside
 * `held` was only not found, not proven absent. `prior` is pageFenceRowKeys of the body the writer replaces.
 */
export async function factsFenceHeld(db: BrainEngine, input: { sourceId: string; slug: string; rows: readonly FenceRowRef[]; prior?: ReadonlySet<string> | null }):
  Promise<{ held: Set<number>; complete: boolean }> {
  const { sourceId, slug } = input;
  const held = new Set<number>();
  const open = () => input.rows.filter(row => row.row_num != null && !held.has(Number(row.id)));
  if (!open().length) return { held, complete: true };
  const keyOf = (row: FenceRowRef) => fenceRowKey(Number(row.row_num), factRowIdentity({ row_num: Number(row.row_num), fact: row.fact, visibility: row.visibility }));
  const recorded = new Set((await db.executeRaw<{ item_key: string }>(`SELECT DISTINCT i.item_key FROM derived_generation_items i
      JOIN derived_generations g ON g.id = i.generation_id
     WHERE g.source_id = $1 AND g.kind = $2 AND g.owner_key = $3 AND g.state <> 'held' AND i.action <> 'retired' AND i.item_key = ANY($4::text[])`,
  [sourceId, FACT_FENCE_KIND, fenceOwnerKey(slug), open().map(keyOf)])).map(row => row.item_key));
  for (const row of open()) if (recorded.has(keyOf(row))) held.add(Number(row.id));
  const markHeld = (keys: Set<string>) => { for (const row of open()) if (keys.has(rowKey(row))) held.add(Number(row.id)); };
  if (input.prior) markHeld(new Set(input.prior));
  let complete = !open().length || !(await db.executeRaw(`SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id
      WHERE p.source_id = $1 AND p.slug = $2 AND v.compiled_truth IS NULL LIMIT 1`, [sourceId, slug])).length;
  if (open().length) for await (const version of fenceVersions(db, sourceId, slug, 'gbrain:facts:')) {
    if (version === null) { complete = false; break; }
    markHeld(fenceRowKeys(version, slug, sourceId));
    if (!open().length) break;
  }
  return { held, complete };
}

/** The columns of a StoredTakeRef, read from `takes`. */
export const STORED_TAKE_COLUMNS = 'id, row_num, claim, kind, holder, extract(epoch FROM GREATEST(created_at, updated_at))::float8 AS stored_at, '
  + '(created_at = updated_at AND created_at = (SELECT p.updated_at FROM pages p WHERE p.id = takes.page_id)) AS with_page';

/** `with_page`: the take was added by the write that stored the page's current body, and not written since. */
export interface StoredTakeRef { id: number; row_num: number; claim: string; kind: string; holder: string; stored_at: number; with_page: boolean }

/**
 * The ids of the stored takes `rows` the page's takes fence once held, at the same row number, claim, kind and holder: its
 * live take_fence generation recorded it, the stored page body holds it, or a body that was replaced after the take was
 * last written did. A take the stored body's own write added is the body's row, whatever its claim says now. The
 * generation does not count for a take stored after it or for a number in `reserved`: `takes_remove` deletes a take and
 * reserves its number without a new generation, so the take there now may be another one. Any other take was stored in the
 * database only, or its history is gone or kept in segments: nothing shows that anyone removed it.
 */
export async function takesFenceHeld(db: BrainEngine, input: { sourceId: string; slug: string; rows: readonly StoredTakeRef[]; reserved: ReadonlySet<number> }): Promise<Set<number>> {
  const { sourceId, slug, rows, reserved } = input;
  if (!rows.length) return new Set();
  const keys = rows.filter(row => !reserved.has(Number(row.row_num))).map(row => ({ id: Number(row.id), key: fenceRowKey(Number(row.row_num), takeRowIdentity(row)) }));
  const recorded = new Set((await db.executeRaw<{ id: number }>(`SELECT t.id FROM jsonb_to_recordset($4::text::jsonb) AS k(id bigint, key text)
      JOIN takes t ON t.id = k.id
      JOIN derived_generations g ON g.source_id = $1 AND g.kind = $2 AND g.owner_key = $3 AND g.state = 'live' AND g.created_at >= t.created_at
      JOIN derived_generation_items i ON i.generation_id = g.id AND i.item_key = k.key AND i.action <> 'retired'`,
  [sourceId, TAKE_FENCE_KIND, fenceOwnerKey(slug), JSON.stringify(keys)])).map(row => Number(row.id)));
  let open = rows.map(row => ({ ...row, identity: takeRowIdentity(row) })).filter(row => !recorded.has(Number(row.id)));
  /** Reads one body for the takes that were already stored when it was replaced. */
  const read = (body: { compiled_truth?: string | null; timeline?: string | null }, replacedAt = Infinity) => {
    const takes = [body.compiled_truth, body.timeline].flatMap(section => { const parsed = parseTakesFence(section ?? ''); return [...parsed.takes, ...parsed.unreadRows ?? []]; }), listed = new Set(takes.map(fenceTakeIdentity));
    open = open.filter(row => row.stored_at >= replacedAt || !(listed.has(row.identity) || (replacedAt === Infinity && row.with_page && takes.some(t => t.rowNum === Number(row.row_num)))));
  };
  const page = open.length ? await db.getPage(slug, { sourceId }) : null;
  if (page && !isSegmentedPage(page)) read(page);
  if (open.length) for await (const version of fenceVersions(db, sourceId, slug, 'gbrain:takes:')) {
    if (version === null || !open.some(row => row.stored_at < version.replaced_at)) break;
    read(version, version.replaced_at);
    if (!open.length) break;
  }
  const left = new Set(open.map(row => Number(row.id)));
  return new Set(rows.map(row => Number(row.id)).filter(id => !left.has(id)));
}

/**
 * The highest take number in use on a page: its stored takes, the rows and reservations of the takes fence in either
 * section of its stored body, and its live take_fence generation. A take moved to a number above it is not removed by the
 * next write of the page, which drops the takes of every row that leaves the stored body, and no record of another take
 * matches it. Any writer that moves a take to a page numbers it from here.
 */
export async function highestTakeNumber(db: BrainEngine, page: { id: number; slug: string; source_id: string }): Promise<number> {
  const [row] = await db.executeRaw<{ highest: number }>(`SELECT GREATEST((SELECT max(row_num) FROM takes WHERE page_id = $1), (SELECT max(split_part(i.item_key, ':', 2)::int)
      FROM derived_generations g JOIN derived_generation_items i ON i.generation_id = g.id
     WHERE g.source_id = $2 AND g.kind = $3 AND g.owner_key = $4 AND g.state = 'live' AND i.item_key LIKE 'row:%'), 0)::int AS highest`, [page.id, page.source_id, TAKE_FENCE_KIND, fenceOwnerKey(page.slug)]);
  const fences = await storedTakesFences(db, page);
  return Math.max(Number(row!.highest), ...fences.flatMap(fence => [...fence.takes.map(t => t.rowNum), ...fence.reservedRowNums, ...(fence.unreadRows ?? []).map(t => t.rowNum)]));
}

/** The takes fence of each section of a page's stored body. */
export async function storedTakesFences(db: BrainEngine, page: { id: number; slug: string; source_id: string }): Promise<ParseResult[]> {
  const stored = await db.getPage(page.slug, { sourceId: page.source_id });
  return stored ? (await takesSections(db, stored)).map(read => read.parsed) : [];
}

/** The takes fence of the body and of the timeline of a page; a segmented body is read block by block (page-body/segment-takes.ts). */
export async function takesSections(db: BrainEngine, page: { id: number; slug: string; source_id: string; body_storage?: BodyStorage | null; compiled_truth: string | null; timeline?: string | null }): Promise<StreamedTakes[]> {
  if (isSegmentedPage(page)) return [await parseTakesFenceBlocks(bodyBlocks(db, page, { regions: ['truth'] }), page), await parseTakesFenceBlocks(bodyBlocks(db, page, { regions: ['timeline'] }), page)];
  return [page.compiled_truth ?? '', page.timeline ?? ''].map(text => ({ parsed: parseTakesFence(text), hasBegin: text.includes(TAKES_FENCE_BEGIN), hasMarker: text.includes('gbrain:takes:') }));
}

/**
 * The takes of every section of a page as one read; a number two sections use, listed or reserved for a removed take, is a
 * collision, and no row with it is read until one is renumbered.
 */
export function joinTakesSections(reads: readonly StreamedTakes[]): StreamedTakes {
  const listed = reads.flatMap(read => read.parsed.takes), warnings = reads.flatMap(read => read.parsed.warnings);
  const takes = new Map(listed.map(take => [take.rowNum, take]));
  const uses = reads.flatMap(read => [...new Set([...read.parsed.takes.map(take => take.rowNum), ...read.parsed.reservedRowNums])]);
  if (new Set(uses).size < uses.length) for (const rowNum of [...takes.keys()].filter(row => uses.filter(used => used === row).length > 1)) {
    warnings.push(`TAKES_ROW_NUM_COLLISION: duplicate row_num ${rowNum}`);
    takes.delete(rowNum);
  }
  return { parsed: { takes: [...takes.values()], warnings, reservedRowNums: reads.flatMap(read => read.parsed.reservedRowNums) },
    hasBegin: reads.some(read => read.hasBegin), hasMarker: reads.some(read => read.hasMarker) };
}

/** takeRowIdentity of a fence row as the takes table stores it. */
export const fenceTakeIdentity = (take: Pick<ParsedTake, 'rowNum' | 'claim' | 'kind' | 'holder'>) => takeRowIdentity({ row_num: take.rowNum, claim: sanitizeForJsonb(take.claim), kind: take.kind, holder: take.holder });

/** What a takes section lists and reserves. */
type ListedTakes = Pick<ParseResult, 'takes' | 'reservedRowNums'>;

/**
 * #13212, #13283: a stored take is the section's when its number, claim, kind and holder match what the page's takes
 * section lists or once listed (takesFenceHeld). Of the `stored` takes the section does not list as they are, `left` are
 * its own (their row was removed or changed) and `kept` are not: no writer deletes, replaces, renumbers or grades those.
 * `clashing` are the numbers of the section rows whose number a kept take has: those rows are not stored.
 */
export async function splitStoredTakes<T extends StoredTakeRef>(db: BrainEngine, page: { slug: string; source_id: string }, stored: readonly T[], listed: ListedTakes):
  Promise<{ left: T[]; kept: T[]; clashing: Set<number> }> {
  const now = new Map(listed.takes.map(take => [take.rowNum, fenceTakeIdentity(take)]));
  const rows = stored.filter(row => now.get(Number(row.row_num)) !== takeRowIdentity(row));
  const held = await takesFenceHeld(db, { sourceId: page.source_id, slug: page.slug, rows, reserved: new Set(listed.reservedRowNums) });
  const kept = rows.filter(row => !held.has(Number(row.id)));
  return { left: rows.filter(row => held.has(Number(row.id))), kept, clashing: new Set(kept.map(row => Number(row.row_num)).filter(row => now.has(row))) };
}

/** A row of a page's takes section that is not stored, because a stored take the section never listed has its number, and a number it can have. */
export interface UnstoredTake { row_num: number; free_row_num: number }

/** The section rows `clashing` with a free number for each, above every number the page uses (highestTakeNumber) and `listed` lists or reserves. */
export async function unstoredTakes(db: BrainEngine, page: { id: number; slug: string; source_id: string }, clashing: ReadonlySet<number>, listed?: ListedTakes): Promise<UnstoredTake[]> {
  if (!clashing.size) return [];
  let last = Math.max(await highestTakeNumber(db, page), ...(listed ? [...listed.takes.map(take => take.rowNum), ...listed.reservedRowNums] : []));
  return [...clashing].sort((a, b) => a - b).map(row_num => ({ row_num, free_row_num: ++last }));
}

/** What the person is told about a section row that is not stored. */
export const unstoredTakeLine = (slug: string, sourceId: string, { row_num, free_row_num }: UnstoredTake) => `Row #${row_num} of the takes section of ${slug}${sourceId === 'default' ? '' : ` (source ${sourceId})`} is not stored: `
  + `number ${row_num} belongs to another stored take that the section never listed, and that take was kept. Give the row a free number, such as ${free_row_num}, and save or sync the page; both are then stored.`;

/** A page write's report of its takes section (#13283): the rows it did not store, and the takes it kept though their number left the section. */
export function takeRowsAdvisory(slug: string, sourceId: string, projected: { takesNotStored?: readonly UnstoredTake[]; takesKept?: readonly number[] } | undefined): Record<string, unknown> {
  return { ...(projected?.takesNotStored?.length ? { takes_not_stored: { rows: projected.takesNotStored, why: projected.takesNotStored.map(row => unstoredTakeLine(slug, sourceId, row)).join(' ') } } : {}),
    ...(projected?.takesKept?.length ? { takes_kept: { rows: projected.takesKept, why: `The section no longer has row ${projected.takesKept.map(n => `#${n}`).join(', ')}, but the stored take with that number was kept: the section is not known to have listed that take. `
      + 'To remove it, list it once with its stored number, claim, kind and holder, save the page, then take the row out and save again.' } } : {}) };
}

/** The numbers of page `pageId`'s section rows that its live take_fence generation records as not stored. */
export async function recordedUnstoredTakes(db: BrainEngine, pageId: number): Promise<Set<number>> {
  const rows = await db.executeRaw<{ row_num: number }>(`SELECT split_part(i.item_key, ':', 2)::int AS row_num FROM pages p
      JOIN derived_generations g ON g.source_id = p.source_id AND g.kind = $2 AND g.owner_key = 'page:' || p.slug AND g.state = 'live'
      JOIN derived_generation_items i ON i.generation_id = g.id AND i.item_key LIKE 'unstored:%' AND i.action <> 'retired'
     WHERE p.id = $1`, [pageId, TAKE_FENCE_KIND]);
  return new Set(rows.map(row => Number(row.row_num)));
}

/**
 * Records what the page's section lists without deleting or replacing a take: the listed rows, every stored take that is
 * the section's (so a later edit of its row still finds it, though this generation replaces the one that listed it), and
 * the rows that are not stored.
 */
export async function recordTakesSection(tx: BrainEngine, page: { id: number; slug: string; source_id: string }, read: FenceRead, listed: ListedTakes, writer: string): Promise<void> {
  const stored = await tx.executeRaw<StoredTakeRef>(`SELECT ${STORED_TAKE_COLUMNS} FROM takes WHERE page_id = $1`, [page.id]);
  const { left, clashing } = await splitStoredTakes(tx, page, stored, listed);
  const items = [...takeFenceItems(listed.takes.filter(take => !clashing.has(take.rowNum))), ...takeFenceItems(left.map(row => ({ ...row, rowNum: Number(row.row_num) })))];
  await publishFenceGeneration(tx, { kind: TAKE_FENCE_KIND, sourceId: page.source_id, slug: page.slug, read,
    items: [...new Map(items.map(item => [item.key, item])).values(), ...unstoredTakeItems(listed.takes.filter(take => clashing.has(take.rowNum)))], retire: [], writer });
}

/**
 * The section rows of `sources` (one page with `slug`) that were not stored when their page was last written, each with a
 * free number, oldest first; `count` is all of them, `rows` at most `limit`. The page's live take_fence generation
 * records them (unstoredTakeItems), so a row is listed until a write of the page stores it or finds it gone.
 */
export async function listUnstoredTakes(db: BrainEngine, sources: readonly string[], opts: { slug?: string; limit?: number } = {}): Promise<{ count: number; rows: Array<UnstoredTake & { source_id: string; slug: string }> }> {
  const found = await db.executeRaw<{ id: number; source_id: string; slug: string; row_num: number }>(`SELECT p.id, p.source_id, p.slug, split_part(i.item_key, ':', 2)::int AS row_num
      FROM derived_generations g JOIN derived_generation_items i ON i.generation_id = g.id AND i.item_key LIKE 'unstored:%' AND i.action <> 'retired'
      JOIN pages p ON p.source_id = g.source_id AND 'page:' || p.slug = g.owner_key AND p.deleted_at IS NULL
     WHERE g.source_id = ANY($1::text[]) AND g.kind = $2 AND g.state = 'live'${opts.slug === undefined ? '' : ' AND g.owner_key = $3'}
     ORDER BY g.created_at, p.id, row_num`, [[...sources], TAKE_FENCE_KIND, ...(opts.slug === undefined ? [] : [fenceOwnerKey(opts.slug)])]);
  const pages = new Map<number, { id: number; slug: string; source_id: string; rows: Set<number> }>();
  for (const row of found.slice(0, opts.limit ?? 20)) {
    const page = pages.get(Number(row.id)) ?? { id: Number(row.id), slug: row.slug, source_id: row.source_id, rows: new Set<number>() };
    pages.set(page.id, page);
    page.rows.add(Number(row.row_num));
  }
  const rows = [];
  for (const page of pages.values()) rows.push(...(await unstoredTakes(db, page, page.rows)).map(row => ({ source_id: page.source_id, slug: page.slug, ...row })));
  return { count: found.length, rows };
}

/**
 * Moves the kept rows `ids` whose row number a fence row claims (`claimed`) to fresh numbers above every row of the
 * page and every claimed number, so the fence row takes its position and the kept row stays active with its id.
 */
export async function moveKeptRows(tx: BrainEngine, sourceId: string, slug: string, ids: readonly number[], claimed: readonly number[]): Promise<void> {
  await tx.moveKeptFactRows(sourceId, slug, ids, claimed);
}
