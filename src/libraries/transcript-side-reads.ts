/**
 * File reads the library mark needs beyond a parser's own window: tool results a
 * harness moved to a side file, and the part of a large transcript a bounded read skips.
 */
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { LibraryMarkTracker } from '../core/libraries/session-mark.ts';

const SIDE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
/** A skipped line without any of these can't be, or lead to, a library result. */
const RELEVANT = ['gbrain', 'saved to', 'query"', 'search"', 'recall"', 'library_cite"'];

/** Reads a side file only inside the session's own folder (`<transcript without .jsonl>/`). */
export function sessionSideFileReader(transcriptPath: string): (path: string) => string | null {
  return (path) => {
    try {
      const root = realpathSync(join(dirname(transcriptPath), basename(transcriptPath, '.jsonl')));
      const real = realpathSync(path);
      if (!real.startsWith(root + sep)) return null;
      const st = statSync(real);
      return st.isFile() && st.size <= SIDE_FILE_MAX_BYTES ? readFileSync(real, 'utf8') : null;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null; // the harness removed it: the inline text is the only signal left
      throw err;
    }
  };
}

/** Shows the tracker every relevant record that starts in `[from, to)`, including one the range's end cuts in two. */
export function observeSkippedRange(path: string, from: number, to: number, tracker: LibraryMarkTracker): void {
  if (to <= from || tracker.marked) return;
  const fd = openSync(path, 'r');
  try {
    let offset = from;
    let lineStart = from;
    let pending: Buffer[] = [];
    while (lineStart < to && !tracker.marked) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      const n = readSync(fd, chunk, 0, CHUNK_BYTES, offset);
      let cursor = 0;
      while (lineStart < to && !tracker.marked) {
        const nl = n > 0 ? chunk.subarray(0, n).indexOf(NEWLINE, cursor) : -1;
        if (nl === -1) break;
        observeLine(Buffer.concat([...pending, chunk.subarray(cursor, nl)]), tracker);
        pending = [];
        cursor = nl + 1;
        lineStart = offset + cursor;
      }
      if (n === 0) {
        if (pending.length > 0) observeLine(Buffer.concat(pending), tracker);
        return;
      }
      pending.push(chunk.subarray(cursor, n));
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
}

function observeLine(line: Buffer, tracker: LibraryMarkTracker): void {
  if (!RELEVANT.some((s) => line.includes(s))) return;
  let entry: unknown;
  try {
    entry = JSON.parse(line.toString('utf8'));
  } catch {
    return; // the first line of the range can start mid-record
  }
  tracker.observe(entry);
}
