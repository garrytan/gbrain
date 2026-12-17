import { chunkProjectedText } from './recursive.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { credentialSafeProjection } from '../credential-projection.ts';

export interface FallbackLineChunk {
  text: string;
  index: number;
  startLine: number;
  endLine: number;
}

function countLines(text: string): number {
  return text ? text.split('\n').length : 0;
}

/** 1-based line number for a 0-based UTF-8 byte offset, given sorted LF byte offsets. */
function lineAtByteOffset(newlines: readonly number[], byteOffset: number): number {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (newlines[mid]! < byteOffset) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

/**
 * Split fallback code text with the recursive text chunker and map each chunk's
 * tracked projected UTF-8 byte span to 1-based inclusive (startLine, endLine).
 */
export function chunkFallbackWithLines(
  source: string,
  opts: { chunkSize: number; chunkOverlap: number },
): FallbackLineChunk[] {
  if (!source || source.trim().length === 0) return [];
  const projected = credentialSafeProjection(sanitizeRemoteBody(source));
  const raw = chunkProjectedText(projected, {
    chunkSize: opts.chunkSize,
    chunkOverlap: opts.chunkOverlap,
    spans: true,
  });
  if (raw.length === 0) return [];

  const buf = Buffer.from(projected, 'utf8');
  const newlines: number[] = [];
  let pos = buf.indexOf(0x0a);
  while (pos !== -1) {
    newlines.push(pos);
    pos = buf.indexOf(0x0a, pos + 1);
  }

  return raw.map((chunk) => {
    const start = chunk.byte_start;
    const end = chunk.byte_end;
    if (start !== undefined && end !== undefined && start >= 0 && end > start && end <= buf.length) {
      return {
        text: chunk.text,
        index: chunk.index,
        startLine: lineAtByteOffset(newlines, start),
        endLine: lineAtByteOffset(newlines, end - 1),
      };
    }
    return {
      text: chunk.text,
      index: chunk.index,
      startLine: 1,
      endLine: countLines(chunk.text),
    };
  });
}
