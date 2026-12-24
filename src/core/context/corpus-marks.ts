/**
 * Which files beside a transcript gbrain wrote itself (#13401). A folder named in `dream.synthesize.session_corpus_dir`
 * holds the user's own files, and one of them can have the name of a mark, so a mark is replaced or removed only when it
 * holds what gbrain writes under that name. Engine-free: the session hooks load it.
 */
import { createHash, randomInt } from 'node:crypto';
import { closeSync, existsSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  CORPUS_FAILURE_SUFFIX, CORPUS_PROGRESS_LOCK_SUFFIX, CORPUS_PROGRESS_SUFFIX, HARVEST_RECEIPT_SUFFIX, SEAT_SIDECAR_SUFFIX,
  SESSION_SOURCE_LOCK_SUFFIX, SESSION_SOURCE_SUFFIX, SPEAKER_SIDECAR_SUFFIX, parseCorpusFailure,
} from './corpus-segments.ts';

type Mark = Record<string, unknown>;
const isText = (value: unknown): boolean => typeof value === 'string';
const isEmpty = (mark: Mark): boolean => JSON.stringify(mark) === '{}';
const isLock = (text: string): boolean => /^(?:gbrain )?\d+$/.test(text);
const json = (own: (mark: Mark) => boolean) => (text: string): boolean => {
  const mark = JSON.parse(text) as Mark | null;
  return mark !== null && typeof mark === 'object' && own(mark);
};
const versioned = (own: (mark: Mark) => boolean) => json(mark => mark.version === 1 && own(mark));

/** What gbrain writes under each name. A number is a lock's old text, and the user's own anywhere else. */
const marks = (): ReadonlyArray<readonly [suffix: string, isOwn: (text: string) => boolean]> => [
  [CORPUS_PROGRESS_LOCK_SUFFIX, isLock],
  [SESSION_SOURCE_LOCK_SUFFIX, isLock],
  ['.ingested', json(mark => isText(mark.ingested_at) || isEmpty(mark))],
  ['.in-progress', json(mark => isText(mark.claimed_at) || isEmpty(mark))],
  [CORPUS_PROGRESS_SUFFIX, versioned(mark => Array.isArray(mark.turns))],
  [CORPUS_FAILURE_SUFFIX, text => parseCorpusFailure(text) !== null],
  [HARVEST_RECEIPT_SUFFIX, json(mark => isText(mark.session_id) && Array.isArray(mark.links))],
  [SESSION_SOURCE_SUFFIX, versioned(mark => isText(mark.session_id))],
  [SEAT_SIDECAR_SUFFIX, versioned(mark => isText(mark.seat))],
  [SPEAKER_SIDECAR_SUFFIX, versioned(mark => isText(mark.principal))],
  ['.ledger.json', json(mark => Array.isArray(mark) && mark.every((entry: Mark | null) => isText(entry?.hash) && isText(entry?.ts)))],
];

/** Whether nothing is at `path`, or only an empty file or what gbrain writes under that name. */
export function isOwnMark(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) return false;
    const text = readFileSync(path, 'utf8').trim();
    return !text || marks().find(([suffix]) => path.endsWith(suffix))?.[1](text) === true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Whether every mark a sweep or a harvest would replace beside the corpus file `full` is gbrain's own. */
export function corpusMarksAreOwn(full: string): boolean {
  return ['.ingested', '.in-progress', CORPUS_PROGRESS_SUFFIX, CORPUS_PROGRESS_LOCK_SUFFIX, CORPUS_FAILURE_SUFFIX, HARVEST_RECEIPT_SUFFIX]
    .every(suffix => isOwnMark(full + suffix));
}

/** Replaces `path` in one step. The new text goes into a file of its own first: a name that is taken may be the user's, or a link to a file of theirs. `lastLook` runs when only the rename is left, with the new text's own file. */
export function replaceFile(path: string, text: string, lastLook?: (staged: string) => void): void {
  const staged = `${path}.tmp-${process.pid}${randomInt(1e9, 1e10)}`;
  writeFileSync(staged, text, { mode: 0o600, flag: 'wx' });
  try {
    lastLook?.(staged);
    renameSync(staged, path);
  } catch (e) {
    rmSync(staged, { force: true });
    throw e;
  }
}

/** What a lock holds; older versions wrote only the process id. */
export const corpusLockText = () => `gbrain ${process.pid}\n`;

