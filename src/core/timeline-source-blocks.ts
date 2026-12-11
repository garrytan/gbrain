import type { BrainEngine } from './engine.ts';
import { TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN, inlineCitationSourceEntries, isDatedTimelineLine, startsMarkdownBlock } from './timeline-citations.ts';
import { findTimelineSourceDelimiter, TIMELINE_HEADING_RE } from './link-extraction.ts';
import { protectedRegions } from './fence-scan.ts';
import { StringDecoder } from 'node:string_decoder';
import { initialRegionScan, protectedRegionScan } from './page-body/region-scan.ts';
import { remoteTargetHidden } from './persistence/page-visibility.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';
import { isMaterializedMarkerLine } from './timeline-marker.ts';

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

/** The read and save paths use the same dated-bullet and indented-detail boundaries. */
export function sourceBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  let continuation: { block: { source: string; text: string }; hasDetail: boolean; afterBlank: boolean } | null = null;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    const en = protectedLine ? null : TIMELINE_LINE_RE.exec(line);
    const cn = protectedLine || en ? null : TIMELINE_LINE_RE_CN.exec(line);
    const bullet = en ?? cn;
    const at = en ? (en[2]!.includes('|') ? findTimelineSourceDelimiter(en[3]!) : -1)
      : cn ? (cn[4]!.includes('|') ? findTimelineSourceDelimiter(cn[5]!) : -1) : -1;
    const source = at >= 0 ? (en ? en[3]! : cn![5]!).slice(0, at).trim() : '';
    if (!protectedLine && bullet) {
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

/** Resolve each source once, under the caller's own visibility policy. */
async function hiddenSourceLookup(engine: BrainEngine, sourceId: string, hidden: (slug: string) => Promise<boolean>): Promise<(slug: string) => Promise<boolean>> {
  const seen = new Map<string, boolean>();
  return async slug => {
    if (!slug) return false;
    if (!seen.has(slug)) seen.set(slug, await hidden(await engine.resolveSlugWithAlias(slug, sourceId)));
    return seen.get(slug) === true;
  };
}

/** Replace a dated timeline line's characters with spaces so the inline-citation pass skips it like the extractor does. */
const maskDatedLine = (line: string): string => isDatedTimelineLine(line) ? line.replace(/[^\n]/g, ' ') : line;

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
export async function filterSourceBlocks(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>): Promise<string> {
  if (!body.includes('|') && !body.includes('[Source:')) return body;
  const lines = body.split('\n');
  const dropped = new Array<boolean>(lines.length).fill(false);
  const hiddenSlug = await hiddenSourceLookup(engine, sourceId, hidden);

  // The dated-bullet pass, over the same blocks the save path parses.
  const blocks = sourceBlocks(body);
  let cursor = 0;
  const spans = blocks.map(block => {
    const start = cursor;
    cursor += block.text.split('\n').length;
    return { start, end: cursor, block };
  });
  for (const [index, span] of spans.entries()) {
    if (!(await hiddenSlug(span.block.source))) continue;
    for (let line = span.start; line < span.end; line++) dropped[line] = true;
    // A materialized marker directly above this bullet belongs to it.
    for (let above = index - 1; above >= 0; above--) {
      const previous = spans[above]!;
      if (previous.end !== span.start || !isMaterializedMarkerLine(lines[previous.start])) break;
      for (let line = previous.start; line < previous.end; line++) dropped[line] = true;
    }
  }

  // The inline-citation pass: one paragraph per run of plain lines, split
  // where the canonical paragraph grammar splits (blank and comment-only
  // lines, headings and list items) and skipping dated lines the extractor's
  // inline pass skips.
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  let group: number[] = [];
  const groups: number[][] = [];
  const flush = () => { if (group.length) groups.push(group); group = []; };
  for (const [index, line] of lines.entries()) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    if (protectedLine) { flush(); continue; }
    const trimmed = line.trim();
    if (trimmed.length === 0 || (trimmed.length >= 7 && trimmed.startsWith('<!--') && trimmed.endsWith('-->'))) { flush(); continue; }
    if (startsMarkdownBlock(line)) { flush(); groups.push([index]); continue; }
    group.push(index);
  }
  flush();
  for (const group of groups) {
    const text = group.map(index => maskDatedLine(lines[index]!)).join('\n');
    const sources = inlineCitationSourceEntries(text).map(entry => entry.source);
    if (!sources.length) continue;
    if (await sources.reduce(async (hiddenSoFar, slug) => (await hiddenSoFar) || (await hiddenSlug(slug)), Promise.resolve(false))) {
      for (const index of group) dropped[index] = true;
    }
  }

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
 * Every citation source slug a stream of body bytes names, under sourceBlocks'
 * protected-region grammar: the dated-bullet grammar per line, and the inline
 * `[Source: …, YYYY-MM-DD]` grammar (`inlineCitationSourceEntries`) over each
 * paragraph the bytes carry — blank and comment-only lines and markdown block
 * starts split paragraphs, so a citation named anywhere in a streamed segmented
 * page's bytes reaches the same hidden-source checks the bullet sources do.
 */
export async function streamCitationSources(read: (bytes: number) => Promise<Uint8Array | null>): Promise<string[]> {
  const sources = new Set<string>();
  const utf8 = new StringDecoder('utf8'); // a multibyte character split across reads never corrupts a line
  const regions = initialRegionScan(false);
  let carry = '';
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join('\n');
    paragraph = [];
    for (const entry of inlineCitationSourceEntries(text)) sources.add(entry.source);
  };
  const line = (text: string) => {
    const start = regions.split.pos;
    const wasProtected = regions.track.open !== null;
    const scanned = protectedRegionScan(regions, `${text}\n`);
    if (wasProtected || regions.track.open !== null || scanned.regions.some(region => region.start <= start && region.end > start)) { flushParagraph(); return; }
    for (const block of sourceBlocks(text)) if (block.source) sources.add(block.source);
    const trimmed = text.trim();
    if (trimmed.length === 0 || (trimmed.length >= 7 && trimmed.startsWith('<!--') && trimmed.endsWith('-->'))) { flushParagraph(); return; }
    if (startsMarkdownBlock(text)) { flushParagraph(); paragraph.push(text); flushParagraph(); return; }
    paragraph.push(text);
  };
  for (let chunk: Uint8Array | null; (chunk = await read(1 << 20)) !== null;) {
    carry += utf8.write(Buffer.from(chunk));
    const lines = carry.split('\n');
    carry = lines.pop() ?? '';
    for (const text of lines) line(text);
  }
  carry += utf8.end();
  if (carry) line(carry);
  flushParagraph();
  return [...sources];
}

/** The save and read paths ask the same question: is this citation source hidden from the current remote caller? */
export async function remoteHiddenSource(engine: Pick<BrainEngine, 'readPageHiddenFromCaller' | 'resolveSlugWithAlias'>, sourceId: string, slug: string): Promise<boolean> {
  return remoteTargetHidden(engine as BrainEngine, true, sourceId, await engine.resolveSlugWithAlias(slug, sourceId));
}

/** The citation-block filter as the context surfaces use it: drop hidden source blocks from one stored body. */
export async function withoutHiddenSourceBullets(engine: BrainEngine, sourceId: string, body: string): Promise<string> {
  return filterSourceBlocks(engine, sourceId, body, slug => remoteHiddenSource(engine, sourceId, slug));
}
