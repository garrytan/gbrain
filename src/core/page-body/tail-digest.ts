/**
 * The append precondition's tail digest (Wave B, spec 6.1): sha256 of a region's last min(4096, region bytes) raw
 * stored bytes. get_page body:'none' returns it (tail_sha256) and append_page's expected_tail_sha256 compares against
 * it. A remote caller is never given, and cannot test, a tail holding protected or facts text: a hash of hidden text
 * is a guessing oracle. Segmented pages: segmentedTailDigest below; inline pages: here.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { PROTECTED_PAIRS } from '../remote-body.ts';
import { protectedRegions } from '../fence-scan.ts';
import { CitationStream, remoteHiddenSource } from '../timeline-source-blocks.ts';
import type { CitationSourceEngine } from '../persistence/citation-source.ts';
import type { LinePosition, RegionTrack } from './region-scan.ts';
import type { BodyRow, SegmentedBody } from './read-range.ts';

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
 *
 * With `seed`, the scan starts from the stored cut state of the tail's first segment (the untrusted region track
 * and line position `entry_state` carries, plus the invariant that no citation block is open at a cut — cuts are
 * blocked while one is), so no prefix is read. A tail's citation block then lies wholly inside the scanned rows.
 */
export async function hiddenCitationTailGuarded(engine: CitationSourceEngine & Pick<BrainEngine, 'executeRaw' | 'resolveSlugWithAlias'>, sourceId: string,
  tail: string | Uint8Array, prefix: AsyncIterable<Uint8Array> = (async function* () {})(),
  seed?: { track: RegionTrack; at: LinePosition }): Promise<boolean> {
  // The stream keeps the stored body's protected-region grammar across segment boundaries instead of re-parsing
  // isolated lines: replayed from the region start, or seeded from the tail's first segment's cut state. It reads
  // the same dated-bullet and inline-paragraph citations the read filter drops, with the greedy detail boundary.
  const stream = new CitationStream({ greedy: true, seed });
  if (!seed) for await (const bytes of prefix) stream.write(bytes, false);
  stream.write(typeof tail === 'string' ? Buffer.from(tail) : tail, true);
  for (const slug of stream.end()) if (await remoteHiddenSource(engine, sourceId, slug)) return true;
  return false;
}

/** get_page body:'none' for an inline page: the digest of its last non-empty region's tail, as tailDigest reports a segmented page's. */
export async function inlineTailDigest(engine: CitationSourceEngine & Pick<BrainEngine, 'executeRaw' | 'resolveSlugWithAlias'>, pageId: number, sourceId: string, remote: boolean): Promise<{ tail_sha256: string; tail_region: string } | Record<string, never>> {
  const { truth, timeline } = await inlineRegions(engine, pageId);
  const tail = timeline ? inlineRegionTail(timeline, 'timeline') : inlineRegionTail(truth, 'truth');
  if (remote && (tail.guarded || await hiddenCitationTailGuarded(engine, sourceId, timeline ? timeline : truth))) return {};
  return { tail_sha256: tailSha256(tail), tail_region: tail.region };
}

/**
 * get_page body:'none' for a segmented page: the digest of its last non-empty region's tail when the caller may test
 * it (page-window/segmented.ts's tailDigest, with the hidden-citation guard seeded from the stored cut state of the
 * tail's first segment when the manifest carries it — the prefix replay streams the whole region, and a remote read
 * costs what it returns). A row an older build wrote, an unjudgeable segment, or a cut state that says a citation
 * block or a mid-line piece reaches the tail falls back to that full replay, fail closed.
 */
