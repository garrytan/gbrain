import type { BrainEngine } from './engine.ts';
import { TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN } from './timeline-citations.ts';
import { findTimelineSourceDelimiter, TIMELINE_HEADING_RE } from './link-extraction.ts';
import { protectedRegions } from './fence-scan.ts';
import { StringDecoder } from 'node:string_decoder';
import { initialRegionScan, protectedRegionScan } from './page-body/region-scan.ts';
import { remoteTargetHidden } from './persistence/page-visibility.ts';
import { PROTECTED_PAIRS } from './remote-body.ts';
import { isMaterializedMarkerLine } from './timeline-marker.ts';

export type CitationContinuation = 'continue' | 'hold' | 'end';

/** The detail-line boundary the canonical timeline parser uses after one dated citation. */
export function citationContinuation(line: string, hasDetail: boolean): CitationContinuation {
  if (line.trim().length === 0) return hasDetail ? 'end' : 'hold';
  if (TIMELINE_HEADING_RE.test(line) || /^#{1,6}\s/.test(line) || isMaterializedMarkerLine(line)) return 'end';
  return /^\s+/.test(line) || (!line.startsWith('-') && !line.startsWith('*') && !line.startsWith('#')) ? 'continue' : 'end';
}

/** The read and save paths use the same dated-bullet and indented-detail boundaries. */
export function sourceBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  let continuation: { block: { source: string; text: string }; hasDetail: boolean } | null = null;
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
      continuation = source ? { block, hasDetail: false } : null;
      continue;
    }
    if (!protectedLine && continuation) {
      const next = citationContinuation(line, continuation.hasDetail);
      if (next === 'hold') { continuation.block.text += `\n${line}`; continue; }
      if (next === 'continue') {
        continuation.block.text += `\n${line}`;
        continuation.hasDetail = true;
        continue;
      }
      continuation = null;
    }
    blocks.push({ source: '', text: line });
  }
  return blocks;
}

/** Resolve each source once, under the caller's own visibility policy. */
async function hiddenBlocks(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>) {
  const seen = new Map<string, boolean>();
  const blocks = sourceBlocks(body);
  for (const block of blocks) {
    if (block.source && !seen.has(block.source)) seen.set(block.source, await hidden(await engine.resolveSlugWithAlias(block.source, sourceId)));
  }
  return blocks.map(block => ({ ...block, hidden: seen.get(block.source) === true }));
}

export async function filterSourceBlocks(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>): Promise<string> {
  if (!body.includes('|')) return body;
  return (await hiddenBlocks(engine, sourceId, body, hidden)).filter(block => !block.hidden).map(block => block.text).join('\n');
}

/** True when the text holds any dated citation bullet (the read and save paths share this grammar). */
export function citationCandidatePresent(body: string): boolean {
  if (!body.includes('|')) return false;
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  let offset = 0;
  for (const line of body.split('\n')) {
    const protectedLine = (truncatedAt >= 0 && offset >= truncatedAt) || regions.some(region => offset >= region.start && offset < region.end);
    offset += line.length + 1;
    if (protectedLine) continue;
    if (TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line)) return true;
  }
  return false;
}

/** Every citation source slug a stream of body bytes names, under sourceBlocks' protected-region grammar. */
export async function streamCitationSources(read: (bytes: number) => Promise<Uint8Array | null>): Promise<string[]> {
  const sources = new Set<string>();
  const utf8 = new StringDecoder('utf8'); // a multibyte character split across reads never corrupts a line
  const regions = initialRegionScan(false);
  let carry = '';
  const line = (text: string) => {
    const start = regions.split.pos;
    const wasProtected = regions.track.open !== null;
    const scanned = protectedRegionScan(regions, `${text}\n`);
    if (wasProtected || regions.track.open !== null || scanned.regions.some(region => region.start <= start && region.end > start)) return;
    for (const block of sourceBlocks(text)) if (block.source) sources.add(block.source);
  };
  for (let chunk: Uint8Array | null; (chunk = await read(1 << 20)) !== null;) {
    carry += utf8.write(Buffer.from(chunk));
    const lines = carry.split('\n');
    carry = lines.pop() ?? '';
    for (const text of lines) line(text);
  }
  carry += utf8.end();
  if (carry) line(carry);
  return [...sources];
}

/** The save and read paths ask the same question: is this citation source hidden from the current remote caller? */
export async function remoteHiddenSource(engine: Pick<BrainEngine, 'executeRaw' | 'resolveSlugWithAlias'>, sourceId: string, slug: string): Promise<boolean> {
  return remoteTargetHidden(engine as BrainEngine, true, sourceId, await engine.resolveSlugWithAlias(slug, sourceId));
}

/** The citation-block filter as the context surfaces use it: drop hidden source blocks from one stored body. */
export async function withoutHiddenSourceBullets(engine: BrainEngine, sourceId: string, body: string): Promise<string> {
  return filterSourceBlocks(engine, sourceId, body, slug => remoteHiddenSource(engine, sourceId, slug));
}
