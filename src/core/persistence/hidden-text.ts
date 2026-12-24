/**
 * #13053: what a remote write of a whole page keeps of the text its writer's reads left out. Reads leave out rows of a
 * facts example quoted in code, a facts table too large for one window, and everything after a marker with no partner;
 * a caller who sends back what it read would delete them unseen. Access is checked before the stored text is compared.
 *   1. A section that equals what one of the writer's reads shows is unchanged: the stored section is kept.
 *   2. Otherwise only what a read can leave out is compared, and each such line has to be in the new page.
 *   3. A live takes fence and the live facts rows are put back (preserveProtectedTakes, import-hidden-rows.ts); any other
 *      missing line refuses the write. The refusal says what reads can leave out, never what this page holds.
 * The brain owner's writes follow the same rule. edit_page never sends the text it leaves out, so for it the text also
 * has to stay an example or stay live.
 */
import type { BrainEngine } from '../engine.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { mergeHiddenFactRows } from '../import-hidden-rows.ts';
import { sanitizeText } from '../batch-rows.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseAllFactsFencesFor, parseFactsFenceFor } from '../facts-fence.ts';
import { codeEndAt, protectedRegions, scanMarkdownCode } from '../fence-scan.ts';
import { fenceRewriteWarnings, isSeparatorRow, parsePlainNumberCell, parseRowCells } from '../fence-shared.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { openSegmentedBody } from '../page-body/read-range.ts';
import type { StoredRegion } from '../page-body/segmenter.ts';
import type { BodyReplacement } from '../page-body/splice.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { projectPageText } from '../page-window/document.ts';
import { markdownHead, segmentedMarkdownDocument, segmentedReadDocument } from '../page-window/segmented.ts';
import { PROTECTED_PAIRS, sanitizeRemoteBody } from '../remote-body.ts';
import type { Page } from '../types.ts';
import { storedAuthorityView } from './large-page-guard.ts';
import type { WriteRequest } from './model.ts';
import { authorizePageVisibility, remoteFactsPreservationOptions } from './page-visibility.ts';
import { preserveProtectedTakes } from './protected-takes.ts';
import { storedBodyChunks } from './read-quote-guard.ts';

type Sections = [truth: string, timeline: string];
type WriterRow = Pick<WriteRequest, 'operation' | 'slug' | 'source_id' | 'authority' | 'intent'>;

const MARKERS = new RegExp(PROTECTED_PAIRS.flatMap(pair => [pair.begin, pair.end]).join('|'), 'g');
const WHOLE_PAGE_OPERATIONS = new Set(['put_page', 'capture', 'edit_page', 'revert_version']);
const sectionsOf = (page: Pick<Page, 'compiled_truth' | 'timeline'>): Sections => [sanitizeText(page.compiled_truth ?? ''), sanitizeText(page.timeline ?? '')];

