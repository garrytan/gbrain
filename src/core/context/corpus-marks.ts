/**
 * Which files beside a transcript gbrain wrote itself (#13401). A folder named in `dream.synthesize.session_corpus_dir`
 * holds the user's own files, and one of them can have the name of a mark, so a mark is replaced or removed only when it
 * holds what gbrain writes under that name. Engine-free: the session hooks load it.
 */
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import {
  CORPUS_FAILURE_SUFFIX, CORPUS_PROGRESS_LOCK_SUFFIX, CORPUS_PROGRESS_SUFFIX, HARVEST_RECEIPT_SUFFIX, SEAT_SIDECAR_SUFFIX,
  SESSION_SOURCE_LOCK_SUFFIX, SESSION_SOURCE_SUFFIX, SPEAKER_SIDECAR_SUFFIX,
} from './corpus-segments.ts';

type Mark = Record<string, unknown>;
const isText = (value: unknown): boolean => typeof value === 'string';
const isEmpty = (mark: Mark): boolean => Object.keys(mark).length === 0;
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
  [CORPUS_FAILURE_SUFFIX, versioned(mark => isText(mark.last_code))],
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

/** Copies `file` to `copy`; false when something has that name already. */
function copyToFreeName(file: string, copy: string): boolean {
  try { copyFileSync(file, copy, constants.COPYFILE_EXCL); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

/** Copies `file` to a free name beside it, unless a copy with exactly these bytes is there already. No file is overwritten. */
export function keepCopy(file: string, label: string): void {
  const bytes = readFileSync(file);
  const stem = `${file}.${label}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`;
  for (let n = 1; ; n++) {
    const copy = n > 1 ? `${stem}-${n}` : stem;
    if (copyToFreeName(file, copy)) return;
    if (lstatSync(copy).isFile() && readFileSync(copy).equals(bytes)) return; // a copy may have been edited or replaced since
  }
}
