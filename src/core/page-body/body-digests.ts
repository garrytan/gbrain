/**
 * Wave B: the drift check of a segmented page whose body is over the
 * single-string ceiling (page-prepare.ts `prepareFileTarget`) compares its
 * canonical file with the stored body by digest, never holding either body as
 * one string. The file side is the streamed importer's pass 1 (`BodyScanner`,
 * which splits the regions exactly as parseMarkdown does) over the file's
 * bytes, then each region's byte ranges through SHA-256; the stored side is
 * the trusted stored body (`readBodyRange`, what readPageSnapshot gives an
 * inline page after the withdrawal overlay), one segment at a time.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { ParseOpts } from '../markdown.ts';
import { BodyScanner, type BodyPiece, type BodyScan } from './body-scan.ts';
import { openSegmentedBody, readBodyRange, type BodyLedger } from './read-range.ts';
import { readGarbageCollector } from './segment-blocks.ts';
import { partialFenceRuns } from '../facts/withdrawal-overlay.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { FENCE_MAX_BYTES, SEGMENT_MAX_BYTES } from './limits.ts';
import type { BodyRegion } from './types.ts';

const FACTS_MARKER = Buffer.from('gbrain:facts:begin', 'utf8');
const REGIONS: readonly BodyRegion[] = ['truth', 'timeline'];

/**
 * @internal Work a digest comparison does, for the memory-bound tests: file bytes the scan and the region hashes read
 * (`fileBytes`), stored bytes hashed (`segmentBytes`), and the largest single piece handed to a scan or hash
 * (`largestPiece`, at most a segment), and the longest file text a withdrawal overlay holds at once (`largestHeld`, UTF-16
 * units: the text waiting for a fence block to close, or handed to the overlay). Counts, not time.
 */
export const bodyDigestWork = { fileBytes: 0, segmentBytes: 0, largestPiece: 0, largestHeld: 0 };

/** SHA-256 (hex) of each region's UTF-8 bytes. */
export type RegionDigests = Record<BodyRegion, string>;

/** The region digests of a file or a stored body; `flush` holds, for a region whose first line is indented, the digest without that indentation. */
export type BodyRegionDigests = RegionDigests & { flush?: Partial<RegionDigests> };

/** The SHA-256 of a file region, and of the region without its first line's indentation when it has any. */
export class RegionHash {
  private readonly exact = createHash('sha256');
  private flush: ReturnType<typeof createHash> | null = null;
  private started = false;

  update(bytes: Uint8Array): void {
    this.exact.update(bytes);
    let at = 0;
    if (!this.started) {
      while (at < bytes.length && (bytes[at] === 0x20 || bytes[at] === 0x09)) at++;
      if (at > 0) this.flush ??= createHash('sha256');
      this.started = at < bytes.length;
    }
    this.flush?.update(at ? bytes.subarray(at) : bytes);
  }

  digest(): { exact: string; flush: string | null } {
    return { exact: this.exact.digest('hex'), flush: this.flush?.digest('hex') ?? null };
  }
}

const setDigest = (digests: BodyRegionDigests, region: BodyRegion, hash: RegionHash): void => {
  const { exact, flush } = hash.digest();
  digests[region] = exact;
  if (flush !== null) (digests.flush ??= {})[region] = flush;
};

/** A file's digests as they compare with `stored`: a page stored before #11933 lost its first line's indentation, so the file still holds it (align-stored.ts `keepStoredFlushStart`, with its `either`). */
export function digestsAsStored(file: BodyRegionDigests, stored: BodyRegionDigests, either: boolean): RegionDigests {
  const flush = (digests: BodyRegionDigests, region: BodyRegion) => digests.flush?.[region] ?? digests[region];
  const as = (region: BodyRegion) => flush(file, region) === (either ? flush(stored, region) : stored[region]) ? stored[region] : file[region];
  return { truth: as('truth'), timeline: as('timeline') };
}

/** File bytes a digest reads views of: a Buffer, or a file read on demand (persistence/large-file.ts `FileBytes`). */
export type ByteSource = Pick<Uint8Array, 'length' | 'subarray'>;

/** A reading of file bytes: `prefix` (inferred frontmatter, empty when none), then the bytes from `skip` on (past a BOM). */
export interface FileReading { prefix: Uint8Array; skip: number }

export type FileDigests =
  | { kind: 'ok'; parsed: BodyScan['parsed']; digests: BodyRegionDigests; factsFence: boolean; regions: Record<BodyRegion, readonly BodyPiece[]> }
  | { kind: 'unreadable'; reason: 'invalid_utf8' | 'frontmatter_head_unbounded' };

