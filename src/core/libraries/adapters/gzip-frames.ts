/**
 * Pure RFC 1952 concatenated gzip-member / BGZF frame boundary scanner.
 *
 * Scans a Buffer containing one or more concatenated gzip members (including BGZF
 * blocks) and returns each member's exact compressed byte bounds [frameStart, frameEnd]
 * along with its decompressed Buffer, enforcing a hard decompression ratio cap
 * (default 100:1) to block gzip bombs before buffering.
 */
import { inflateRawSync } from 'node:zlib';

export interface GzipMemberFrame {
  frameIndex: number;
  frameStart: number;
  frameEnd: number; // inclusive
  decompressed: Buffer;
}

export interface GzipScanOptions {
  maxRatio?: number;
  maxTotalUncompressedBytes?: number;
}

const DEFAULT_MAX_RATIO = 100;
const DEFAULT_MAX_UNCOMPRESSED = 256 * 1024 * 1024;

export function isGzipBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 18 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08;
}

/**
 * Scan concatenated gzip members from `buf` using RFC 1952 header parsing +
 * `inflateRawSync(..., { info: true })` bytesWritten tracking so every member's
 * exact compressed byte range [frameStart, frameEnd] is known without guesswork.
 */
export function scanGzipMemberFrames(
  buf: Buffer,
  opts?: GzipScanOptions,
): GzipMemberFrame[] {
  const maxRatio = opts?.maxRatio ?? DEFAULT_MAX_RATIO;
  const maxTotal = opts?.maxTotalUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED;
  const frames: GzipMemberFrame[] = [];
  let offset = 0;
  let totalUncompressed = 0;
  let frameIndex = 0;

  while (offset < buf.byteLength) {
    if (offset + 18 > buf.byteLength || buf[offset] !== 0x1f || buf[offset + 1] !== 0x8b || buf[offset + 2] !== 0x08) {
      throw new Error(`Invalid gzip member header at byte offset ${offset}`);
    }
    const flg = buf[offset + 3]!;
    let pos = offset + 10;
    if ((flg & 0x04) !== 0) {
      if (pos + 2 > buf.byteLength) throw new Error(`Truncated gzip FEXTRA at offset ${offset}`);
      const xlen = buf.readUInt16LE(pos);
      pos += 2 + xlen;
    }
    if ((flg & 0x08) !== 0) {
      const zero = buf.indexOf(0, pos);
      if (zero === -1) throw new Error(`Unterminated gzip FNAME at offset ${offset}`);
      pos = zero + 1;
    }
    if ((flg & 0x10) !== 0) {
      const zero = buf.indexOf(0, pos);
      if (zero === -1) throw new Error(`Unterminated gzip FCOMMENT at offset ${offset}`);
      pos = zero + 1;
    }
    if ((flg & 0x02) !== 0) {
      pos += 2;
    }
    if (pos >= buf.byteLength) {
      throw new Error(`Truncated gzip header at offset ${offset}`);
    }

    const remainingTotal = Math.max(0, maxTotal - totalUncompressed);
    const maxByRatio = Math.max(4096, Math.ceil((buf.byteLength - offset) * maxRatio));
    const memberCap = Math.min(remainingTotal, maxByRatio);
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateRawSync(buf.subarray(pos), {
        info: true,
        maxOutputLength: Math.max(1, memberCap + 1),
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    } catch (err) {
      const code = (err as { code?: string })?.code ?? '';
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than|maxOutputLength/i.test(msg)) {
        if (remainingTotal < maxByRatio) {
          throw new Error(`Decompressed size exceeded cap (> ${maxTotal} bytes)`);
        }
        throw new Error(`Gzip decompression ratio exceeded safety limit (> ${maxRatio}:1; bounded cap ${memberCap} bytes)`);
      }
      throw err;
    }

    const compressedBodyLen = inflated.engine.bytesWritten;
    const memberEndExclusive = pos + compressedBodyLen + 8; // 4-byte CRC32 + 4-byte ISIZE
    if (memberEndExclusive > buf.byteLength) {
      throw new Error(`Truncated gzip trailer at member ${frameIndex}`);
    }
    const compressedMemberLen = memberEndExclusive - offset;
    const outBuf = inflated.buffer;
    totalUncompressed += outBuf.byteLength;
    if (totalUncompressed > maxTotal) {
      throw new Error(`Decompressed size exceeded cap (${totalUncompressed} > ${maxTotal})`);
    }
    // Enforce gzip-bomb ratio guard on meaningful payloads (>4 KiB uncompressed)
    if (outBuf.byteLength > 4096 && outBuf.byteLength / Math.max(1, compressedMemberLen) > maxRatio) {
      throw new Error(
        `Gzip decompression ratio exceeded safety limit (${(outBuf.byteLength / Math.max(1, compressedMemberLen)).toFixed(1)}:1 > ${maxRatio}:1)`,
      );
    }

    frames.push({
      frameIndex,
      frameStart: offset,
      frameEnd: memberEndExclusive - 1,
      decompressed: outBuf,
    });
    offset = memberEndExclusive;
    frameIndex++;
  }

  return frames;
}

/** Decompress the whole gzip members a citation spans: one, or more when a record crosses a member boundary. */
export function decompressGzipFrames(frameBytes: Buffer, opts?: GzipScanOptions): Buffer {
  return Buffer.concat(scanGzipMemberFrames(frameBytes, opts).map((f) => f.decompressed));
}

/** Decompress a single standalone RFC 1952 gzip member slice. */
export function decompressSingleGzipFrame(
  frameBytes: Buffer,
  opts?: GzipScanOptions,
): Buffer {
  const frames = scanGzipMemberFrames(frameBytes, opts);
  if (frames.length !== 1) {
    throw new Error(`Expected exactly 1 gzip member in frame slice, found ${frames.length}`);
  }
  return frames[0]!.decompressed;
}