/** A line as it is compared: a table row by its cells, any other line by its words. */
function lineKey(line: string): string {
  const cells = parseRowCells(line);
  if (!cells) return line.trim().replace(/\s+/g, ' ');
  while (cells.length > 1 && cells.at(-1) === '') cells.pop();
  return cells.map(cell => String(parsePlainNumberCell(cell) ?? cell.replace(/\s+/g, ' '))).join(' | ');
}
/** The lines of a text that say something, each marker on its own. */
const keysOf = (text: string): string[] => text.replace(MARKERS, '\n$&\n').split(/\r\n|\r|\n/).filter(line => /[^\s|:\-`~*_=#>]/.test(line)).map(lineKey);

/** The lines of a facts region a read can leave out; a region that does not parse is left out whole. */
function hiddenRows(region: string, omit: ReadonlySet<number>): string[] {
  const { facts, warnings } = parseFactsFenceFor(region, { reader: true });
  const inner = region.slice(FACTS_FENCE_BEGIN.length, -FACTS_FENCE_END.length);
  if (warnings.length > 0) return keysOf(inner);
  const hidden: string[] = [];
  let number = -1;
  let next = 0;
  for (const line of inner.split('\n')) {
    const cells = parseRowCells(line);
    if (!cells) hidden.push(...keysOf(line));
    else if (number === -1) number = Math.max(0, cells.indexOf('#'));
    else if (!isSeparatorRow(cells)) {
      const fact = facts[next++]!;
      if (fact.visibility !== 'world' || fact.forgotten || omit.has(fact.rowNum) || !/^\d+$/.test(cells[number]!)) hidden.push(lineKey(line));
    }
  }
  return hidden;
}

/** One stretch of text a read can leave out. `marks` says of each marker in it whether readers skip it as quoted (q) or read it (r). */
interface HiddenPiece { start: number; lines: string[]; marks: string; tail: boolean; split: boolean }

const factsRegions = (body: string) => protectedRegions(body, PROTECTED_PAIRS).regions.filter(region => region.pair === 0);

/** Only `edits` compare marks. `split` says which facts regions, by their order in the body, a segment cut splits: reads leave those out whole. */
function hiddenPieces(body: string, omit: ReadonlySet<number>, edits: boolean, split: (nth: number) => boolean = () => false): HiddenPiece[] {
  if (!body.includes('gbrain:')) return [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const code = scanMarkdownCode(body);
  const marks = (start: number, end: number) => !edits ? '' : Array.from(body.slice(start, end).matchAll(MARKERS), mark => (codeEndAt(code, start + mark.index) === -1 ? 'r' : 'q')).join('');
  const pieces = regions.filter(region => region.pair === 0).flatMap(({ start, end, read }, nth) => {
    if (read && !split(nth)) return [];
    const text = body.slice(start, end);
    return { start, lines: split(nth) ? keysOf(text) : hiddenRows(text, omit), marks: marks(start, end), tail: false, split: split(nth) };
  }).filter(piece => piece.lines.length > 0);
  return truncatedAt === -1 ? pieces : [...pieces, { start: truncatedAt, lines: keysOf(body.slice(truncatedAt)), marks: marks(truncatedAt, body.length), tail: true, split: false }];
}

const tally = (keys: Iterable<string>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
};
const take = (from: Map<string, number>, lines: Map<string, number>) => { for (const [key, n] of lines) from.set(key, Math.max(0, (from.get(key) ?? 0) - n)); };

/**
 * The split tables of the stored page that are whole in the new one: per piece the table of the new text that holds all
 * its lines, each table for one piece only. A piece gives up its table when it can take another (augmenting paths).
 */
function keptTables(pieces: HiddenPiece[], sent: Sections): Map<HiddenPiece, string> {
  const split = pieces.filter(piece => piece.split).map(piece => ({ piece, lines: [...tally(piece.lines)] }));
  if (split.length === 0) return new Map();
  const tables = sent.flatMap((text, i) => factsRegions(text).map(({ start, end }) => ({ at: `${i}:${start}`, lines: tally(keysOf(text.slice(start, end))) })));
  const fits = split.map(({ lines }) => tables.flatMap((table, t) => (lines.every(([key, n]) => (table.lines.get(key) ?? 0) >= n) ? [t] : [])));
  const holder = new Map<number, number>();
  const place = (p: number, tried: Set<number>): boolean => fits[p]!.some(t => {
    if (tried.has(t)) return false;
    tried.add(t);
    if (holder.has(t) && !place(holder.get(t)!, tried)) return false;
    holder.set(t, p);
    return true;
  });
  split.forEach((_, p) => place(p, new Set()));
  return new Map([...holder].map(([t, p]) => [split[p]!.piece, tables[t]!.at]));
}

/**
 * Whether each line `before` left out is in the new page: left out there too, or as often on the page as it was. A split
 * table that is whole in the new page counts on neither side.
 */
function keepsLines(before: HiddenPiece[], after: HiddenPiece[][], stored: Sections, sent: Sections): boolean {
  const tables = keptTables(before, sent);
  const whole = [...tables.keys()].map(piece => tally(piece.lines));
  const pieceAt = new Map([...tables].map(([piece, at]) => [at, piece]));
  const kept = new Map<string, number>();
  for (const [i, pieces] of after.entries()) for (const piece of pieces) {
    const lines = tally(piece.lines);
    const same = pieceAt.get(`${i}:${piece.start}`);
    if (same) take(lines, tally(same.lines));
    for (const [key, n] of lines) kept.set(key, (kept.get(key) ?? 0) + n);
  }
  const rest = (sections: Sections) => {
    const counts = tally(sections.flatMap(keysOf));
    for (const lines of whole) take(counts, lines);
    return counts;
  };
  let counts: [Map<string, number>, Map<string, number>] | undefined;
  for (const [key, n] of tally(before.filter(piece => !tables.has(piece)).flatMap(piece => piece.lines))) {
    if ((kept.get(key) ?? 0) >= n) continue;
    counts ??= [rest(stored), rest(sent)];
    if ((counts[1].get(key) ?? 0) < (counts[0].get(key) ?? 0)) return false;
  }
  return true;
}

/** Whether every piece is still there in order, still an example or still live. */
function keepsPieces(before: HiddenPiece[], after: HiddenPiece[]): boolean {
  const pieces = [...after];
  return before.every(want => {
    for (let have = pieces.shift(); have; have = pieces.shift()) {
      if (have.tail === want.tail && have.marks.startsWith(want.marks) && want.lines.every((line, i) => have.lines[i] === line)
        && (want.tail || have.lines.length === want.lines.length && have.marks === want.marks)) return true;
    }
    return false;
  });
}

/**
 * Whether these replacements in a segmented page make a facts or takes marker of it live that readers skip as quoted in
 * code, or the other way round. A facts table with only public rows doesn't count: it hides nothing. Code is paired over
 * a whole section, so only facts tables and the lines that hold a code fence or a marker are kept.
 */
export async function changesQuoting(engine: BrainEngine, page: Page, replacements: readonly BodyReplacement[], omit: ReadonlySet<number> = new Set()): Promise<boolean> {
  const fenced = ['facts', 'takes', 'tail'];
  if (!(await engine.readManifest(Number(page.id))).some(entry => (entry.protectedRegions as StoredRegion[]).some(region => fenced.includes(region.kind)))) return false;
  const markers = async (edits: readonly BodyReplacement[]) => {
    const sections = [''];
    let inTable = false;
    const keep = (line: string) => {
      if (line === '\0') { sections.push(''); inTable = false; return; }
      if (inTable || /```|~~~|gbrain:/.test(line)) sections[sections.length - 1] += `${line}\n`;
      const [begin, end] = [line.lastIndexOf(FACTS_FENCE_BEGIN), line.lastIndexOf(FACTS_FENCE_END)];
      if (begin !== end) inTable = begin > end;
    };
    let rest = '';
    for await (const chunk of storedBodyChunks(engine, page, edits, '\n\0\n')) {
      const end = chunk.lastIndexOf('\n');
      if (end < 0) { rest += chunk; continue; }
      (rest + chunk.slice(0, end)).split('\n').forEach(keep);
      rest = chunk.slice(end + 1);
    }
    keep(rest);
    return sections.map(text => {
      const code = scanMarkdownCode(text);
      const open = factsRegions(text).filter(({ start, end }) => allPublic(text.slice(start, end), omit));
      return Array.from(text.matchAll(MARKERS), ({ index }) => ({ quoted: codeEndAt(code, index) !== -1, open: open.some(({ start, end }) => index >= start && index < end) }));
    });
  };
  const [before, after] = [await markers([]), await markers(replacements)];
  return before.some((marks, i) => marks.length !== after[i]!.length || marks.some((mark, n) => mark.quoted !== after[i]![n]!.quoted && !(mark.open && after[i]![n]!.open)));
}

