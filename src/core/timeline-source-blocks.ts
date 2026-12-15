import type { BrainEngine } from './engine.ts';
import { TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN, citationLineKind, inlineCitationSourceEntries, isDatedTimelineLine } from './timeline-citations.ts';
import { findTimelineSourceDelimiter, TIMELINE_HEADING_RE } from './link-extraction.ts';
import { protectedRegions } from './fence-scan.ts';
import { StringDecoder } from 'node:string_decoder';
import { initialRegionScan, newLineSplit, protectedRegionScan, type LinePosition, type RegionScanState, type RegionTrack } from './page-body/region-scan.ts';
import { writtenSourceHidden, type CitationSourceEngine } from './persistence/citation-source.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';
import { isMaterializedMarkerLine } from './timeline-marker.ts';
import { fenceAfter, fenceMarker } from './citation-fence.ts';

export type CitationContinuation = 'continue' | 'hold' | 'end';

/**
 * The detail-line boundary the canonical timeline parser uses after one dated citation.
 * `afterBlank` marks a blank line already held by the block: canonical markdown paragraph
 * semantics end the block there, so only an indented line may still continue it — a plain
 * line after the blank is its own paragraph, never the bullet's detail. Callers that must
 * stay fail-closed about what MIGHT be a hidden bullet's detail (the tail digest guard)
 * omit `afterBlank` and keep the older, greedier boundary.
 */
export function citationContinuation(line: string, hasDetail: boolean, afterBlank = false): CitationContinuation {
  if (line.trim().length === 0) return hasDetail ? 'end' : 'hold';
  if (TIMELINE_HEADING_RE.test(line) || /^#{1,6}\s/.test(line) || isMaterializedMarkerLine(line)) return 'end';
  if (afterBlank) return /^\s+/.test(line) ? 'continue' : 'end';
  return /^\s+/.test(line) || (!line.startsWith('-') && !line.startsWith('*') && !line.startsWith('#')) ? 'continue' : 'end';
}

/** A dated timeline bullet's cited source ('' when it cites none), or null when the line is not a dated bullet. */
function datedBullet(line: string): { source: string } | null {
  const en = TIMELINE_LINE_RE.exec(line);
  const cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
  if (!en && !cn) return null;
  const at = en ? (en[2]!.includes('|') ? findTimelineSourceDelimiter(en[3]!) : -1)
    : (cn![4]!.includes('|') ? findTimelineSourceDelimiter(cn![5]!) : -1);
  return { source: at >= 0 ? (en ? en[3]! : cn![5]!).slice(0, at).trim() : '' };
}

/** The read and save paths use the same dated-bullet and indented-detail boundaries. */
export function sourceBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  let continuation: { block: { source: string; text: string }; hasDetail: boolean; afterBlank: boolean } | null = null;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    const parsed = protectedLine ? null : datedBullet(line);
    const source = parsed?.source ?? '';
    if (!protectedLine && parsed) {
      const block = { source, text: line };
      blocks.push(block);
      continuation = source ? { block, hasDetail: false, afterBlank: false } : null;
      continue;
    }
    if (!protectedLine && continuation) {
      const next = citationContinuation(line, continuation.hasDetail, continuation.afterBlank);
      if (next === 'hold') { continuation.block.text += `\n${line}`; continuation.afterBlank = true; continue; }
      if (next === 'continue') {
        continuation.block.text += `\n${line}`;
        continuation.hasDetail = true;
        continuation.afterBlank = false;
        continue;
      }
      continuation = null;
    }
    blocks.push({ source: '', text: line });
  }
  return blocks;
}

/**
 * Judge each source once, under the caller's own visibility policy. `hidden` gets the source as the body wrote it, not
 * its alias target: the bare-word rule reads the written form, so resolving here first let a path alias of a private
 * root-level page show, and told a bare alias of a private path apart from an unknown word.
 */
function hiddenSourceLookup(hidden: (written: string) => Promise<boolean>): (slug: string) => Promise<boolean> {
  const seen = new Map<string, boolean>();
  return async slug => {
    if (!slug) return false;
    if (!seen.has(slug)) seen.set(slug, await hidden(slug));
    return seen.get(slug) === true;
  };
}

/** Replace a dated timeline line's characters with spaces so the inline-citation pass skips it like the extractor does. */
const maskDatedLine = (line: string): string => isDatedTimelineLine(line) ? line.replace(/[^\n]/g, ' ') : line;

/**
 * One run of lines that carries citations, `[start, end)` in line numbers: a dated bullet with its detail and held
 * blank lines (`hideFrom` reaches up over the `gbrain:materialized` marker run written right above it, which hashes
 * the bullet's date/source/summary), or a paragraph group naming inline `[Source: …, YYYY-MM-DD]` sources.
 * `touched` marks a unit that reaches a line the caller flagged (the tail digest's tail).
 */
export interface CitationUnit { start: number; end: number; hideFrom: number; sources: string[]; touched: boolean }