export async function segmentedTailDigest(engine: BrainEngine, body: SegmentedBody, remote: boolean): Promise<{ tail_sha256: string; tail_region: string } | Record<string, never>> {
  const { segmentedReadWork } = await import('../page-window/segmented.ts');
  segmentedReadWork.units += body.rows.length;
  const region = body.rows.some(r => r.region === 'timeline' && r.byteLen > 0) ? 'timeline' : 'truth';
  const rows = body.rows.filter(r => r.region === region);
  const tail: BodyRow[] = [];
  for (let i = rows.length - 1, bytes = 0; i >= 0 && bytes < APPEND_TAIL_BYTES; i--) { tail.unshift(rows[i]!); bytes += rows[i]!.byteLen; }
  if (!tail.length) return {};
  if (remote) {
    const [guarded] = await engine.executeRaw<{ n: unknown }>(`SELECT count(*) AS n FROM page_body_manifest WHERE page_id=$1 AND occurrence_id=ANY($2::bigint[])
      AND staging_id IS NULL AND gen_from<=$3 AND (gen_to IS NULL OR gen_to>$3) AND (protected_regions <> '[]'::jsonb OR facts_slots <> '[]'::jsonb)`,
    [body.pageId, tail.map(r => r.occurrenceId), body.generation]);
    if (Number(guarded?.n ?? 1) > 0) return {};
  }
  const texts = await engine.readSegmentTexts(body.sourceId, tail.map(r => r.sha256));
  const raw = Buffer.concat(tail.map(r => texts.get(Buffer.from(r.sha256).toString('hex')) ?? new Uint8Array()));
  segmentedReadWork.bytes += raw.length;
  if (remote) {
    const seed = remote ? await tailCitationSeed(engine, body, tail[0]!) : null;
    if (seed) {
      if (await hiddenCitationTailGuarded(engine, body.sourceId, raw, undefined, seed)) return {};
    } else {
      // One batched read for the whole prefix: never a statement per segment.
      const prefix = rows.slice(0, rows.length - tail.length);
      const prefixTexts = prefix.length ? await engine.readSegmentTexts(body.sourceId, prefix.map(r => r.sha256)) : new Map<string, Uint8Array>();
      async function* preceding(): AsyncIterable<Uint8Array> {
        for (const row of prefix) {
          const bytes = prefixTexts.get(Buffer.from(row.sha256).toString('hex'));
          if (bytes) { segmentedReadWork.bytes += bytes.length; yield bytes; }
        }
      }
      if (await hiddenCitationTailGuarded(engine, body.sourceId, raw, preceding())) return {};
    }
  }
  return { tail_sha256: createHash('sha256').update(raw.subarray(Math.max(0, raw.length - APPEND_TAIL_BYTES))).digest('hex'), tail_region: region };
}

/**
 * The tail guard's starting state from the tail's first segment's stored cut state, or null when the guard must
 * replay the region's prefix instead: any row of the generation unjudged (`cite` absent or null — an older build or
 * a long line's piece), a cut inside a line, a still-open timeline entry (a citation block could be open), or a cut
 * inside a code block (the seed carries no code-block state, so the guard would read the block's close as an opener).
 */
async function tailCitationSeed(engine: Pick<BrainEngine, 'executeRaw'>, body: SegmentedBody, first: BodyRow): Promise<{ track: RegionTrack; at: LinePosition } | null> {
  if (body.rows.some(r => !r.citeMarked || r.cite === null)) return null;
  const [row] = await engine.executeRaw<{ track: unknown; at: string | null; timeline: string | null; fenced: boolean | null }>(
    `SELECT entry_state->'untrusted' AS track, entry_state->>'at' AS at, entry_state->'timeline'->>'entry' AS timeline,
            entry_state ? 'citeFence' AS fenced
     FROM page_body_manifest WHERE page_id=$1 AND occurrence_id=$2 AND staging_id IS NULL`, [body.pageId, first.occurrenceId]);
  if (!row || row.at === 'mid' || row.at === null || row.timeline !== 'none' || row.fenced !== false) return null;
  const track = toJson2(row.track);
  if (!track || typeof track !== 'object' || typeof (track as { walk?: unknown }).walk !== 'object') return null;
  return { track: track as RegionTrack, at: row.at === 'cr' ? 'cr' : 'lf' };
}

const toJson2 = (v: unknown) => typeof v === 'string' ? JSON.parse(v) as unknown : v;