/** Whether a facts table reads whole and holds only rows this writer may see. */
function allPublic(table: string, omit: ReadonlySet<number>): boolean {
  const { facts, warnings } = parseFactsFenceFor(table, { reader: true });
  return warnings.length === 0 && facts.every(fact => fact.visibility === 'world' && !omit.has(fact.rowNum));
}

const takesQuoted = (body: string): boolean => protectedRegions(body, PROTECTED_PAIRS.slice(1)).regions[0]?.read === false;

/**
 * Which facts tables of each section, by their order, a segment cut splits: remote windows leave out every piece of them.
 * Null when the stored segments and `texts` disagree on how many there are. A withdrawal can change a table's length, not their order.
 */
async function splitFacts(engine: BrainEngine, page: Page, texts: Sections): Promise<[ReadonlySet<number>, ReadonlySet<number>] | null> {
  const tables = (await engine.readManifest(Number(page.id))).flatMap(entry => (entry.factsSlots as StoredRegion[]).map(slot => ({
    region: entry.region, start: slot.open_start ?? Number(entry.byteStart) + slot.start, split: slot.open_start !== undefined })));
  const [truth, timeline] = (['truth', 'timeline'] as const).map((region, i) => {
    const starts = new Map(tables.filter(table => table.region === region).map(table => [table.start, table.split]));
    return starts.size === factsRegions(texts[i]!).length ? new Set([...starts.values()].flatMap((split, nth) => (split ? [nth] : []))) : null;
  });
  return truth && timeline ? [truth, timeline] : null;
}

/** Rows of the page's facts fence that a read by this writer leaves out for what the brain stores about them. */
async function omittedRows(engine: BrainEngine, page: Page, stored: Sections, readsHeld: boolean): Promise<ReadonlySet<number>> {
  return (await loadFenceChunkOverlay(engine, { sourceId: page.source_id, slug: page.slug, compiled_truth: stored[0], timeline: stored[1] }, { hideHeld: !readsHeld }))?.omit ?? new Set();
}

/** Before a view that starts with the body, so that a body's own first `---` is not read as frontmatter. */
const EMPTY_HEAD = '---\n---\n\n';