function count(piece: Uint8Array, field: 'fileBytes' | 'segmentBytes'): Uint8Array {
  bodyDigestWork[field] += piece.length;
  if (piece.length > bodyDigestWork.largestPiece) bodyDigestWork.largestPiece = piece.length;
  return piece;
}

/** Bytes `[start, end)` of the virtual stream, as views (no copies). */
function* virtualSlice(bytes: ByteSource, reading: FileReading, start: number, end: number): Iterable<Uint8Array> {
  const { prefix, skip } = reading;
  if (start < prefix.length) yield prefix.subarray(start, Math.min(end, prefix.length));
  for (let at = Math.max(start, prefix.length); at < end; at += SEGMENT_MAX_BYTES) {
    yield bytes.subarray(skip + at - prefix.length, skip + Math.min(end, at + SEGMENT_MAX_BYTES) - prefix.length);
  }
}

/** The scan of one reading of the file and the digest of each region; `factsFence` when a region holds a facts fence marker. */
export function fileBodyDigests(bytes: ByteSource, reading: FileReading, filePath: string, opts: ParseOpts): FileDigests {
  const scanner = new BodyScanner(filePath, opts);
  for (const piece of virtualSlice(bytes, reading, 0, reading.prefix.length + bytes.length - reading.skip)) scanner.push(count(piece, 'fileBytes'));
  const scan = scanner.finish();
  if (scan.kind !== 'ok') return { kind: 'unreadable', reason: scan.kind };
  let factsFence = false;
  const digests = {} as BodyRegionDigests;
  for (const region of REGIONS) {
    const hash = new RegionHash();
    let tail = Buffer.alloc(0);
    for (const piece of scan[region]) {
      const parts = 'text' in piece ? [Buffer.from(piece.text, 'utf8')] : virtualSlice(bytes, reading, piece.start, piece.end);
      for (const part of parts) {
        hash.update(count(part, 'fileBytes'));
        const view = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
        const seam = Buffer.concat([tail, view.subarray(0, FACTS_MARKER.length - 1)]);
        if (view.includes(FACTS_MARKER) || seam.includes(FACTS_MARKER)) factsFence = true;
        tail = Buffer.concat([tail, view.subarray(Math.max(0, view.length - FACTS_MARKER.length + 1))]).subarray(-(FACTS_MARKER.length - 1));
      }
    }
    setDigest(digests, region, hash);
  }
  return { kind: 'ok', parsed: scan.parsed, digests, factsFence,
    regions: { truth: scan.truth, timeline: scan.timeline } };
}

/** The digest of each file region as written, one segment at a time; `between` runs after each piece (an effect's claim renewal). */
export async function rawFileBodyDigests(bytes: ByteSource, reading: FileReading, regions: Record<BodyRegion, readonly BodyPiece[]>,
  between?: () => Promise<void>): Promise<BodyRegionDigests> {
  const digests = {} as BodyRegionDigests;
  for (const region of REGIONS) {
    const hash = new RegionHash();
    for (const piece of regions[region]) {
      for (const part of 'text' in piece ? [Buffer.from(piece.text, 'utf8')] : virtualSlice(bytes, reading, piece.start, piece.end)) {
        hash.update(count(part, 'fileBytes'));
        await between?.();
      }
    }
    setDigest(digests, region, hash);
  }
  return digests;
}

/** A fence opener keeps at most this much of its line before it (UTF-16 units): the stored side overlays a segment, so it sees at most that much. */
const OPENER_CONTEXT = SEGMENT_MAX_BYTES;
const MARKER_KEEP = Math.max(FACTS_FENCE_BEGIN.length, FACTS_FENCE_END.length) - 1;
/** Bytes a read inside an open fence block may pass FENCE_MAX_BYTES by: a UTF-8 sequence the decoder holds back (3) and the byte that proves the block longer. */
export const FENCE_READ_LOOKAHEAD = 4;

/**
 * The digest of each file region after `overlay` (the withdrawal overlay of one complete text, overlayCanonicalBodies),
 * applied as the stored side applies it: each chunk handed to it ends outside every facts fence block (partialFenceRuns)
 * and before any marker the next bytes could complete, so a block is always overlaid whole. The text held is the open
 * block, with at most OPENER_CONTEXT of the line before its opener, or that much of the current line when no block is
 * open, plus the piece just read: never a whole long line. A block longer than FENCE_MAX_BYTES, counted from its begin
 * marker, calls `refuse` with its length so far before anything more is held or overlaid; inside an open block no read
 * passes the bound by more than FENCE_READ_LOOKAHEAD bytes. `between` runs after each
 * piece (an effect's claim renewal).
 */
