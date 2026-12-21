/**
 * The `## Links` fence: the markdown form of authored (manual) graph edges.
 *
 *   ## Links
 *
 *   <!--- gbrain:links:begin -->
 *   | to | type | source | valid_from | valid_until | context |
 *   |---|---|---|---|---|---|
 *   | companies/acme-example | works_at | manual | 2025-03-01 |  | met at a conference |
 *   <!--- gbrain:links:end -->
 *
 * Each row is one edge (or one dated period / event occurrence of an edge)
 * from the page that holds the fence, keyed by (to, type, source, valid_from,
 * valid_until); `source` defaults to `manual`. The `links` rows are projected
 * from it (links-fence-projection.ts), one `links` row per (to, type, source)
 * plus one `link_transitions` statement per dated cell: link_source = the row's
 * source, origin_page_id = this page, origin_field = `links_fence`. A body
 * with no fence projects nothing and removes nothing.
 *
 * Pure module (no engine imports), like facts-fence.ts: the row helpers come
 * from fence-shared.ts and the marker scan from fence-scan.ts. The renderer
 * is deterministic (rows sorted by key and period), so a parse/render round
 * trip of a clean fence is byte-stable.
 */
import { escapeFenceCell, isSeparatorRow, parseRowCells } from './fence-shared.ts';
import { locateOutsideCode, unclosedCodeFenceStart } from './fence-scan.ts';
import { relationSemantics, type RelationSemantics } from './link-validity.ts';

export const LINKS_FENCE_BEGIN = '<!--- gbrain:links:begin -->';
export const LINKS_FENCE_END = '<!--- gbrain:links:end -->';
/** links.origin_field of an edge projected from a page's links fence. */
export const LINKS_FENCE_ORIGIN_FIELD = 'links_fence';

/**
 * v114 (#1941): reconciliation-managed provenances a caller must not forge
 * through add_link, and that a links fence row cannot carry. `manual` is
 * intentionally absent: it is the user-facing provenance and the default.
 */
export const MANAGED_LINK_SOURCES = ['markdown', 'frontmatter', 'mentions', 'wikilink-resolved', 'mcp-remote-mention'];

const COLUMNS = ['to', 'type', 'source', 'valid_from', 'valid_until', 'context'] as const;
type Column = typeof COLUMNS[number];
/** The links.link_source CHECK (src/schema.sql). */
const LINK_SOURCE_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export interface LinksFenceRow {
  to: string;
  type: string;
  source: string;
  validFrom?: string;
  validUntil?: string;
  context: string;
}

/** `absent`: no fence markers; `malformed`: markers or a header that cannot be read (no row is trusted). */
export interface LinksFenceParseResult {
  state: 'absent' | 'parsed' | 'malformed';
  rows: LinksFenceRow[];
  warnings: string[];
}

export const linksFenceKey = (row: Pick<LinksFenceRow, 'to' | 'type' | 'source'>) => `${row.to}\u0000${row.type}\u0000${row.source}`;
export const linksFenceRowKey = (row: Pick<LinksFenceRow, 'to' | 'type' | 'source' | 'validFrom' | 'validUntil'>) =>
  `${row.to}\u0000${row.type}\u0000${row.source}\u0000${row.validFrom ?? ''}\u0000${row.validUntil ?? ''}`;

/** YYYY-MM-DD naming a real calendar day. */
export function isFenceDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Why a row cannot become an edge, or null when it can. */
export function linksFenceRowProblem(row: LinksFenceRow): string | null {
  if (!row.to || /\s/.test(row.to)) return `target ${JSON.stringify(row.to)} is not a page slug`;
  if (/\s/.test(row.type)) return `link type ${JSON.stringify(row.type)} has whitespace`;
  if (!LINK_SOURCE_RE.test(row.source) || row.source.length > 64) return `source ${JSON.stringify(row.source)} is not a kebab-case tag`;
  if (MANAGED_LINK_SOURCES.includes(row.source)) return `source ${row.source} is reconciliation-managed`;
  for (const [name, value] of [['valid_from', row.validFrom], ['valid_until', row.validUntil]] as const) {
    if (value !== undefined && !isFenceDate(value)) return `${name} ${JSON.stringify(value)} is not a YYYY-MM-DD date`;
  }
  if (row.validFrom && row.validUntil && row.validUntil < row.validFrom) return 'valid_until is before valid_from';
  return null;
}

