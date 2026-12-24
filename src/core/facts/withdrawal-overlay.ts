import { createHash } from 'node:crypto';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, HOLDING_FACTS_COLUMNS, factsHeaderLayout, factsRowProblem, parseFactsFence, parseFactsFenceFor, renderFactsTable, type FactsFenceColumn, type ParsedFact } from '../facts-fence.ts';
import { editTableRows, escapeFenceCell, isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import type { PageWithdrawal } from '../page-state/types.ts';
import { OperationError } from '../ops/contract.ts';
import { normalizeLoweredClaim } from './withdrawal-schema.ts';
import { ledgerMarks, marksCover } from './claim-marks.ts';

export const WITHDRAWAL_MARKER_LIMIT = 16_384;
export const WITHDRAWAL_LIMITS = { targets: 256, targetBytes: 1024 * 1024, scanMs: 10_000, batch: 128, matchRows: 16_384, matchBytes: 8 * 1024 * 1024 } as const;

const RECOVERY = 'See docs/guides/concurrent-writes.md#withdrawal-recovery.';

export function chunkJsonRows<T>(items: readonly T[], maxRows: number, maxBytes: number): T[][] | null {
  const batches: T[][] = [];
  let batch: T[] = [], bytes = 2;
  for (const item of items) {
    const rowBytes = Buffer.byteLength(JSON.stringify(item) ?? 'null', 'utf8');
    if (rowBytes + 2 > maxBytes || maxRows < 1) return null;
    if (batch.length >= maxRows || bytes + (batch.length ? 1 : 0) + rowBytes > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = 2;
    }
    bytes += (batch.length ? 1 : 0) + rowBytes;
    batch.push(item);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function withdrawalMatchBatches<T>(items: readonly T[]): T[][] {
  const batches = chunkJsonRows(items, WITHDRAWAL_LIMITS.matchRows, WITHDRAWAL_LIMITS.matchBytes);
  if (batches === null) {
    throw new OperationError('withdrawal_capacity', `A single claim row exceeds the ${WITHDRAWAL_LIMITS.matchBytes}-byte withdrawal lookup limit.`,
      `Do not retry unchanged. Inspect the oversized row with the host operator. ${RECOVERY}`);
  }
  return batches;
}
/** A withdrawal reads a held row's `entity` cell wherever writes let it be (memory/unattributed, GST-2492). */
const READER = { reader: true } as const;

/** Preserve historical expiry and context while emitting the parser's explicit withdrawal marker. */
export function withdrawnFact(fact: ParsedFact, date: string, reason = 'memory withdrawn'): ParsedFact {
  const prior = fact.context?.trim();
  const context = /^forgotten\s*:/i.test(prior ?? '') ? prior : [`forgotten: ${reason}`, prior].filter(Boolean).join(' | ');
  const validUntil = fact.validUntil && /^\d{4}-\d{2}-\d{2}$/.test(fact.validUntil) && fact.validUntil < date
    ? fact.validUntil : date;
  return { ...fact, active: false, forgotten: true, validUntil, context };
}

/** Enumerate every complete legacy fence; leave ambiguous tails untouched for diagnostics. */
export function withdrawalFenceBlocks(body: string): Array<{ start: number; end: number; parsed: ReturnType<typeof parseFactsFence> }> {
  const blocks: Array<{ start: number; end: number; parsed: ReturnType<typeof parseFactsFence> }> = [];
  const markers = literalFenceMarkers(body);
  let open: { start: number } | undefined;
  for (const marker of markers) {
    if (marker.kind === 'begin') {
      if (marker.inlineCode) continue;
      open = { start: marker.start };
      continue;
    }
    if (!open) continue;
    blocks.push({ start: open.start, end: marker.end, parsed: parseFactsFenceFor(body.slice(open.start, marker.end), READER) });
    open = undefined;
  }
  const inline: typeof blocks = [];
  let blockIndex = 0;
  for (const candidate of inlineCodeFenceBlocks(body, markers)) {
    while (blockIndex < blocks.length && blocks[blockIndex].end <= candidate.start) blockIndex++;
    if (!blocks[blockIndex] || candidate.end <= blocks[blockIndex].start) inline.push(candidate);
  }
  return [...blocks, ...inline].sort((a, b) => a.start - b.start);
}

interface FenceMarker { start: number; end: number; kind: 'begin' | 'end'; inlineCode: boolean }

function literalFenceMarkers(body: string): FenceMarker[] {
  const markers: FenceMarker[] = [];
  const tokens = new RegExp([FACTS_FENCE_BEGIN, FACTS_FENCE_END, '`'].join('|'), 'g');
  let offset = 0;
  for (const line of body.split('\n')) {
    let ticks = 0;
    const lastTick = line.lastIndexOf('`');
    for (const token of line.matchAll(tokens)) {
      if (token[0] === '`') { ticks++; continue; }
      if (markers.length >= WITHDRAWAL_MARKER_LIMIT) throw new OperationError('withdrawal_capacity',
        'The fact-fence marker limit was exceeded; incomplete withdrawal discovery is refused.',
        'Inspect and repair excessive malformed fact fences on the host before retrying. See docs/guides/concurrent-writes.md#withdrawal-recovery.');
      const start = offset + token.index;
      markers.push({ start, end: start + token[0].length, kind: token[0] === FACTS_FENCE_BEGIN ? 'begin' : 'end',
        inlineCode: ticks % 2 === 1 && lastTick >= token.index + token[0].length });
    }
    offset += line.length + 1;
  }
  return markers;
}

function inlineCodeFenceBlocks(body: string, markers: FenceMarker[]): Array<{ start: number; end: number; parsed: ReturnType<typeof parseFactsFence> }> {
  const blocks: Array<{ start: number; end: number; parsed: ReturnType<typeof parseFactsFence> }> = [];
  for (let i = 0; i < markers.length; i++) {
    const begin = markers[i], end = markers[i + 1];
    if (begin.kind !== 'begin' || end?.kind !== 'end' || !(begin.inlineCode || end.inlineCode)) continue;
    const parsed = parseFactsFenceFor(body.slice(begin.start, end.end), READER);
    if (parsed.facts.length || parsed.warnings.length) blocks.push({ start: begin.start, end: end.end, parsed });
  }
  return blocks;
}

/** Return only malformed live fence segments. */
export function ambiguousWithdrawalFenceSegments(body: string): string[] {
  const markers = literalFenceMarkers(body), segments: string[] = [], inlineBlocks = inlineCodeFenceBlocks(body, markers);
  const inlineEnds = new Set(inlineBlocks.map(block => block.end));
  let boundary = 0;
  let open: { start: number } | undefined;
  for (const marker of markers) {
    if (marker.kind === 'begin') {
      if (marker.inlineCode) continue;
      if (open) segments.push(body.slice(open.start, marker.start));
      open = { start: marker.start };
      continue;
    }
    if (!open) {
      if (inlineEnds.has(marker.end)) { boundary = marker.end; continue; }
      if (marker.inlineCode) continue;
      segments.push(body.slice(boundary, marker.end));
      boundary = marker.end;
      continue;
    }
    const segment = body.slice(open.start, marker.end);
    if (parseFactsFenceFor(segment, READER).warnings.length) segments.push(segment);
    boundary = marker.end;
    open = undefined;
  }
  if (open) segments.push(body.slice(open.start));
  for (const block of inlineBlocks) {
    if (block.parsed.warnings.length) segments.push(body.slice(block.start, block.end));
  }
  return segments;
}

/** A shortlisted claim inside an unparseable live fence is conservatively page-affecting. */
export function hasAmbiguousWithdrawalFence(body: string): boolean {
  return ambiguousWithdrawalFenceSegments(body).length > 0;
}

/** Both fingerprints `overlayWithdrawalBody` looks a fence row's claim up by: the normalized claim and the raw normalized-line claim. */
export function fenceClaimHashes(normalizedTexts: readonly string[]): string[] {
  const hashes = new Set<string>();
  for (const text of normalizedTexts) {
    if (!text.includes('gbrain:facts:begin')) continue;
    for (const block of withdrawalFenceBlocks(text)) {
      for (const f of block.parsed.facts) {
        hashes.add(createHash('sha256').update(normalizeLoweredClaim(f.claim)).digest('hex'));
        hashes.add(createHash('sha256').update(f.claim).digest('hex'));
      }
    }
  }
  return [...hashes];
}

/**
 * Wave B: the per-segment form of the overlay's block walk. A segment is overlaid alone (`overlayWithdrawalBody` over
 * its text, so the WITHDRAWAL_MARKER_LIMIT applies to one segment), which is exact for every block inside it: the
 * segmenter never cuts inside a fence block except at a forced cut. Returns the runs of a block a forced cut splits,
 * which a lone segment cannot overlay: `[0, head)`, the end of a block opened in an earlier segment (`entryOpen`), and
 * `[tail, length)`, a block still open at the segment's end (`tail = 0` when the whole segment is inside one).
 */
export function partialFenceRuns(text: string, entryOpen: boolean): { head: number; tail: number } {
  let open: number | null = entryOpen ? -1 : null;
  let head = 0;
  for (const marker of literalFenceMarkers(text)) {
    if (marker.kind === 'begin') {
      if (!marker.inlineCode) open = marker.start;
      continue;
    }
    if (open === null) continue;
    if (open === -1) head = marker.end;
    open = null;
  }
  return { head, tail: open === null ? text.length : Math.max(open, 0) };
}

/** One complete facts fence without the rows in `rowNums`; every other line stays as it is. The fence must parse without warnings. */
export function dropFactsFenceRows(fence: string, rowNums: ReadonlySet<number>): string {
  return FACTS_FENCE_BEGIN + editTableRows(fence.slice(FACTS_FENCE_BEGIN.length, -FACTS_FENCE_END.length), rowNums, header => header.findIndex(cell => cell.trim() === '#')) + FACTS_FENCE_END;
}

/**
 * Strike the rows in `strikeRows` inside a facts fence that parses without warnings, keeping every other line, such as a
 * person's note, byte for byte. So does a row that is struck already, whose padding would otherwise set a page apart from its file.
 */
export function strikeFactsFenceRows(blockText: string, strikeRows: ReadonlyMap<number, ParsedFact>): string {
  const inner = blockText.slice(FACTS_FENCE_BEGIN.length, blockText.length - FACTS_FENCE_END.length);
  const lines = inner.split('\n');
  let sawHeader = false;
  // The header's width before it got `context`, until its separator or the first row. A line of dashes of any other width is a person's own.
  let widened = 0;
  let layout: FactsFenceColumn[] = [];
  let named = 0;
  let rowNumCol = 0;
  let claimCol = -1;
  let validUntilCol = -1;
  let contextCol = -1;
  const kept: string[] = [];
  for (const line of lines) {
    if (!line.trim()) { kept.push(line); continue; }
    const cells = parseRowCells(line);
    if (!cells) { kept.push(line); continue; }
    if (!sawHeader) {
      const lower = cells.map(c => c.toLowerCase());
      if (lower.includes('claim') && lower.includes('kind')) {
        sawHeader = true;
        const header = factsHeaderLayout(cells, HOLDING_FACTS_COLUMNS);
        if (!('problem' in header)) {
          ({ layout, named } = header);
          rowNumCol = layout.indexOf('#');
          claimCol = layout.indexOf('claim');
          validUntilCol = layout.indexOf('valid_until');
          contextCol = layout.indexOf('context');
          // A layout in the canonical order lists every column, also those after the last one this header names.
          if (contextCol === -1 || contextCol >= named) {
            const cr = line.endsWith('\r') ? '\r' : '';
            if (contextCol === -1) {
              contextCol = layout.length;
              layout = [...layout, 'context'];
            }
            named += 1;
            widened = cells.length;
            kept.push(`| ${[...cells.map(c => escapeFenceCell(c)), 'context'].join(' | ')} |${cr}`);
            continue;
          }
        }
      }
      kept.push(line);
      continue;
    }
    if (isSeparatorRow(cells)) {
      if (cells.length === widened) {
        widened = 0;
        const cr = line.endsWith('\r') ? '\r' : '';
        kept.push(`| ${[...cells, '---'].join(' | ')} |${cr}`);
      } else {
        kept.push(line);
      }
      continue;
    }
    widened = 0;
    if (!layout.length || factsRowProblem(layout, named, cells)) {
      kept.push(line);
      continue;
    }
    const rowNum = parseInt(cells[rowNumCol] ?? '', 10);
    if (!Number.isFinite(rowNum)) { kept.push(line); continue; }
    const struck = strikeRows.get(rowNum);
    if (!struck) { kept.push(line); continue; }
    const cr = line.endsWith('\r') ? '\r' : '';
    const before = cells.map(c => escapeFenceCell(c)), escaped = [...before];
    if (claimCol >= 0 && claimCol < escaped.length) escaped[claimCol] = `~~${escapeFenceCell(struck.claim)}~~`;
    if (validUntilCol >= 0 && validUntilCol < escaped.length) escaped[validUntilCol] = escapeFenceCell(struck.validUntil ?? '');
    if (contextCol >= 0 && struck.context !== undefined) {
      while (escaped.length <= contextCol) escaped.push('');
      escaped[contextCol] = escapeFenceCell(struck.context);
    }
    kept.push(escaped.length === before.length && escaped.every((cell, at) => cell === before[at]) ? line : `| ${escaped.join(' | ')} |${cr}`);
  }
  return FACTS_FENCE_BEGIN + kept.join('\n') + FACTS_FENCE_END;
}

/** `body` with each facts fence that parses without warnings rendered again from its rows, which loses whatever a row can't hold. For comparing only, never for storing. */
export function renderFactsFences(body: string): string {
  if (!body.includes('gbrain:facts:begin')) return body;
  for (const block of withdrawalFenceBlocks(body).reverse()) {
    if (!block.parsed.warnings.length) body = body.slice(0, block.start) + renderFactsTable(block.parsed.facts) + body.slice(block.end);
  }
  return body;
}

/** `1.0` and `1.00` as `1`. Compared as text, because a number would round digits a person typed. */
function plainDecimal(cell: string): string {
  const text = cell.trim();
  return /^\d+\.\d+$/.test(text) ? text.replace(/\.?0+$/, '') : text;
}

/** Every value of a facts fence by row and column, or null when it holds anything else, such as a note or a column gbrain doesn't know. */
function factsFenceValues(fence: string): string | null {
  let columns: FactsFenceColumn[] | undefined;
  const rows: string[] = [];
  for (const line of fence.slice(FACTS_FENCE_BEGIN.length, -FACTS_FENCE_END.length).split('\n').filter(line => line.trim())) {
    const cells = parseRowCells(line);
    if (!cells) return null;
    if (columns && isSeparatorRow(cells)) continue;
    if (!columns) {
      const header = factsHeaderLayout(cells, HOLDING_FACTS_COLUMNS);
      if ('problem' in header) return null;
      columns = header.layout;
      continue;
    }
    const layout = columns;
    if (cells.slice(layout.length).some(cell => cell.trim())) return null;
    rows.push(JSON.stringify(cells.map((cell, at): [string, string] => [layout[at]!, layout[at] === 'confidence' ? plainDecimal(cell) : cell.trim()])
      .filter(([, value]) => value !== '').sort(([a], [b]) => (a < b ? -1 : 1))));
  }
  return JSON.stringify(rows);
}

/** `body` with each facts fence rendered again where that changes its layout and nothing else: padding, separator line, column order. */
export function plainFactsLayout(body: string): string {
  if (!body.includes('gbrain:facts:begin')) return body;
  for (const block of withdrawalFenceBlocks(body).reverse()) {
    const values = block.parsed.warnings.length ? null : factsFenceValues(body.slice(block.start, block.end));
    const rendered = values === null ? '' : renderFactsTable(block.parsed.facts);
    if (values !== null && factsFenceValues(rendered) === values) body = body.slice(0, block.start) + rendered + body.slice(block.end);
  }
  return body;
}

/** Both bodies of a page with `render` applied, for a comparison: `renderFactsFences` leaves out what rendering loses, `plainFactsLayout` only the layout (#13031: older versions stored a page with a forgotten row with its table rendered, and left the file as its author laid it out). */
export function renderFactsBodies(page: { compiled_truth: string; timeline?: string | null }, render = renderFactsFences) {
  return { compiled_truth: render(page.compiled_truth), timeline: render(page.timeline ?? '') };
}

/** Of the ledger rows with the claim's fingerprint, the one that covers its signs too (claim-marks.ts): a purge first, else the last one. */
function coveringRow(rows: readonly PageWithdrawal[] | undefined, claim: string): PageWithdrawal | undefined {
  if (!rows) return undefined;
  let marks: string | undefined, found: PageWithdrawal | undefined;
  for (const w of rows) {
    if (w.marks !== undefined && !marksCover(w.marks, marks ??= ledgerMarks(claim))) continue;
    if (!found?.purged) found = w;
  }
  return found;
}

/** Apply hashes from DB-normalized companion text to the original Markdown. */
export function overlayWithdrawalBody(body: string, normalizedBody: string, withdrawals: PageWithdrawal[]): string {
  if (!withdrawals.length || !body.includes('gbrain:facts:begin')) return body;
  const ledger = new Map<string, PageWithdrawal[]>();
  for (const w of withdrawals) {
    const key = `${w.visibility}:${w.fact_hash}`;
    ledger.set(key, [...ledger.get(key) ?? [], w]);
  }
  const blocks = withdrawalFenceBlocks(body), normalized = withdrawalFenceBlocks(normalizedBody);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i], norm = normalized[i];
    if (!norm || block.parsed.warnings.length || norm.parsed.warnings.length) continue;
    const claims = new Map(norm.parsed.facts.map(f => [f.rowNum, f.claim]));
    const drop = new Set<number>();
    const strikeRows = new Map<number, ParsedFact>();
    // A purge tombstone drops the row (the claim leaves the canonical text); a withdrawal strikes it.
    for (const f of block.parsed.facts) {
      const claim = claims.get(f.rowNum);
      if (claim === undefined) continue;
      const entry = coveringRow(ledger.get(`${f.visibility}:${createHash('sha256').update(normalizeLoweredClaim(claim)).digest('hex')}`), f.claim)
        ?? coveringRow(ledger.get(`${f.visibility}:${createHash('sha256').update(claim).digest('hex')}`), f.claim);
      if (entry?.purged) drop.add(f.rowNum);
      else if (entry) strikeRows.set(f.rowNum, withdrawnFact(f, new Date(entry.withdrawn_at).toISOString().slice(0, 10)));
    }
    if (!drop.size && !strikeRows.size) continue;
    // Line by line, never rendered again from the parsed rows: this text replaces the stored page, so a note, a currency
    // sign or a digit lost here is lost for good (#13031).
    let fence = body.slice(block.start, block.end);
    if (drop.size) fence = dropFactsFenceRows(fence, drop);
    if (strikeRows.size) fence = strikeFactsFenceRows(fence, strikeRows);
    body = body.slice(0, block.start) + fence + body.slice(block.end);
  }
  return body;
}
