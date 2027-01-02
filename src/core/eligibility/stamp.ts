/**
 * Stamps `trust_tier` + `origin` (eligibility/labels.ts) onto page-derived
 * read rows (search/query hits, evidence, fetch results) after ranking, so
 * label mode never changes ordering (A7). A chunk's tier is its page's tier,
 * lowered to the row tier when its text carries a facts-fence trust marker
 * (fence-overlay.ts, ENG-1); a marker can only lower.
 * One batched lookup per call; a failed lookup labels the rows `unknown` /
 * `unrecorded` rather than dropping them or leaving them unlabeled.
 */
import type { BrainEngine } from '../engine.ts';
import { admitsTrust, compareTrust, minTrust, storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { chunkFenceMarker, FENCE_TRUST_ORIGIN, fenceTrustMarker, heldRowSql, lowestFenceTrustMarker, UNREAD_ENTITY } from './fence-overlay.ts';
import { FACTS_FENCE_COLUMNS, HOLDING_FACTS_COLUMNS, isHoldingSlug, KIND_VALUES } from '../facts-fence.ts';
import { decodeFenceCell, isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import { isOpPageSlug } from '../page-slug-grammar.ts';
import { needsDataEnvelope, parseContested, renderTrustedText, trustFields, type Contested, type TrustFields } from './labels.ts';
import { activationSuppressedSql, contestedRefSql } from './sql.ts';
import { GUEST_ORIGIN, guestView, loadGuestMarks, unattributedGuest, type GuestStamp } from '../guests/marker.ts';
import type { RowTrustLookup } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isPrecedence, rowPrecedence } from './precedence.ts';
import { LEADING_DATE_HEADER_LINE_RE, LEADING_DATE_HEADER_RE } from '../search/evidence-date.ts';

const withFlag = (fields: TrustFields, flagged: unknown): TrustFields => (flagged === true ? { ...fields, unconfirmed: true } : fields);

/**
 * The facts-fence row numbers a cut of a page's text shows, set by the read that made the cut: a line from the middle of
 * the table does not say it is one. A symbol, so copies of the row keep it and no answer carries it.
 */
export const SHOWN_FACT_ROWS = Symbol('gbrain.shownFactRows');

interface PageRef {
  page_id?: number | null; source_id?: string | null; slug: string; chunk_text?: string | null;
  trust_tier?: string; origin?: string; unconfirmed?: true; contested?: Contested; guest?: GuestStamp; precedence?: string;
  /** A saved-fact row (search/facts-arm.ts): labeled with the fact's own tier, not a page's. */
  fact_row?: { id: number };
  [SHOWN_FACT_ROWS]?: readonly number[];
}

type Exec = Pick<BrainEngine, 'executeRaw'>;
type HeldExec = Pick<BrainEngine, 'executeRaw' | 'listHeldFenceCells'>;
type TrustExec = Pick<BrainEngine, 'executeRaw' | 'readPageTrustRows' | 'readRowTrustRows' | 'listHeldFenceCells'>;

const key = (source: string | null | undefined, slug: string) => `${source ?? 'default'}\u0000${slug}`;

/**
 * Trust fields per page id and per (source_id, slug). GBRA-504: a row in a guest source is decided here, per row from
 * its source's config and guest_sources (guests/marker.ts guestSourceSql), and carries origin `guest`, the external tier and its guest mark (one batched guest_marks read, only
 * when a guest row is among them; a mark that cannot be read leaves the row unattributed, never bare, and a refused read refuses the caller). The writer is
 * shown only with `guestWriter` (an owner caller); `includeDeleted` also resolves soft-deleted pages by slug.
 */
export async function loadPageTrust(engine: TrustExec, refs: readonly PageRef[], opts: { guestWriter?: boolean; includeDeleted?: boolean } = {}): Promise<{ byId: Map<number, TrustFields>; byKey: Map<string, TrustFields> }> {
  const byId = new Map<number, TrustFields>();
  const byKey = new Map<string, TrustFields>();
  const ids = [...new Set(refs.map(r => r.page_id).filter((n): n is number => typeof n === 'number' && Number.isFinite(n)))];
  const slugRefs = refs.filter(r => typeof r.page_id !== 'number');
  const rows = ids.length || slugRefs.length ? await engine.readPageTrustRows({ ids, keys: slugRefs.map(r => ({ source_id: r.source_id ?? 'default', slug: r.slug })),
    includeDeleted: opts.includeDeleted === true }) : [];
  const marks = rows.some(r => r.guest === true) ? await loadGuestMarks(engine, rows.filter(r => r.guest === true).map(r => Number(r.id))) : null;
  for (const row of rows) {
    const labeled = withFlag(trustFields(row.trust_tier, row.write_origin), row.flagged);
    const base: TrustFields = isPrecedence(row.precedence) ? { ...labeled, precedence: rowPrecedence(row.precedence, labeled.trust_tier) } : labeled;
    const fields: TrustFields = row.guest === true
      ? { ...base, trust_tier: minTrust(base.trust_tier, 'external_untrusted'), origin: GUEST_ORIGIN, guest: guestView(marks?.get(Number(row.id)) ?? unattributedGuest(), opts.guestWriter === true) }
      : base;
    if (row.byId) byId.set(Number(row.id), fields);
    byKey.set(key(row.source_id, row.slug), fields);
  }
  return { byId, byKey };
}

/**
 * Sets `trust_tier` and `origin` on each row in place and returns the rows a
 * floor admits. A row whose text carries a fence trust marker below its
 * page's tier is labeled with the marker tier (origin `facts-fence`) and is
 * held to the floor at that tier. The floor is already applied inside every arm's SQL; this is
 * the backstop for rows a stage adds by slug (exact lookup, alias hop, graph
 * walk), so no row below the floor leaves the operation. `pageTrust` is
 * `loadPageTrust` started early over the rows these rows were copied from.
 * The fence rows of forgotten claims are dropped for every caller, and with `hideHeld` (worldOnlyFacts for the caller) the
 * rows held from the caller too (`dropHeldFenceRows`). `'checked'`: the text went through that check already, whole.
 */
export async function stampPageTrust<T extends PageRef>(engine: TrustExec, rows: T[], floor?: TrustTier,
  pageTrust?: ReturnType<typeof loadPageTrust>, hideHeld: boolean | 'checked' = false, hasDateHeader = false): Promise<T[]> {
  if (hideHeld !== 'checked' && rows.length) rows = await dropHeldFenceRows(engine, rows, hasDateHeader, hideHeld);
  if (rows.length === 0) return rows;
  const factRows = rows.filter(row => typeof row.fact_row?.id === 'number');
  const factTrust = factRows.length ? await stampRowTrust(engine, 'facts', factRows, row => row.fact_row!.id) : [];
  factRows.forEach((row, i) => Object.assign(row, factTrust[i]));
  const pageRows = rows.filter(row => typeof row.fact_row?.id !== 'number');
  let found: Awaited<ReturnType<typeof loadPageTrust>> | null = null;
  try { found = pageRows.length ? await (pageTrust ?? loadPageTrust(engine, pageRows)) : null; } catch (err) { rethrowCapabilityRefusal(err); found = null; }
  for (const row of pageRows) {
    const fields = (typeof row.page_id === 'number' ? found?.byId.get(row.page_id) : undefined)
      ?? found?.byKey.get(key(row.source_id, row.slug))
      ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' };
    const marked = lowestFenceTrustMarker(row.chunk_text);
    const lowered = marked !== null && compareTrust(marked, fields.trust_tier) < 0;
    row.trust_tier = lowered ? marked : fields.trust_tier;
    row.origin = fields.guest ? GUEST_ORIGIN : lowered ? FENCE_TRUST_ORIGIN : fields.origin;
    if (fields.guest) row.guest = fields.guest;
    if (fields.unconfirmed) row.unconfirmed = true;
    if (fields.precedence) row.precedence = rowPrecedence(fields.precedence, row.trust_tier);
  }
  await applyFenceRowTrust(engine, pageRows, hasDateHeader);
  return floor ? rows.filter(row => admitsTrust(row.trust_tier as TrustTier, floor)) : rows;
}

/** The most the column of row numbers holds. A longer number, such as a barcode in another table, is no fact's. */
const MAX_ROW_NUMBER = 2_147_483_647;

interface FenceRowLine {
  line: number; rowNum: number; claim: string; partial: boolean;
  /** Shown struck out (`~~claim~~`), so it does not read as current. */
  struck: boolean;
  /** The claim's cell is there from start to end. */
  whole: boolean;
  /** It stops before the visibility cell is there, and reads as a fact up to that point. */
  early: boolean;
}

/** Whether `rest`, a line's cells after the claim's, is a fact's row that stops before its visibility. `closed`: the last cell ends in a pipe. */
function stopsEarly(rest: readonly string[], closed: boolean): boolean {
  const [kind, , visibility] = rest;
  if (kind === undefined) return true;
  if (rest.length > 1 || closed ? !KIND_VALUES.has(kind.toLowerCase()) : !kind || ![...KIND_VALUES].some(k => k.startsWith(kind.toLowerCase()))) return false;
  return rest.length < 3 || (rest.length === 3 && !closed && 'world'.startsWith(visibility!));
}

/** What a holding page's row has up to its context, then its entity; the other form has all of HOLDING_FACTS_COLUMNS. */
const SHORT_HOLDING_COLUMNS = FACTS_FENCE_COLUMNS.indexOf('context') + 2;

/** The entity a holding page's row line names in its last cell: null for none, UNREAD_ENTITY on the text's last line where a cut may have taken it. */
function lineEntity(slug: string, text: string, row: FenceRowLine): string | null {
  if (!isHoldingSlug(slug)) return null;
  const lines = text.split('\n'), line = lines[row.line]!, closed = line.trimEnd().endsWith('|');
  const cells = parseRowCells(line.trimStart().startsWith('|') ? line : `| ${line}`) ?? [], last = cells.at(-1) ?? '', full = cells.length === HOLDING_FACTS_COLUMNS.length;
  if (closed && isOpPageSlug(last) && (full || row.rowNum < 0 || cells.length === SHORT_HOLDING_COLUMNS || last.includes('/'))) return last;
  return row.line === lines.length - 1 && !(closed && full) ? UNREAD_ENTITY : null;
}

/**
 * A text's lines that read as facts-fence table rows (`| 3 | claim |…`, inside a fence or not: a chunk can start
 * mid-table), with row number and claim. A chunk boundary can also cut a row line: the first line (after a leading fence
 * trust marker line, which a low-tier fence chunk starts with) can start inside a
 * row (inside its claim: the text before the first cell break; inside or just after its row-number cell of a world row:
 * the claim cell; row number unknown) and the last can stop inside one; both are `partial`, so the claim is matched as a
 * fragment.
 */
function fenceRowLines(text: string, hasDateHeader = false): FenceRowLine[] {
  const out: FenceRowLine[] = [];
  const lines = text.split('\n');
  const base = hasDateHeader && LEADING_DATE_HEADER_LINE_RE.test(lines[0] ?? '') ? 1 : 0;
  const first = chunkFenceMarker(lines[base]) ? base + 1 : base;
  lines.forEach((line, i) => {
    if (i < base) return;
    const cells = /^\s*\|\s*\d+\s*\|/.test(line) ? parseRowCells(line) : null;
    const claim = cells?.[1], closed = line.trimEnd().endsWith('|');
    const cut = i === first && /\|\s*world\s*\|/.test(line) ? (line.trim().startsWith('|') ? parseRowCells(line)?.[0] : /^\s*\d+\s*\|/.test(line) ? parseRowCells('| ' + line)?.[1] : null) : null;
    if (cells && claim) out.push({ line: i, rowNum: Number(cells[0]) <= MAX_ROW_NUMBER ? Number(cells[0]) : -1, claim: claim.replace(/^~~([\s\S]*)~~$/, '$1').replace(/^~~/, ''), partial: i === lines.length - 1, struck: claim.startsWith('~~'), whole: cells.length > 2 || closed, early: stopsEarly(cells.slice(2), closed) });
    else if (cut) out.push({ line: i, rowNum: -1, claim: cut.replace(/^~~|~~$/g, ''), partial: true, struck: /^~~|~~$/.test(cut), whole: false, early: false });
    else if (i === first && !line.trim().startsWith('|') && /[^\\]\|/.test(line)) {
      const cell = decodeFenceCell(line.split(/(?<!\\)\|/)[0]!.trim()), fragment = cell.replace(/^~~|~~$/g, '');
      if (fragment) out.push({ line: i, rowNum: -1, claim: fragment, partial: true, struck: /^~~|~~$/.test(cell), whole: false, early: stopsEarly(parseRowCells('| ' + line)?.slice(1) ?? [], closed) });
    }
  });
  return out;
}

/** Whether a text holds anything a reader reads once fence rows are gone: not only a marker, fence markers, a table header or separator. */
function holdsText(text: string, hasDateHeader = false): boolean {
  const lines = text.split('\n');
  const base = hasDateHeader && LEADING_DATE_HEADER_LINE_RE.test(lines[0] ?? '') ? 1 : 0;
  return lines.some((line, i) => {
    if (i < base || !line.trim() || line.includes('gbrain:facts:') || (i === base && chunkFenceMarker(line))) return false;
    const cells = parseRowCells(line);
    return !(cells && (isSeparatorRow(cells) || (cells[0] === '#' && cells[1] === 'claim')));
  });
}

/**
 * The claims of cells `k` that are forgotten: a `world` withdrawal or purge in the cell's source, for every page or for its
 * page, covers the claim (the rule get_page strikes by, page-state/snapshot.ts).
 */
const FORGOTTEN_CELLS_SQL = `SELECT k.source_id, k.slug, k.claim FROM (SELECT DISTINCT * FROM unnest($1::text[], $2::text[], $3::text[]) AS u(source_id, slug, claim)) k
  WHERE EXISTS (SELECT 1 FROM unnest(ARRAY[gbrain_fact_fingerprint(k.claim), gbrain_fact_fingerprint_v1(k.claim)]) AS h(fact_hash)
    WHERE ${['fact_withdrawals', 'fact_purges'].map(table => `EXISTS (SELECT 1 FROM ${table} w WHERE w.source_id = k.source_id AND w.visibility = 'world' AND w.fact_hash = h.fact_hash AND w.subject IN ('*', k.slug))`).join(' OR ')})`;

/**
 * The same for cells a chunk boundary cut: a stored fact with a forgotten claim holds the piece. A piece that a fact in
 * force on the page also holds stays. Each forgotten claim is looked up once, by the index on the fingerprint.
 */
const FORGOTTEN_CUT_CELLS_SQL = `WITH k AS MATERIALIZED (SELECT DISTINCT * FROM unnest($1::text[], $2::text[], $3::text[]) AS u(source_id, slug, claim)
    WHERE NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = u.source_id AND f.source_markdown_slug = u.slug AND f.visibility = 'world' AND f.expired_at IS NULL AND strpos(f.fact, u.claim) > 0)),
  gone AS MATERIALIZED (SELECT s.source_id, s.subject, f.fact FROM (SELECT source_id, '*' AS subject FROM k UNION SELECT source_id, slug FROM k) s
    CROSS JOIN LATERAL (${['fact_withdrawals', 'fact_purges'].map(table => `SELECT w.fact_hash FROM ${table} w WHERE w.source_id = s.source_id AND w.visibility = 'world' AND w.subject = s.subject`).join(' UNION ')}) h
    CROSS JOIN LATERAL (SELECT fact FROM facts WHERE source_id = s.source_id AND visibility = 'world' AND gbrain_fact_fingerprint(fact) = h.fact_hash OFFSET 0) f)
  SELECT k.source_id, k.slug, k.claim FROM k WHERE EXISTS (SELECT 1 FROM gone g WHERE g.source_id = k.source_id AND g.subject IN ('*', k.slug) AND strpos(g.fact, k.claim) > 0)`;

const WORLD_CELL = /\|\s*world\s*\|/;
const cellKey = (source: string, slug: string, claim: string) => `${source}\u0000${slug}\u0000${claim}`;

/**
 * Per row, its fence row lines whose claim is forgotten and not struck out. A chunk cut before the claim was forgotten
 * still holds the row as it was, so the text of a hit is checked and not only the page. A line counts with a `world` cell,
 * and the last one also when it stops before that cell and reads as a fact so far: a person's own numbered table stays. No
 * query runs when no line reads as a fence row.
 */
async function forgottenFenceLines(engine: HeldExec, rows: readonly PageRef[], perRow: readonly FenceRowLine[][]): Promise<Array<Set<number>>> {
  const open = rows.map((row, i) => {
    const lines = perRow[i]!.length ? row.chunk_text!.split('\n') : [];
    return perRow[i]!.filter(l => !l.struck && (WORLD_CELL.test(lines[l.line]!) || (l.line === lines.length - 1 && l.early)));
  });
  const cells = rows.flatMap((row, i) => open[i]!.map(l => ({ source: row.source_id ?? 'default', slug: row.slug, claim: l.claim, cut: !l.whole })));
  const cut = cells.filter(c => c.cut);
  if (!cells.length) return rows.map(() => new Set());
  const forgotten = (sql: string, of: typeof cells) => of.length
    ? engine.executeRaw<{ source_id: string; slug: string; claim: string }>(sql, [of.map(c => c.source), of.map(c => c.slug), of.map(c => c.claim)]) : [];
  let found: Set<string> | null = null;
  try {
    found = new Set((await Promise.all([forgotten(FORGOTTEN_CELLS_SQL, cells), forgotten(FORGOTTEN_CUT_CELLS_SQL, cut)])).flat().map(r => cellKey(r.source_id, r.slug, r.claim)));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    process.stderr.write(`[facts] could not check for forgotten facts, so this answer leaves out the rows of facts tables: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  return rows.map((row, i) => new Set(open[i]!.filter(l => !found || found.has(cellKey(row.source_id ?? 'default', row.slug, l.claim))).map(l => l.line)));
}

/**
 * GST-2891: per row, the line numbers of the facts-fence row lines of its text held from a caller whose fact reads are
 * world-only (heldRowSql: a world cell whose fact is stored narrower, a widening the owner has not accepted), whenever
 * the text was cut. One batched lookup (BrainEngine listHeldFenceCells); a failed lookup, or a row that names no source,
 * returns every fence row line (fail closed). The lines of forgotten claims (`forgottenFenceLines`) are held from every
 * caller, and are all that is looked up without `worldOnly`.
 */
export async function heldFenceLines(engine: HeldExec, rows: readonly PageRef[], hasDateHeader = false, worldOnly = true): Promise<Array<Set<number>>> {
  const perRow = rows.map(row => typeof row.chunk_text === 'string' ? fenceRowLines(row.chunk_text, hasDateHeader) : []);
  const [forgotten, held] = await Promise.all([forgottenFenceLines(engine, rows, perRow), worldOnly ? narrowerFenceLines(engine, rows, perRow) : null]);
  return forgotten.map((lines, i) => (held ? new Set([...lines, ...held[i]!]) : lines));
}

async function narrowerFenceLines(engine: HeldExec, rows: readonly PageRef[], perRow: readonly FenceRowLine[][]): Promise<number[][]> {
  const entities = rows.map((row, i) => perRow[i]!.map(l => lineEntity(row.slug, row.chunk_text!, l)));
  const keys = rows.flatMap((row, i) => { const src = row.source_id; return src == null ? [] : perRow[i]!.map((l, n) => ({ sourceId: src, slug: row.slug, rowNum: l.rowNum, claim: l.claim, partial: l.partial, entity: entities[i]![n]! })); });
  let held: Set<string> | null = new Set();
  if (keys.length) try {
    const found = await engine.listHeldFenceCells(keys);
    held = new Set(found.map(f => `${f.source_id}\u0000${f.slug}\u0000${Number(f.row_num)}\u0000${f.claim}\u0000${f.entity ?? ''}`));
  // silent-read-ok: no answer holds every such line, which hides more and never less
  } catch { held = null; }
  return rows.map((row, i) => perRow[i]!
    .filter((l, n) => !held || row.source_id == null || held.has(`${row.source_id}\u0000${row.slug}\u0000${l.rowNum}\u0000${l.claim}\u0000${entities[i]![n] ?? ''}`)).map(l => l.line));
}

/** GST-2891: removes from each row's text the fence row lines held from the caller (heldFenceLines), and drops a row left with nothing to read. */
export async function dropHeldFenceRows<T extends PageRef>(engine: HeldExec, rows: T[], hasDateHeader = false, worldOnly = true): Promise<T[]> {
  const drops = await heldFenceLines(engine, rows, hasDateHeader, worldOnly);
  return rows.filter((row, i) => {
    const drop = drops[i]!;
    if (!drop.size) return true;
    row.chunk_text = (row.chunk_text as string).split('\n').filter((_l, n) => !drop.has(n)).join('\n');
    return holdsText(row.chunk_text, hasDateHeader);
  });
}

/** Fence row numbers in a chunk's text: table rows (`| 3 | claim |…`) after a facts fence's begin marker. */
function fenceRowNumbers(text: string | null | undefined): number[] {
  if (!text || !text.includes('gbrain:facts:begin')) return [];
  const out: number[] = [];
  let inside = false;
  for (const line of text.split('\n')) {
    if (line.includes('gbrain:facts:begin')) { inside = true; continue; }
    if (line.includes('gbrain:facts:end')) { inside = false; continue; }
    const m = inside ? /^\|\s*(\d+)\s*\|/.exec(line) : null;
    if (m && Number(m[1]) <= MAX_ROW_NUMBER) out.push(Number(m[1]));
  }
  return out;
}

const FENCE_ROW_SQL = `SELECT DISTINCT ON (f.source_id, f.source_markdown_slug, f.row_num)
    f.source_id, f.source_markdown_slug AS slug, f.row_num, f.trust_tier, ${activationSuppressedSql('facts', 'f')} AS flagged, ${contestedRefSql('facts', 'f')} AS contested
  FROM facts f JOIN unnest($1::text[], $2::text[], $3::int[]) AS k(source_id, slug, row_num)
    ON f.source_id = k.source_id AND f.source_markdown_slug = k.slug AND f.row_num = k.row_num
  WHERE f.expired_at IS NULL
  ORDER BY f.source_id, f.source_markdown_slug, f.row_num, f.id DESC`;

/**
 * Read-time truth for chunks that carry facts-fence rows (#5575 37-1, 37-2, A5):
 * the label folds in the CURRENT state of every fence row in the chunk (its
 * stored tier, an unconfirmed instruction-family flag, a pending supersede
 * proposal), so a chunk cut before a flag, a confirmation or a tier change
 * never reads as more trusted than its rows. A chunk led by a fence trust
 * marker gets the marker rewritten to that state, and an external one has
 * its rows wrapped as data. A failed lookup keeps the stored labels; an engine that refuses the read
 * (`engine_capability_missing`) refuses the caller too.
 */
async function applyFenceRowTrust<T extends PageRef>(engine: Exec, rows: T[], hasDateHeader = false): Promise<void> {
  const perRow = rows.map(row => [...new Set([...fenceRowNumbers(row.chunk_text), ...row[SHOWN_FACT_ROWS] ?? []])]);
  const keys: Array<[string, string, number]> = [];
  rows.forEach((row, i) => { for (const n of perRow[i]!) keys.push([row.source_id ?? 'default', row.slug, n]); });
  if (!keys.length) return;
  let found: Array<{ source_id: string; slug: string; row_num: number; trust_tier: string; flagged: boolean; contested: string | null }>;
  try { found = await engine.executeRaw(FENCE_ROW_SQL, [keys.map(k => k[0]), keys.map(k => k[1]), keys.map(k => k[2])]); } catch (err) { rethrowCapabilityRefusal(err); return; }
  const state = new Map(found.map(f => [`${f.source_id}\u0000${f.slug}\u0000${Number(f.row_num)}`, f]));
  rows.forEach((row, i) => {
    const facts = perRow[i]!.map(n => state.get(`${row.source_id ?? 'default'}\u0000${row.slug}\u0000${n}`)).filter(f => f !== undefined);
    if (!facts.length) return;
    const before = storedTrustTier(row.trust_tier);
    const tier = minTrust(before, ...facts.map(f => storedTrustTier(f.trust_tier)));
    if (compareTrust(tier, before) < 0) {
      row.trust_tier = tier; row.origin = FENCE_TRUST_ORIGIN;
      if (isPrecedence(row.precedence)) row.precedence = rowPrecedence(row.precedence, tier);
    }
    const unconfirmed = facts.some(f => f.flagged === true);
    if (unconfirmed) row.unconfirmed = true;
    const contested = facts.map(f => parseContested(f.contested)).find(c => c !== undefined);
    if (contested) row.contested = contested;
    if (typeof row.chunk_text !== 'string') return;
    const headerMatch = hasDateHeader ? LEADING_DATE_HEADER_RE.exec(row.chunk_text) : null;
    const dateHead = headerMatch ? headerMatch[0] : '';
    const rest = dateHead ? row.chunk_text.slice(dateHead.length) : row.chunk_text;
    const marker = chunkFenceMarker(rest);
    if (!marker) return;
    const body = rest.slice(rest.indexOf('\n') + 1);
    const shown = storedTrustTier(row.trust_tier);
    row.chunk_text = `${dateHead}${fenceTrustMarker(shown, unconfirmed || marker.unconfirmed)}\n${needsDataEnvelope(shown) ? renderTrustedText(body, { trust_tier: shown, origin: FENCE_TRUST_ORIGIN }) : body}`;
  });
}

type RowTrustExec = Pick<BrainEngine, 'readRowTrustRows'>;

const ROW_TABLES = { facts: 'facts', takes: 'takes', timeline_entries: 'timeline_entries' } as const;

/**
 * Sets `trust_tier` + `origin` on fact, take or timeline rows by id (one
 * batched typed read, `readRowTrustRows`). Rows whose tier cannot be read are
 * labeled `unknown` / `unrecorded`, never left looking confirmed. A database
 * error reads as that label; an engine that refuses the read
 * (`engine_capability_missing`) refuses the caller too, so a brain that cannot
 * read row trust never answers as if every row were unrecorded.
 */
export async function stampRowTrust<T extends object>(
  engine: RowTrustExec, table: RowTrustLookup['table'], rows: T[], idOf: (row: T) => number | string,
): Promise<Array<T & TrustFields>> {
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.map(r => Number(idOf(r))).filter(Number.isFinite))];
  const byId = new Map<number, TrustFields>();
  try {
    for (const row of await engine.readRowTrustRows({ table, ids })) {
      const labeled = withFlag(trustFields(row.trust_tier, row.write_origin), row.flagged);
      // C3: a fact's precedence is its source's class, or approved when it came from an allowed-claims page.
      const fields: TrustFields = isPrecedence(row.precedence) ? { ...labeled, precedence: rowPrecedence(row.precedence, labeled.trust_tier) } : labeled;
      const c = parseContested(row.contested);
      byId.set(Number(row.id), c ? { ...fields, contested: c } : fields);
    }
  } catch (err) {
    rethrowCapabilityRefusal(err); /* otherwise labeled unknown below */
  }
  return rows.map(row => ({ ...row, ...(byId.get(Number(idOf(row))) ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' }) }));
}