// A cell quoting this fence's own marker would close or reopen it. The fence-shared encoding, applied to links
// markers (`gbrain:links:begin` -> `gbrain&#58;links:begin`, each further level adds `amp;`), keeps it text.
const BARE_OR_ENCODED_MARKER_RE = /gbrain(:|&(?:amp;)*#58;)links:(begin|end)/g;
const ENCODED_MARKER_RE = /gbrain&((?:amp;)*)#58;links:(begin|end)/g;
const encodeCell = (value: string) => escapeFenceCell(value.replace(BARE_OR_ENCODED_MARKER_RE, (_m, mid: string, edge: string) =>
  mid === ':' ? `gbrain&#58;links:${edge}` : `gbrain&amp;${mid.slice(1)}links:${edge}`));
const decodeCell = (value: string) => value.replace(ENCODED_MARKER_RE, (_m, amps: string, edge: string) =>
  amps === '' ? `gbrain:links:${edge}` : `gbrain&${amps.slice('amp;'.length)}#58;links:${edge}`);

/** Offsets of the fence (begin marker start, end marker end) outside code, or null when it has no balanced pair. */
export function locateLinksFence(body: string): { start: number; end: number } | null {
  const { beginIdx, endIdx } = locateOutsideCode(body, LINKS_FENCE_BEGIN, LINKS_FENCE_END);
  return beginIdx === -1 || endIdx === -1 ? null : { start: beginIdx, end: endIdx + LINKS_FENCE_END.length };
}

export function parseLinksFence(body: string): LinksFenceParseResult {
  const { beginIdx, endIdx } = locateOutsideCode(body, LINKS_FENCE_BEGIN, LINKS_FENCE_END);
  if (beginIdx === -1 && endIdx === -1) return { state: 'absent', rows: [], warnings: [] };
  if (beginIdx === -1 || endIdx === -1) {
    return { state: 'malformed', rows: [], warnings: ['LINKS_FENCE_UNBALANCED: missing begin or end marker'] };
  }
  const warnings: string[] = [];
  const rows: LinksFenceRow[] = [];
  const seen = new Set<string>();
  let layout: Column[] | null = null;
  for (const line of body.slice(beginIdx + LINKS_FENCE_BEGIN.length, endIdx).split('\n')) {
    if (!line.trim()) continue;
    const cells = parseRowCells(line)?.map(decodeCell);
    if (!cells) {
      warnings.push(`LINKS_TABLE_MALFORMED: not a table row: "${line.trim()}"`);
      continue;
    }
    if (!layout) {
      const lower = cells.map(cell => cell.toLowerCase());
      if (!lower.includes('to') || lower.some(cell => !(COLUMNS as readonly string[]).includes(cell)) || new Set(lower).size !== lower.length) {
        return { state: 'malformed', rows: [], warnings: [`LINKS_TABLE_MALFORMED: the header must name to and only ${COLUMNS.join(', ')}: "${line.trim()}"`] };
      }
      layout = lower as Column[];
      continue;
    }
    if (isSeparatorRow(cells)) continue;
    if (cells.length > layout.length) {
      warnings.push(`LINKS_TABLE_MALFORMED: ${cells.length} cells in row "${line.trim()}", more than its ${layout.length} columns`);
      continue;
    }
    const columns = layout;
    const cell = (column: Column) => (columns.includes(column) ? cells[columns.indexOf(column)] ?? '' : '').trim();
    const row: LinksFenceRow = { to: cell('to').toLowerCase(), type: cell('type'), source: cell('source') || 'manual',
      ...(cell('valid_from') ? { validFrom: cell('valid_from') } : {}), ...(cell('valid_until') ? { validUntil: cell('valid_until') } : {}),
      context: cell('context') };
    const problem = linksFenceRowProblem(row);
    if (problem) {
      warnings.push(`LINKS_ROW_INVALID: ${problem}: "${line.trim()}"`);
      continue;
    }
    const rowKey = linksFenceRowKey(row);
    if (seen.has(rowKey)) {
      const dates = row.validFrom || row.validUntil ? ` (${row.validFrom ?? ''}..${row.validUntil ?? ''})` : '';
      warnings.push(`LINKS_ROW_DUPLICATE: a second row for ${row.to} ${row.type || '(untyped)'} ${row.source}${dates}: "${line.trim()}"`);
      continue;
    }
    seen.add(rowKey);
    rows.push(row);
  }
  if (!layout) return { state: 'malformed', rows: [], warnings: [...warnings, 'LINKS_TABLE_MALFORMED: no header row'] };
  return { state: 'parsed', rows, warnings };
}

const comparePeriod = (a: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>, b: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>) => {
  const af = a.validFrom ?? '', bf = b.validFrom ?? '';
  if (af !== bf) return af < bf ? -1 : 1;
  const au = a.validUntil ?? '\uffff', bu = b.validUntil ?? '\uffff';
  return au < bu ? -1 : au > bu ? 1 : 0;
};

/** Deterministic row order: (to, type, source, valid_from, valid_until with open end last). */
export const compareLinksFenceRows = (a: LinksFenceRow, b: LinksFenceRow) =>
  a.to < b.to ? -1 : a.to > b.to ? 1
  : a.type < b.type ? -1 : a.type > b.type ? 1
  : a.source < b.source ? -1 : a.source > b.source ? 1
  : comparePeriod(a, b);

/** The fence block (markers included), rows sorted by (to, type, source, valid_from, valid_until). */
export function renderLinksFence(rows: readonly LinksFenceRow[]): string {
  const lines = [LINKS_FENCE_BEGIN, `| ${COLUMNS.join(' | ')} |`, `|${COLUMNS.map(() => '---').join('|')}|`];
  for (const row of [...rows].sort(compareLinksFenceRows)) {
    lines.push(`| ${[row.to, row.type, row.source, row.validFrom ?? '', row.validUntil ?? '', row.context].map(encodeCell).join(' | ')} |`);
  }
  lines.push(LINKS_FENCE_END);
  return lines.join('\n');
}

/** Replace the fence in `body`, or append a `## Links` section holding it (above an unclosed code block, so it is read). */
export function replaceOrInsertLinksFence(body: string, block: string): string {
  const at = locateLinksFence(body);
  if (at) return body.slice(0, at.start) + block + body.slice(at.end);
  const section = `## Links\n\n${block}\n`;
  const codeAt = unclosedCodeFenceStart(body);
  const head = codeAt === -1 ? body : body.slice(0, codeAt);
  const tail = codeAt === -1 ? '' : `\n${body.slice(codeAt)}`;
  if (!head.trim()) return `${section}${tail}`;
  const sep = head.endsWith('\n\n') ? '' : head.endsWith('\n') ? '\n' : '\n\n';
  return `${head}${sep}${section}${tail}`;
}

/** A fence that does not parse cleanly would lose the rows the parser skipped if it were rewritten. */
export class LinksFenceRewriteRefusal extends Error {
  constructor(readonly warnings: readonly string[]) {
    super(`The page's links fence does not parse cleanly (${warnings.slice(0, 3).join('; ')}), so it was not rewritten.`);
    this.name = 'LinksFenceRewriteRefusal';
  }
}

/** The incoming row itself failed validation (the stored fence was not at fault). */
export class LinksFenceInvalidRowError extends Error {
  constructor(readonly problem: string) {
    super(`Invalid links row (${problem}), so nothing was written.`);
    this.name = 'LinksFenceInvalidRowError';
  }
}

/** Incoming dates overlap several stored periods in an ambiguous way that cannot be merged without losing boundaries. */
export class LinksFencePeriodConflictError extends Error {
  constructor(readonly incoming: LinksFenceRow, readonly conflicting: readonly LinksFenceRow[]) {
    const fmt = (r: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>) =>
      `${r.validFrom ?? 'open start'}..${r.validUntil ?? 'open end'}`;
    super(
      `The dates (${fmt(incoming)}) for ${incoming.to} (${incoming.type || 'untyped'}, link_source ${incoming.source}) `
      + `overlap ${conflicting.length === 1 ? 'a stored period' : `${conflicting.length} stored periods`} (${conflicting.map(fmt).join(', ')}) and cannot be merged without losing period boundaries.`,
    );
    this.name = 'LinksFencePeriodConflictError';
  }
}

export interface UpsertLinksFenceOptions {
  semantics?: RelationSemantics;
}

function rewritableRows(body: string): LinksFenceRow[] {
  const parsed = parseLinksFence(body);
  if (parsed.warnings.length) throw new LinksFenceRewriteRefusal(parsed.warnings);
  return parsed.rows;
}

/**
 * Whether two dated half-open periods [from, until) overlap.
 * Touching non-degenerate intervals [a, b) and [b, c) do not overlap, while a
 * degenerate same-day period [d, d] overlaps any period starting on d so left-
 * boundary updates modify it in place instead of appending a duplicate start.
 */
function periodsOverlap(a: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>, b: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>): boolean {
  const bStartsBeforeAEnds = a.validUntil === undefined || b.validFrom === undefined || b.validFrom < a.validUntil;
  const aStartsBeforeBEnds = b.validUntil === undefined || a.validFrom === undefined || a.validFrom < b.validUntil;
  if (bStartsBeforeAEnds && aStartsBeforeBEnds) return true;
  return a.validFrom !== undefined && a.validFrom === b.validFrom && (a.validFrom === a.validUntil || b.validFrom === b.validUntil);
}

/** Whether one period is same-day [d, d] and the other ends on d ([a, d)), which would share end:d and reopen d on projection. */
function degenerateBoundaryCollision(a: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>, b: Pick<LinksFenceRow, 'validFrom' | 'validUntil'>): boolean {
  return (a.validFrom !== undefined && a.validFrom === a.validUntil && b.validUntil === a.validUntil)
    || (b.validFrom !== undefined && b.validFrom === b.validUntil && a.validUntil === b.validUntil);
}

function replaceFenceRow(body: string, rows: LinksFenceRow[], target: LinksFenceRow, next: LinksFenceRow) {
  const problem = linksFenceRowProblem(next);
  if (problem) throw new LinksFenceInvalidRowError(problem);
  if (renderLinksFence([target]) === renderLinksFence([next])) return { body, changed: false, row: next };
  const updated = rows.map(r => r === target ? next : r);
  return { body: replaceOrInsertLinksFence(body, renderLinksFence(updated)), changed: true, row: next };
}

function appendFenceRow(body: string, rows: LinksFenceRow[], next: LinksFenceRow) {
  const problem = linksFenceRowProblem(next);
  if (problem) throw new LinksFenceInvalidRowError(problem);
  return { body: replaceOrInsertLinksFence(body, renderLinksFence([...rows, next])), changed: true, row: next };
}

function assertNoSiblingCollision(
  incoming: LinksFenceRow,
  dated: readonly LinksFenceRow[],
  target: LinksFenceRow | undefined,
  next: LinksFenceRow,
): void {
  if (target && next.validFrom === target.validFrom && next.validUntil === target.validUntil) return;
  const extra = dated.filter(r => r !== target && (
    linksFenceRowKey(r) === linksFenceRowKey(next)
    || periodsOverlap(r, next)
    || degenerateBoundaryCollision(r, next)
  ));
  if (extra.length) throw new LinksFencePeriodConflictError(incoming, target ? [target, ...extra] : extra);
}

/**
 * Add or update a row for (to, type, source) while preserving multi-period history and earliest-start semantics
 * matching `buildRelationshipState`:
 * - Undated calls keep stored dates and update context on the latest sibling.
 * - A single undated sibling upgrades in place when dates arrive.
 * - Event relations keep one row per distinct dated occurrence so follow-on events never overwrite the earliest date.
 * - State relations append disjoint periods (later closed stints, rejoins after closed stints, earlier ends), absorb
 *   a later start inside an existing stint to keep its earliest start, move a start earlier when discovered, update
 *   the matching stint's end date, and refuse ambiguous overlaps spanning multiple stored periods without corrupting rows.
 */
export function upsertLinksFenceRow(body: string, row: LinksFenceRow, opts: UpsertLinksFenceOptions = {}): { body: string; changed: boolean; row: LinksFenceRow } {
  const rows = rewritableRows(body);
  const incomingProblem = linksFenceRowProblem(row);
  if (incomingProblem) throw new LinksFenceInvalidRowError(incomingProblem);

  const siblings = rows.filter(r => linksFenceKey(r) === linksFenceKey(row)).sort(compareLinksFenceRows);
  if (!siblings.length) return appendFenceRow(body, rows, row);

  const dated = siblings.filter(r => r.validFrom !== undefined || r.validUntil !== undefined);
  const undated = siblings.find(r => r.validFrom === undefined && r.validUntil === undefined);

  if (!row.validFrom && !row.validUntil) {
    const target = siblings[siblings.length - 1]!;
    return replaceFenceRow(body, rows, target, { ...target, context: row.context || target.context });
  }

  if (!dated.length && undated) {
    return replaceFenceRow(body, rows, undated, {
      ...undated,
      context: row.context || undated.context,
      ...(row.validFrom ? { validFrom: row.validFrom } : {}),
      ...(row.validUntil ? { validUntil: row.validUntil } : {}),
    });
  }

  const semantics = opts.semantics ?? relationSemantics(row.type);

  if (semantics === 'event') {
    const exact = dated.find(r => r.validFrom === row.validFrom && r.validUntil === row.validUntil);
    if (exact) return replaceFenceRow(body, rows, exact, { ...exact, context: row.context || exact.context });
    return appendFenceRow(body, rows, row);
  }

  // State relation (or dated custom type): [validFrom, validUntil) period merge.
  if (row.validFrom && row.validUntil) {
    const exact = dated.find(r => r.validFrom === row.validFrom && r.validUntil === row.validUntil);
    if (exact) return replaceFenceRow(body, rows, exact, { ...exact, context: row.context || exact.context });
    const overlapping = dated.filter(r => periodsOverlap(r, row));
    if (overlapping.length === 0) {
      if (row.validFrom === row.validUntil) {
        const touchingEnd = dated.find(r => r.validUntil === row.validUntil);
        if (touchingEnd) return replaceFenceRow(body, rows, touchingEnd, { ...touchingEnd, context: row.context || touchingEnd.context });
      }
      assertNoSiblingCollision(row, dated, undefined, row);
      return appendFenceRow(body, rows, row);
    }
    if (overlapping.length > 1) throw new LinksFencePeriodConflictError(row, overlapping);
    const target = overlapping[0]!;
    const nextFrom = target.validFrom && target.validFrom < row.validFrom ? target.validFrom : row.validFrom;
    const next: LinksFenceRow = { ...target, context: row.context || target.context, validFrom: nextFrom, validUntil: row.validUntil };
    assertNoSiblingCollision(row, dated, target, next);
    return replaceFenceRow(body, rows, target, next);
  }

  if (row.validFrom) {
    const inFrom = row.validFrom;
    const target = dated.find(r => r.validUntil === undefined || inFrom < r.validUntil || (r.validFrom === r.validUntil && inFrom === r.validFrom));
    if (!target) return appendFenceRow(body, rows, row);
    const nextFrom = target.validFrom !== undefined && target.validFrom <= inFrom ? target.validFrom : inFrom;
    const next: LinksFenceRow = { ...target, context: row.context || target.context, validFrom: nextFrom };
    assertNoSiblingCollision(row, dated, target, next);
    return replaceFenceRow(body, rows, target, next);
  }

  const inUntil = row.validUntil!;
  let target: LinksFenceRow | undefined;
  for (const r of dated) {
    if (r.validFrom === undefined || ((r.validUntil === undefined || r.validFrom === r.validUntil) ? r.validFrom <= inUntil : r.validFrom < inUntil)) {
      target = r;
    }
  }
  if (!target) {
    assertNoSiblingCollision(row, dated, undefined, row);
    return appendFenceRow(body, rows, row);
  }
  const next: LinksFenceRow = { ...target, context: row.context || target.context, validUntil: inUntil };
  assertNoSiblingCollision(row, dated, target, next);
  return replaceFenceRow(body, rows, target, next);
}

/** Remove the rows to `to` (optionally only one type and/or source). The fence stays, empty, when no row is left. */
export function removeLinksFenceRows(body: string, match: { to: string; type?: string; source?: string }): { body: string; removed: LinksFenceRow[] } {
  if (parseLinksFence(body).state === 'absent') return { body, removed: [] };
  const rows = rewritableRows(body);
  const hit = (r: LinksFenceRow) => r.to === match.to && (match.type === undefined || r.type === match.type)
    && (match.source === undefined || r.source === match.source);
  const removed = rows.filter(hit);
  if (!removed.length) return { body, removed };
  return { body: replaceOrInsertLinksFence(body, renderLinksFence(rows.filter(r => !hit(r)))), removed };
}

/** Blank the fence (same length, newlines kept) so body link extraction never reads its cells as references. */
export function maskLinksFence(body: string): string {
  const at = locateLinksFence(body);
  if (!at) return body;
  return body.slice(0, at.start) + body.slice(at.start, at.end).replace(/[^\n]/g, ' ') + body.slice(at.end);
}

/** The page section that holds the fence: compiled_truth, unless only the timeline has one. */
export function linksFenceSection(page: { compiled_truth: string; timeline?: string | null }): 'compiled_truth' | 'timeline' {
  return parseLinksFence(page.compiled_truth).state === 'absent' && page.timeline && parseLinksFence(page.timeline).state !== 'absent'
    ? 'timeline' : 'compiled_truth';
}

/** The page's links fence, read from the section that holds it. */
export function readPageLinksFence(page: { compiled_truth: string; timeline?: string | null }): LinksFenceParseResult {
  return parseLinksFence((linksFenceSection(page) === 'timeline' ? page.timeline : page.compiled_truth) ?? '');
}
