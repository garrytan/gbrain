/**
 * The append precondition's tail digest (Wave B, spec 6.1): sha256 of a region's last min(4096, region bytes) raw
 * stored bytes. get_page body:'none' returns it (tail_sha256) and append_page's expected_tail_sha256 compares against
 * it. A remote caller is never given, and cannot test, a tail holding protected or facts text: a hash of hidden text
 * is a guessing oracle. Segmented pages: page-window/segmented.ts tailDigest; inline pages: here.
 */
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { BrainEngine } from '../engine.ts';
import { PROTECTED_PAIRS } from '../remote-body.ts';
import { protectedRegions } from '../fence-scan.ts';
import { citationContinuation, sourceBlocks } from '../timeline-source-blocks.ts';
import { initialRegionScan, protectedRegionScan } from './region-scan.ts';

export const APPEND_TAIL_BYTES = 4096;

export interface RegionTail {
  region: 'truth' | 'timeline';
  /** The region's last min(APPEND_TAIL_BYTES, region bytes) raw bytes. */
  bytes: Uint8Array;
  /** Those bytes hold protected or facts text: withheld from (and not testable by) a remote caller. */
  guarded: boolean;
}

export const tailSha256 = (tail: RegionTail) => createHash('sha256').update(tail.bytes).digest('hex');

/** The tail of an inline region's raw text, guarded when a facts or takes fence (or an unclosed opener) reaches it. */
export function inlineRegionTail(text: string, region: 'truth' | 'timeline'): RegionTail {
  const raw = Buffer.from(text, 'utf8');
  const from = Math.max(0, raw.length - APPEND_TAIL_BYTES);
  const { regions, truncatedAt } = protectedRegions(text, PROTECTED_PAIRS);
  const at = (index: number) => Buffer.byteLength(text.slice(0, index), 'utf8');
  return { region, bytes: raw.subarray(from), guarded: (truncatedAt !== -1 && at(truncatedAt) < raw.length) || regions.some(r => at(r.end) > from) };
}

/** An inline page's stored regions, read raw (no withdrawal overlay), as the append path compares them. */
export async function inlineRegions(engine: Pick<BrainEngine, 'executeRaw'>, pageId: number): Promise<{ truth: string; timeline: string }> {
  const [row] = await engine.executeRaw<{ compiled_truth: string | null; timeline: string | null }>('SELECT compiled_truth, timeline FROM pages WHERE id=$1', [pageId]);
  return { truth: row?.compiled_truth ?? '', timeline: row?.timeline ?? '' };
}

/**
 * A tail (or the region holding it) names a cited page the current remote caller cannot read: its hash would be a
 * guessing oracle over hidden citation text, so the tail is guarded exactly like protected or facts text.
 */
export async function hiddenCitationTailGuarded(engine: Pick<BrainEngine, 'executeRaw' | 'resolveSlugWithAlias'>, sourceId: string,
  tail: string | Uint8Array, prefix: AsyncIterable<Uint8Array> = (async function* () {})()): Promise<boolean> {
  const decoder = new StringDecoder('utf8');
  // sourceBlocks ignores every protected region. Keep that region grammar
  // across segment boundaries instead of re-parsing isolated lines.
  const regions = initialRegionScan(false);
  let line = '', source = '', sourceHasDetail = false;
  const sources = new Set<string>();
  const consume = (text: string, intersectsTail: boolean) => {
    const start = regions.split.pos;
    const wasProtected = regions.track.open !== null;
    const scanned = protectedRegionScan(regions, `${text}\n`);
    const protectedLine = wasProtected || regions.track.open !== null || scanned.regions.some(region => region.start <= start && region.end > start);
    if (protectedLine) { source = ''; sourceHasDetail = false; return; }
    const parsed = sourceBlocks(text)[0];
    if (parsed?.source) { source = parsed.source; sourceHasDetail = false; }
    else if (source) {
      const continuation = citationContinuation(text, sourceHasDetail);
      if (continuation === 'end') { source = ''; sourceHasDetail = false; }
      else if (continuation === 'continue') sourceHasDetail = true;
    }
    if (intersectsTail && source) sources.add(source);
  };
  const feed = (bytes: Uint8Array, intersectsTail: boolean) => {
    line += decoder.write(Buffer.from(bytes));
    const lines = line.split('\n');
    line = lines.pop() ?? '';
    for (const complete of lines) consume(complete, intersectsTail);
  };
  const feedPrefix = (bytes: Uint8Array) => {
    line += decoder.write(Buffer.from(bytes));
    const lines = line.split('\n');
    line = lines.pop() ?? '';
    for (const complete of lines) consume(complete, false);
  };
  for await (const bytes of prefix) feedPrefix(bytes);
  // A forced segment may end inside a continuation line. Keep the unfinished
  // line and its source state until the tail completes it.
  feed(typeof tail === 'string' ? Buffer.from(tail) : tail, true);
  line += decoder.end();
  if (line) consume(line, true);
  const { remoteHiddenSource } = await import('../timeline-source-blocks.ts');
  for (const slug of sources) if (await remoteHiddenSource(engine, sourceId, slug)) return true;
  return false;
}

/** get_page body:'none' for an inline page: the digest of its last non-empty region's tail, as tailDigest reports a segmented page's. */
export async function inlineTailDigest(engine: Pick<BrainEngine, 'executeRaw' | 'resolveSlugWithAlias'>, pageId: number, sourceId: string, remote: boolean): Promise<{ tail_sha256: string; tail_region: string } | Record<string, never>> {
  const { truth, timeline } = await inlineRegions(engine, pageId);
  const tail = timeline ? inlineRegionTail(timeline, 'timeline') : inlineRegionTail(truth, 'truth');
  if (remote && (tail.guarded || await hiddenCitationTailGuarded(engine, sourceId, timeline ? timeline : truth))) return {};
  return { tail_sha256: tailSha256(tail), tail_region: tail.region };
}