/**
 * The one citation grammar every hide-or-guard path reads, fed a line at a time: dated bullets under sourceBlocks'
 * continuation boundary, and inline paragraph groups under timeline-citations' citationLineKind grouping with dated
 * lines masked as the extractor's inline pass skips them. `greedy` keeps the older, wider detail boundary the tail
 * digest guard uses (it must stay fail-closed about what MIGHT be a hidden bullet's detail).
 */
export class CitationScan {
  private readonly units: CitationUnit[] = [];
  private line = 0;
  private bullet: { unit: CitationUnit; hasDetail: boolean; afterBlank: boolean } | null = null;
  private markerFrom = -1;
  private group: string[] = [];
  private groupFrom = 0;
  private groupTouched = false;
  // The code fence open after the last line, page-wide. A group is parsed alone, so fenced code (its fence lines too)
  // ends a group and never joins one: a block holding a blank line would otherwise split, its closing fence read as an
  // opener and the prose after it as code.
  private fence: string | undefined;
  constructor(private readonly greedy = false) {}

  push(text: string, isProtected: boolean, touched = false): void {
    const index = this.line++;
    const inCode = this.fence !== undefined;
    this.fence = nextFence(this.fence, text);
    this.pushBullet(text, index, isProtected, touched);
    if (isProtected || inCode || this.fence !== undefined) this.flushGroup();
    else this.pushGroup(text, index, touched);
    this.markerFrom = isMaterializedMarkerLine(text) ? (this.markerFrom >= 0 ? this.markerFrom : index) : -1;
  }

  private pushBullet(text: string, index: number, isProtected: boolean, touched: boolean): void {
    if (isProtected) { if (this.greedy) this.bullet = null; return; }
    const parsed = datedBullet(text);
    if (parsed && (parsed.source || !this.greedy)) {
      this.bullet = null;
      if (!parsed.source) return;
      const unit = { start: index, end: index + 1, hideFrom: this.markerFrom >= 0 ? this.markerFrom : index, sources: [parsed.source], touched };
      this.units.push(unit);
      this.bullet = { unit, hasDetail: false, afterBlank: false };
      return;
    }
    const open = this.bullet;
    if (!open) return;
    const next = citationContinuation(text, open.hasDetail, this.greedy ? false : open.afterBlank);
    if (next === 'end') { this.bullet = null; return; }
    open.unit.end = index + 1;
    open.unit.touched ||= touched;
    if (next === 'hold') open.afterBlank = !this.greedy;
    else { open.hasDetail = true; open.afterBlank = false; }
  }

  private pushGroup(text: string, index: number, touched: boolean): void {
    const kind = citationLineKind(text);
    if (kind !== 'plain') this.flushGroup();
    if (kind === 'break') return;
    if (!this.group.length) { this.groupFrom = index; this.groupTouched = false; }
    this.group.push(maskDatedLine(text));
    this.groupTouched ||= touched;
  }

  private flushGroup(): void {
    if (!this.group.length) return;
    const lines = this.group;
    this.group = [];
    const sources = inlineCitationSourceEntries(lines.join('\n')).map(entry => entry.source);
    if (sources.length) this.units.push({ start: this.groupFrom, end: this.groupFrom + lines.length, hideFrom: this.groupFrom, sources, touched: this.groupTouched });
  }

  /** The units whose extent is settled, dropped from the scan (a stream never holds one per bullet). */
  take(): CitationUnit[] {
    const open = this.bullet?.unit;
    const done = this.units.filter(unit => unit !== open);
    this.units.length = 0;
    if (open) this.units.push(open);
    return done;
  }

  finish(): CitationUnit[] {
    this.flushGroup();
    this.bullet = null;
    return this.take();
  }
}

/** The code fence open after `line`, by stripCodeBlocks' fence rule (markdown-code.ts; citation-fence.ts, shared with the segmenter). */
function nextFence(fence: string | undefined, line: string): string | undefined {
  const next = fenceAfter(fence ? { c: fence[0] as '`' | '~', n: fence.length } : null, fenceMarker(line));
  return next ? next.c.repeat(next.n) : undefined;
}

/** Every unit of one stored body, under the page-wide protected-region grammar sourceBlocks reads. */
export function scanCitations(body: string): { lines: string[]; units: CitationUnit[] } {
  const lines = body.split('\n');
  if (!body.includes('|') && !body.includes('[Source:')) return { lines, units: [] };
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const scan = new CitationScan();
  let offset = 0;
  for (const line of lines) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    scan.push(line, protectedLine);
  }
  return { lines, units: scan.finish() };
}

/** Every distinct citation source the units name. */
export const unitSources = (units: readonly CitationUnit[]): Set<string> => new Set(units.flatMap(unit => unit.sources));