/** The whole page as each of this writer's reads shows it. */
async function* readViews(engine: BrainEngine, row: WriterRow, { page, tags, revision, bodyGeneration }: PageSnapshot): AsyncIterable<string> {
  const segmented = isSegmentedPage(page);
  const { readsHeld, owner } = await storedAuthorityView(engine, row.authority, row.intent?.keep_hidden_rows === true, segmented);
  if (segmented) {
    const body = await openSegmentedBody(engine, { pageId: Number(page.id), pin: { revision, generation: bodyGeneration }, hideHeld: !readsHeld });
    for (const [head, document] of [['', await segmentedMarkdownDocument(engine, body, markdownHead(page, tags), 'remote')], [EMPTY_HEAD, await segmentedReadDocument(engine, body)]] as const) {
      const parts: Buffer[] = [Buffer.from(head)];
      for await (const part of document.stream()) parts.push(part);
      yield Buffer.concat(parts).toString('utf8');
    }
    return;
  }
  const fenceOverlay = await loadFenceChunkOverlay(engine, { sourceId: page.source_id, slug: page.slug, compiled_truth: page.compiled_truth, timeline: page.timeline }, { hideHeld: !readsHeld });
  for (const view of owner ? [owner, undefined] : [undefined]) {
    const shown = (text: string) => sanitizeRemoteBody(text, { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows: fenceOverlay?.held, owner: view });
    yield serializePageToMarkdown({ ...page, compiled_truth: shown(page.compiled_truth), timeline: shown(page.timeline ?? '') }, tags);
  }
  yield EMPTY_HEAD + projectPageText({ compiled_truth: page.compiled_truth, timeline: page.timeline, fenceOverlay }, true).text;
}

/**
 * Which of the `sent` sections a read of the page shows as they were sent. A section with a live facts table that does not
 * parse, or that also holds text a person typed, is never one of them: the import decides about such a table by what was sent.
 */
async function readUnchanged(engine: BrainEngine, row: WriterRow, snapshot: PageSnapshot, sent: Sections): Promise<[boolean, boolean]> {
  const same: [boolean, boolean] = [false, false];
  for await (const view of readViews(engine, row, snapshot)) {
    for (const [i, text] of sectionsOf(parseMarkdown(view, row.slug)).entries()) same[i] ||= text.trim() === sent[i]!.trim();
    if (same.every(Boolean)) break;
  }
  const { page } = snapshot;
  return [page.compiled_truth, page.timeline ?? ''].map((text, i) => same[i]! && fenceRewriteWarnings(parseAllFactsFencesFor(text, { slug: row.slug })).length === 0) as [boolean, boolean];
}

function hiddenTextRefusal(slug: string, deleted: boolean) {
  const can = 'Remote reads can leave out rows of a facts table that is quoted in code or too large for one read window, and everything after a facts or takes marker with no partner.';
  if (deleted) {
    return opError('invalid_params', `A deleted page named ${slug} can still be restored, and writing here would replace all of its text for good. ${can} Restore it with restore_page and then edit it, save under another name, or wait until the deleted page is purged (72 hours after the delete by default). If you cannot restore pages, ask the owner to do it.`,
      'Restore the page with restore_page and edit it, or write to another slug.');
  }
  return opError('invalid_params', `This text replaces the whole of ${slug} and may not hold everything the page does, so nothing was written. ${can} Use edit_page to change the text you can read, or append_page to add text: both leave the rest of the page as it is.`,
    'Use edit_page or append_page, or ask the user to replace the page locally on the brain host (gbrain put).');
}

/**
 * The sections a remote write stores for the `sent` ones. Only the operations that store a page the caller sent compare
 * it; every other write (or a `composed` one) builds the page from the stored text, so only its takes fence is checked.
 */