export async function overlaidFileBodyDigests(bytes: ByteSource, reading: FileReading, regions: Record<BodyRegion, readonly BodyPiece[]>,
  overlay: (text: string) => Promise<string>, refuse: (bytes: number) => Error, between?: () => Promise<void>): Promise<BodyRegionDigests> {
  const digests = {} as BodyRegionDigests;
  for (const region of REGIONS) {
    const hash = new RegionHash();
    const update = (text: string) => {
      const buffer = Buffer.from(text, 'utf8');
      for (let at = 0; at < buffer.length; at += SEGMENT_MAX_BYTES) hash.update(count(buffer.subarray(at, at + SEGMENT_MAX_BYTES), 'fileBytes'));
    };
    const emit = async (text: string) => {
      if (text.length > bodyDigestWork.largestHeld) bodyDigestWork.largestHeld = text.length;
      update(text.includes('gbrain:facts:begin') ? await overlay(text) : text);
    };
    const decoder = new TextDecoder('utf-8');
    let pending = '';
    // The start of the line holding `at`, at most OPENER_CONTEXT before it, never inside a block that ends before `at`.
    const keepFrom = (at: number) => {
      const lastEnd = pending.lastIndexOf(FACTS_FENCE_END, at - FACTS_FENCE_END.length);
      return Math.max(pending.lastIndexOf('\n', at - 1) + 1, at - OPENER_CONTEXT, lastEnd === -1 ? 0 : lastEnd + FACTS_FENCE_END.length);
    };
    // Bytes of the open fence block held so far (0 when none is open): the next read stops where the block would pass FENCE_MAX_BYTES.
    let openBytes = 0;
    const drain = async (final: boolean) => {
      const { tail } = partialFenceRuns(pending, false);
      openBytes = tail < pending.length ? Buffer.byteLength(pending.slice(tail), 'utf8') : 0;
      if (openBytes > FENCE_MAX_BYTES) throw refuse(openBytes);
      const lastEnd = pending.lastIndexOf(FACTS_FENCE_END);
      const closedAt = Math.max(0, pending.length - MARKER_KEEP, lastEnd === -1 ? 0 : lastEnd + FACTS_FENCE_END.length);
      const cut = final ? pending.length : keepFrom(tail < pending.length ? tail : closedAt);
      if (cut > 0) await emit(pending.slice(0, cut));
      pending = pending.slice(cut);
    };
    const take = async (part: Uint8Array) => {
      pending += decoder.decode(count(part, 'fileBytes'), { stream: true });
      if (pending.length > bodyDigestWork.largestHeld) bodyDigestWork.largestHeld = pending.length;
      await drain(false);
      await between?.();
    };
    for (const piece of regions[region]) {
      if ('text' in piece) { await take(Buffer.from(piece.text, 'utf8')); continue; }
      // Each read is a segment at most, and within an open block at most what is left of FENCE_MAX_BYTES plus
      // FENCE_READ_LOOKAHEAD: enough to see its end marker at the bound, or to prove the block longer.
      for (let at = piece.start; at < piece.end;) {
        const size = Math.min(SEGMENT_MAX_BYTES, piece.end - at, openBytes ? FENCE_MAX_BYTES - openBytes + FENCE_READ_LOOKAHEAD : Infinity);
        for (const part of virtualSlice(bytes, reading, at, at + size)) await take(part);
        at += size;
      }
    }
    pending += decoder.decode();
    await drain(true);
    setDigest(digests, region, hash);
  }
  return digests;
}

/**
 * The digest of each region of a segmented page's trusted stored body under `ledger` (the snapshot's withdrawals), one
 * segment (or one joined fence) at a time; `between` runs after each piece (an effect's claim renewal).
 */
export async function storedBodyDigests(engine: BrainEngine, pageId: number, ledger: BodyLedger, between?: () => Promise<void>): Promise<BodyRegionDigests> {
  const body = await openSegmentedBody(engine, { pageId, ledger });
  const collect = readGarbageCollector();
  const digests = {} as BodyRegionDigests;
  for (const region of REGIONS) {
    const hash = new RegionHash();
    for await (const piece of readBodyRange(engine, { pageId, space: 'stored', start: 0, end: Infinity, audience: 'trusted', region, body })) {
      hash.update(count(piece.bytes, 'segmentBytes'));
      collect(piece.bytes.length);
      await between?.();
    }
    setDigest(digests, region, hash);
  }
  return digests;
}