/** The merged line spans `[from, to)` of the units naming any of the hidden sources, marker runs above hidden bullets included. */
export function hiddenLineSpans(units: readonly CitationUnit[], hidden: ReadonlySet<string>): Array<[number, number]> {
  const spans = units.filter(unit => unit.sources.some(source => hidden.has(source))).map((unit): [number, number] => [unit.hideFrom, unit.end]).sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/**
 * The body with every line a caller cannot read dropped, whole blocks and
 * whole paragraphs:
 *
 * - a dated bullet citing a hidden source drops with its indented detail and
 *   with the `gbrain:materialized` marker written right above it — that
 *   marker hashes the hidden bullet's date/source/summary, so leaving it
 *   behind would still let a reader confirm a candidate tuple;
 * - a paragraph naming a hidden source through an inline
 *   `[Source: …, YYYY-MM-DD]` citation drops whole, under the same grammar the
 *   timeline extractor reads (`inlineCitationSourceEntries`), so neither the
 *   paragraph nor the cited slug and date stay readable;
 * - citations the grammar does not read (inside inline code, fenced code or
 *   comments) are markup examples, not citations, and stay.
 *
 * Callers who can read every cited source get their original bytes back.
 */
export async function filterSourceBlocks(body: string, hidden: (written: string) => Promise<boolean>): Promise<string> {
  const { lines, units } = scanCitations(body);
  if (!units.length) return body;
  const hiddenSlug = hiddenSourceLookup(hidden);
  const hiddenSet = new Set<string>();
  for (const slug of unitSources(units)) if (await hiddenSlug(slug)) hiddenSet.add(slug);
  const dropped = new Array<boolean>(lines.length).fill(false);
  for (const [from, to] of hiddenLineSpans(units, hiddenSet)) for (let line = from; line < to; line++) dropped[line] = true;
  return lines.filter((_, index) => !dropped[index]).join('\n');
}

/** True when the text holds any dated citation bullet or inline citation (the read and save paths share this grammar). */
export function citationCandidatePresent(body: string): boolean {
  if (!body.includes('|') && !body.includes('[Source:')) return false;
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    if (protectedLine) continue;
    if (TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line)) return true;
    if (line.includes('[Source:')) return true;
  }
  return false;
}

/**
 * The citation units of a stream of body bytes, line by line under the protected-region grammar the stored body uses
 * (replayed from the region start, or seeded from a segment's cut state), without holding the stream. Lines written
 * with `touched` false are context only: a unit is kept when it reaches a touched line.
 */
export class CitationStream {
  private readonly decoder = new StringDecoder('utf8'); // a multibyte character split across reads never corrupts a line
  private readonly regions: RegionScanState;
  private readonly scan: CitationScan;
  private carry = '';
  readonly sources = new Set<string>();
  constructor(opts: { greedy?: boolean; seed?: { track: RegionTrack; at: LinePosition } } = {}) {
    this.regions = opts.seed ? { trusted: false, track: structuredClone(opts.seed.track), split: newLineSplit(0, opts.seed.at) } : initialRegionScan(false);
    this.scan = new CitationScan(opts.greedy);
  }

  write(bytes: Uint8Array, touched: boolean): void {
    this.carry += this.decoder.write(Buffer.from(bytes));
    const lines = this.carry.split('\n');
    this.carry = lines.pop() ?? '';
    for (const text of lines) this.line(text, touched);
  }

  /** Close the stream; the unfinished last line counts as touched. */
  end(): Set<string> {
    this.carry += this.decoder.end();
    if (this.carry) this.line(this.carry, true);
    this.carry = '';
    this.collect(this.scan.finish());
    return this.sources;
  }

  private line(text: string, touched: boolean): void {
    const start = this.regions.split.pos;
    const wasProtected = this.regions.track.open !== null;
    const scanned = protectedRegionScan(this.regions, `${text}\n`);
    const isProtected = wasProtected || this.regions.track.open !== null || scanned.regions.some(region => region.start <= start && region.end > start);
    this.scan.push(text, isProtected, touched);
    this.collect(this.scan.take());
  }

  private collect(units: CitationUnit[]): void {
    for (const unit of units) if (unit.touched) for (const source of unit.sources) this.sources.add(source);
  }
}

/**
 * Every citation source slug a stream of body bytes names, under sourceBlocks'
 * protected-region grammar: the dated-bullet grammar per line, and the inline
 * `[Source: …, YYYY-MM-DD]` grammar (`inlineCitationSourceEntries`) over each
 * paragraph the bytes carry — blank and comment-only lines and markdown block
 * starts split paragraphs, so a citation named anywhere in a streamed segmented
 * page's bytes reaches the same hidden-source checks the bullet sources do.
 */
export async function streamCitationSources(read: (bytes: number) => Promise<Uint8Array | null>): Promise<string[]> {
  const stream = new CitationStream();
  for (let chunk: Uint8Array | null; (chunk = await read(1 << 20)) !== null;) stream.write(chunk, true);
  return [...stream.end()];
}

/** The save and read paths ask the same question: is this citation source hidden from the current remote caller? */
export async function remoteHiddenSource(engine: CitationSourceEngine & Pick<BrainEngine, 'resolveSlugWithAlias'>, sourceId: string, slug: string): Promise<boolean> {
  return writtenSourceHidden(engine, sourceId, slug);
}

/** The citation-block filter as the context surfaces use it: drop hidden source blocks from one stored body. */
export async function withoutHiddenSourceBullets(engine: BrainEngine, sourceId: string, body: string): Promise<string> {
  return filterSourceBlocks(body, written => remoteHiddenSource(engine, sourceId, written));
}