export async function keepHiddenText(engine: BrainEngine, row: WriterRow, snapshot: PageSnapshot | null, sent: { compiled_truth: string; timeline?: string | null }, composed: boolean): Promise<{ compiled_truth: string; timeline: string }> {
  const texts = [sent.compiled_truth, sent.timeline ?? ''].map(text => (composed ? text : sanitizeText(text))) as Sections;
  const before: Sections = [snapshot?.page.compiled_truth ?? '', snapshot?.page.timeline ?? ''];
  const compared = !composed && !!snapshot && WHOLE_PAGE_OPERATIONS.has(row.operation) && before.some(text => text.includes('gbrain:') || text.includes('PRIVATE KEY-----'));
  if (compared) await authorizePageVisibility(engine, row.authority, row.slug);
  const deleted = snapshot?.page.deleted_at != null;
  const unchanged = compared && !deleted && (row.operation === 'put_page' || row.operation === 'capture')
    ? await readUnchanged(engine, row, snapshot!, texts) : [false, false];
  // Once one section changes, preserveProtectedTakes checks both: a code fence in one can change how the takes fence of the other is read.
  const kept = (unchanged.every(Boolean) ? before : texts.map((text, i) => {
    const next = preserveProtectedTakes(text, before[i]!);
    return unchanged[i] ? before[i]! : next;
  })) as Sections;
  const result = { compiled_truth: kept[0], timeline: kept[1] };
  if (!compared || unchanged.every(Boolean)) return result;
  const edits = row.operation === 'edit_page';
  if (edits && kept.some((text, i) => takesQuoted(text) !== takesQuoted(before[i]!))) {
    throw opError('permission_denied', 'This edit would turn a live takes fence into a code example, or an example into a live fence. Keep the code fences around it as they are, and change takes with takes_add, takes_update, takes_supersede or takes_resolve.',
      'Keep the code fences around the takes fence as they are.');
  }
  const { readsHeld } = await storedAuthorityView(engine, row.authority, false, false);
  const omit = await omittedRows(engine, snapshot!.page, before, readsHeld);
  const compareSplit = !edits && isSegmentedPage(snapshot!.page);
  const split = compareSplit ? await splitFacts(engine, snapshot!.page, before) : null;
  const pieces = before.map((text, i) => hiddenPieces(text, omit, edits, nth => compareSplit && (split?.[i]!.has(nth) ?? true)));
  if (!pieces.some(section => section.length > 0)) return result;
  const keeps = (after: Sections) => {
    const now = after.map(text => hiddenPieces(text, omit, edits));
    return edits ? pieces.every((section, i) => keepsPieces(section, now[i]!))
      : keepsLines(pieces.flat(), now, before, after);
  };
  if (keeps(kept)) return result;
  // Below a marker with no partner a live facts table is left out whole, and the import puts its hidden rows back.
  const merged = edits ? null : await withLiveRows(engine, row, snapshot!.page, result);
  if (!merged || !pieces.flat().some(piece => piece.tail) || !keeps(merged)) throw hiddenTextRefusal(row.slug, deleted);
  return result;
}

/**
 * The sections as the import stores them with the hidden rows of the live facts tables put back. When it cannot, its own
 * refusal says why, such as a damaged table; null over a deleted page, which has to be restored first.
 */
async function withLiveRows(engine: BrainEngine, row: WriterRow, page: Page, sent: { compiled_truth: string; timeline: string }): Promise<Sections | null> {
  const merged = { ...sent };
  const { restoreHeldRows, ownerRemoteWriter } = await remoteFactsPreservationOptions(engine, row, isSegmentedPage(page), row.intent?.keep_hidden_rows === true);
  try { await mergeHiddenFactRows(engine, row.slug, merged, page, restoreHeldRows, ownerRemoteWriter); }
  catch (error) { if (error instanceof OperationError && page.deleted_at != null) return null; throw error; }
  return sectionsOf(merged);
}

/**
 * An upload over the single-string ceiling never stores a facts or takes marker, so it cannot hold what a marker made a
 * read leave out: it is refused over a page with any such text. Of a segmented page only the runs with a facts table are read.
 */
export async function assertNoHiddenText(engine: BrainEngine, row: WriterRow, { page }: PageSnapshot): Promise<void> {
  await authorizePageVisibility(engine, row.authority, row.slug);
  const { readsHeld } = await storedAuthorityView(engine, row.authority, false, false);
  const hides = async (text: string) => hiddenPieces(text, await omittedRows(engine, page, [text, ''], readsHeld), false).length > 0;
  const refusal = () => hiddenTextRefusal(row.slug, page.deleted_at != null);
  if (!isSegmentedPage(page)) {
    if (await hides(page.compiled_truth) || await hides(page.timeline ?? '')) throw refusal();
    return;
  }
  const manifest = await engine.readManifest(Number(page.id));
  if (manifest.some(entry => (entry.factsSlots as StoredRegion[]).some(slot => slot.open_start !== undefined)) || manifest.some(entry => (entry.protectedRegions as StoredRegion[]).some(region => region.kind === 'tail'))) throw refusal();
  const facts = new Set(manifest.filter(entry => entry.factsSlots.length > 0).map(entry => entry.seq));
  if (facts.size === 0) return;
  for await (const block of bodyBlocks(engine, page, { want: run => run.seqs.some(seq => facts.has(seq)) })) if (block.region && await hides(block.text)) throw refusal();
}