/** Clears the stale lock at `path`; false when it isn't gbrain's. A bare number may be the user's own text, so that file is set aside. */
export function breakStaleLock(path: string): boolean {
  if (!isOwnMark(path)) return false;
  if (!readFileSync(path, 'utf8').startsWith('gbrain ')) keepCopy(path, 'stale');
  rmSync(path, { force: true });
  return true;
}

/**
 * #13401: a resumed session replaces its own transcript. In a folder the user chose they may have edited it, so text the
 * new version doesn't start with stays beside it under a name no sweep reads.
 */
export function keepReplacedText(file: string, next: string): void {
  let current: Buffer;
  try { current = readFileSync(file); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (!Buffer.from(next).subarray(0, current.length).equals(current)) keepCopy(file, 'replaced');
}

/**
 * #13259: for a read of the transcript `file`: what to call when it leaves a purged claim out, before its batch is stored.
 * The part then counts as read. Whether the read found every fact an earlier one failed to save cannot be known, so the
 * text stays beside it under a name no sweep and no version's retention touches. A transcript with such a copy may have
 * grown since, so it is copied again before the read, and when a resumed session rewrites it (replaceTranscript).
 */
export function corpusTextKeeper(file: string): () => void {
  const keep = () => { if (existsSync(file)) keepCopy(file, 'kept', lstatSync(file).isFile()); };
  if (hasKeptText(file)) keep();
  return keep;
}

/**
 * #13259: replaces the transcript `file`. Once it has a copy, the new text gets one before any version can read the
 * transcript and delete it. Where no copy can be made, the new text stays under a copy's name alone, and the old transcript stays as it is.
 */
export function replaceTranscript(file: string, text: string, lastLook: () => void): void {
  replaceFile(file, text, staged => {
    lastLook();
    if (hasKeptText(file)) keepCopy(file, 'kept', true, { path: staged, text });
  });
}

/** #13259: whether a read left a purged claim out of the transcript `file` before (corpusTextKeeper). Retention then keeps the transcript itself too: a later part may not be copied yet. True where the folder can't be listed. `names`: what it holds. */
export function hasKeptText(file: string, names?: readonly string[]): boolean {
  try { names ??= readdirSync(dirname(file)); } catch { return true; } // silent-read-ok: one more copy loses nothing
  return names.some(name => name.startsWith(`${basename(file)}.kept-`));
}

/** Gives `from` the second name `copy`, which works on a full disk too; false when something has that name already, null where there are no such links. */
function linkToFreeName(from: string, copy: string): boolean | null {
  try { linkSync(from, copy); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EEXIST' ? false : null; }
}

/** Writes `bytes` to `copy` for its owner alone; false when something has that name already. A copy that fails halfway is removed. */
function writeToFreeName(bytes: Buffer, copy: string): boolean {
  let fd: number;
  try { fd = openSync(copy, 'wx', 0o600); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try { writeFileSync(fd, bytes); } catch (e) {
    rmSync(copy, { force: true });
    throw e;
  } finally { closeSync(fd); }
  return true;
}

/** Whether `file` can be read and is exactly `bytes`. */
function holds(file: string, bytes: Buffer): boolean {
  try { return lstatSync(file).isFile() && readFileSync(file).equals(bytes); } catch { return false; } // silent-read-ok: the caller takes the next free name
}

/**
 * Copies `file` to a free name beside it, unless a copy with exactly these bytes is there already. No file is overwritten.
 * `next`: copies the text that is about to replace `file` instead, without reading it back: a folder may refuse that. Where the copy fails, the file it waits in takes the name.
 * `link`: a second name for the same file will do, because gbrain only ever replaces `file` (replaceFile), never writes into it.
 */
export function keepCopy(file: string, label: string, link = false, next?: { path: string; text: string }): void {
  const bytes = next ? Buffer.from(next.text) : readFileSync(file);
  const stem = `${file}.${label}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`;
  for (let n = 1; ; n++) {
    const copy = n > 1 ? `${stem}-${n}` : stem;
    try {
      if ((link ? linkToFreeName(next?.path ?? file, copy) : null) ?? writeToFreeName(bytes, copy)) return;
    } catch (e) {
      if (next) renameSync(next.path, copy);
      throw e;
    }
    if (holds(copy, bytes)) return; // a copy may have been edited or replaced since
  }
}
