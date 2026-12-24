/**
 * Reads of a transcript in pieces, and the file reads the library mark needs beyond a parser's own window: tool results
 * a harness moved to a side file, and the part of a large transcript a bounded read skips.
 */
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { LibraryMarkTracker } from '../core/libraries/session-mark.ts';

const SIDE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
/** Tool calls and "still running" notices are short; a longer line matters only when it names gbrain or a side file. */
const BULKY_LINE_BYTES = 64 * 1024;
/** A skipped range without any of these holds no library result and no call that leads to one. The names cover a gbrain server registered under another name. */
const RELEVANT = ['gbrain', 'cli.ts', 'saved to', 'written to', 'query"', 'search"', 'recall"', 'library_cite"'];

/**
 * The lines of `[from, to)`, or of the whole file: what reading that range as text and splitting it at `\n` gives. It
 * reads in pieces, so a file of any size takes no more memory than its longest line and what the caller keeps.
 */
export function* jsonlLines(path: string, from = 0, to = Infinity): Generator<string, void> {
  const fd = openSync(path, 'r');
  try {
    let buffer = Buffer.allocUnsafe(2 * CHUNK_BYTES);
    let held = 0; // bytes at the start of the buffer whose line has not ended yet
    for (let at = from; at < to;) {
      if (buffer.length - held < CHUNK_BYTES) {
        const larger = Buffer.allocUnsafe(2 * buffer.length);
        buffer.copy(larger, 0, 0, held);
        buffer = larger;
      }
      const n = readSync(fd, buffer, held, Math.min(CHUNK_BYTES, to - at), at);
      if (n === 0) break;
      at += n;
      const end = buffer.subarray(held, held + n).lastIndexOf(NEWLINE);
      if (end === -1) { held += n; continue; }
      yield* buffer.toString('utf8', 0, held + end).split('\n');
      buffer.copy(buffer, 0, held + end + 1, held + n);
      held = n - end - 1;
    }
    yield buffer.toString('utf8', 0, held);
  } finally {
    closeSync(fd);
  }
}

/** Where the last line that contains `word` and passes `accept` starts, or 0 when none does. Reads backwards from `size`, so what lies before it is not read. */
export function lastLineWith(path: string, size: number, word: string, accept: (line: string) => boolean): number {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES + word.length - 1);
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - CHUNK_BYTES);
      const read = chunk.subarray(0, readSync(fd, chunk, 0, Math.min(end + word.length - 1, size) - start, start)); // a word can lie across two pieces
      for (let at = read.lastIndexOf(word); at !== -1;) {
        const lineStart = lastNewline(fd, start + at) + 1;
        const newline = read.indexOf(NEWLINE, at);
        const [line] = jsonlLines(path, lineStart, newline === -1 ? size : start + newline);
        if (accept(line!)) return lineStart;
        end = lineStart; // each line is read once, however often it has the word
        at = end > start ? read.lastIndexOf(word, end - start - 1) : -1;
      }
      end = Math.min(end, start);
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}

/** Where the last newline before `before` is, or -1. */
function lastNewline(fd: number, before: number): number {
  const chunk = Buffer.allocUnsafe(BULKY_LINE_BYTES);
  for (let end = before; end > 0; end = Math.max(0, end - chunk.length)) {
    const start = Math.max(0, end - chunk.length);
    const at = chunk.subarray(0, readSync(fd, chunk, 0, end - start, start)).lastIndexOf(NEWLINE);
    if (at !== -1) return start + at;
  }
  return -1;
}

/** Reads a side file only inside the session's own folder (`<transcript without .jsonl>/`). */
export function sessionSideFileReader(transcriptPath: string): (path: string) => string | null {
  return (path) => readInside(join(dirname(transcriptPath), basename(transcriptPath, '.jsonl')), path);
}

/** Hermes keeps long results under its own home, next to `state.db`; older releases used the temp folder. */
export function hermesSavedOutputReader(storePath: string): (path: string) => string | null {
  const home = dirname(storePath);
  const roots: Record<string, string> = { spillover: join(home, 'cache', 'spillover'), pruned: join(home, 'cache', 'pruned'), 'hermes-results': join(tmpdir(), 'hermes-results') };
  return (path) => {
    const [, folder, name] = /(spillover|pruned|hermes-results)[/\\]([\w.-]+?\.(?:txt|json))\b/.exec(path) ?? [];
    return folder && name ? readInside(roots[folder]!, join(roots[folder]!, name)) : null;
  };
}

function readInside(folder: string, path: string): string | null {
  try {
    const root = realpathSync(folder);
    const real = realpathSync(path);
    if (!real.startsWith(root + sep)) return null;
    const st = statSync(real);
    return st.isFile() && st.size <= SIDE_FILE_MAX_BYTES ? readFileSync(real, 'utf8') : null;
  } catch { // silent-read-ok: the path came out of ordinary tool output, so it can be anything; null leaves the inline text to decide, and never costs the user the session
    return null;
  }
}

/** Shows the tracker every record that starts in `[from, to)`, including one the range's end cuts in two. */
export function observeSkippedRange(path: string, from: number, to: number, tracker: LibraryMarkTracker): void {
  if (to <= from || tracker.marked) return;
  const fd = openSync(path, 'r');
  try {
    if (!rangeMentions(fd, from, to, RELEVANT)) return;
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

function rangeMentions(fd: number, from: number, to: number, words: readonly string[]): boolean {
  const overlap = Math.max(...words.map((w) => w.length)) - 1;
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let at = from; at < to; at += CHUNK_BYTES - overlap) {
    const n = readSync(fd, chunk, 0, CHUNK_BYTES, at);
    if (n === 0) return false;
    if (words.some((w) => chunk.subarray(0, n).includes(w))) return true;
  }
  return false;
}

function observeLine(line: Buffer, tracker: LibraryMarkTracker): void {
  if (line.length > BULKY_LINE_BYTES && !RELEVANT.some((w) => line.includes(w))) return;
  let entry: unknown;
  try {
    entry = JSON.parse(line.toString('utf8'));
  } catch {
    return; // the first line of the range can start mid-record
  }
  tracker.observe(entry);
}
