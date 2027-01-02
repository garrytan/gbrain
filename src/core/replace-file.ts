/**
 * Replaces or removes a page's file without losing what somebody writes into it at that moment.
 *
 * A program that opened the file before the replacement keeps its handle: what it writes afterwards goes into the old
 * file, which has no name any more. An editor can also save between gbrain's last look and the replacement. So the old
 * file itself (not a copy) changes places with the new one and is held in a private folder until nobody can write into it.
 * What came into it late lands as if it had been written a moment after the save (`sweepReplacedFiles`):
 *
 * - it holds what gbrain expected: it is deleted. On Linux that is at once, as the kernel says whether a writer has it open.
 *   On macOS that answer takes a while, so there the next sweep asks once for all held files;
 * - text was added at its end: the same text is added to the page's file;
 * - it was rewritten, and the page's file is still the one gbrain wrote: the two change places again. The page's file is
 *   then the person's own edit, and what gbrain wrote is in the page's history;
 * - anything else (the page's file was changed since, or deleted, or gbrain was stopped while it added text): it stays held and is told once, with its place.
 *
 * Each held file has a note, and only that note decides. gbrain never reads a held file as a page: it lies in gbrain's own
 * home, or where that is on another disk in the checkout's Git directory or a hidden folder that Git and sync skip.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, mkdirPrivate, type AtomicWriteOpts } from './atomic-write.ts';
import { gbrainPath } from './config.ts';
import { filesOpenToWrite, isOpenElsewhere } from './custody/alone.ts';
import { exchange, lockFile, moveToFree } from './custody/libc.ts';
import { onNetworkDisk } from './custody/owner-only.ts';
import { rememberWritten } from './git/written-since-stop.ts';
import { publishFiles, withFilesystemPublication } from './persistence/filesystem-guard.ts';
import { hashDescriptor, hashFile } from './persistence/large-file.ts';

/** Why a held file could not go back by itself. */
export type KeptWhy = 'page_changed' | 'maybe_added' | 'page_deleted' | 'disk_refused';
interface Note {
  path: string;
  /** Where the replaced file is held. */
  file: string;
  /** Since when it is held. */
  at: number;
  /** What the replaced file held when gbrain looked last (null: gbrain saw no file), and how long it was. Anything else in it came later. */
  before: string | null;
  size: number;
  /** What gbrain put in its place; null for a delete, missing while Git replaces the file and once a person's text is there. */
  wrote?: string | null;
  /** The replacement is over. Without it a young note may belong to one that is still going on. */
  placed?: true;
  /** Set before added text goes to the page's file and taken away afterwards. Found by a later look, it means that nobody knows whether the text got there. */
  adding?: true;
  kept?: KeptWhy;
}
export interface KeptFile { id: string; path: string; file: string; at: string; why: KeptWhy }

/** Without an answer whether a program still has the file open, how long it is held. */
const UNKNOWN_HOLD_MS = 24 * 3_600_000;
const GOING_ON_MS = 60_000;
/** Text that a program is still writing is taken only after a pause. */
const PAUSE_MS = 2_000;
const MAX_ADDED_BYTES = 64 * 1024 * 1024;
const LAST_PART_BYTES = 64 * 1024;
const sha256 = (...parts: Buffer[]): string => { const hash = createHash('sha256'); for (const part of parts) hash.update(part); return hash.digest('hex'); };
const NOTHING = sha256();
const LIST = '.list';
const BESIDE = '.gbrain-replaced';
const notesDirectory = () => gbrainPath('replaced');
const noteFile = (id: string) => join(notesDirectory(), `${id}.json`);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** A page file's one name, whatever links lead to its folder: recovery records use the real one, a source's setting may not. */
export function placeOf(path: string): string {
  try { return join(realpathSync(dirname(path)), basename(path)); } catch { return resolve(path); } // silent-read-ok: a folder that is gone has no other name
}
/** The checkout a path is in: its top folder and its Git directory. */
export function checkoutOf(path: string): { top: string; git: string } | null {
  for (let folder = dirname(resolve(path)); ; folder = dirname(folder)) {
    const git = join(folder, '.git'), stat = lstatSync(git, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return { top: folder, git };
    const linked = stat?.isFile() ? /^gitdir: (.+)$/m.exec(readFileSync(git, 'utf8')) : null;
    if (linked) return { top: folder, git: resolve(folder, linked[1]!.trim()) };
    if (dirname(folder) === folder) return null;
  }
}
/**
 * Whether a file can be moved between two folders. The same disk is not enough: it can be there twice, as with two volumes of a
 * container, and then the system refuses. It says so before it looks for the file, so the question is about one that is not there.
 */
function isWithinReach(folder: string, from: string): boolean {
  if (statSync(folder).dev !== statSync(from).dev) return false;
  const none = `.gbrain-${randomUUID()}`;
  try { renameSync(join(from, none), join(folder, none)); } catch (error) { return codeOf(error) !== 'EXDEV'; }
  return true;
}
/** The first private folder that the file itself can be moved to. */
function holdingFolder(path: string): string {
  const notes = notesDirectory();
  mkdirPrivate(notes);
  if (isWithinReach(notes, dirname(path))) return notes;
  const git = checkoutOf(path)?.git;
  if (git && isWithinReach(git, dirname(path))) {
    const folder = join(git, 'gbrain', 'replaced');
    mkdirPrivate(folder, join(git, 'gbrain'));
    return folder;
  }
  const beside = join(dirname(path), BESIDE);
  againWhenGone(path, () => { mkdirPrivate(beside); writeFileSync(join(beside, '.gitignore'), '*\n'); });
  return beside;
}
/** Another process that is through with the folder beside a page takes it away, maybe just now. So a step that found it gone runs again, with the folder made `anew`. */
function againWhenGone<T>(path: string, step: () => T, anew: () => void = () => {}): T {
  for (let n = 0; ; n++) {
    try { return step(); } catch (error) { if (n === 20 || codeOf(error) !== 'ENOENT' || !lstatSync(path, { throwIfNoEntry: false })) throw error; }
    anew();
  }
}
const intoHolding = (path: string, step: () => void): void => againWhenGone(path, step, () => { holdingFolder(path); });

function saveNote(id: string, note: Note): void {
  const next = `${noteFile(id)}.next`;
  writeFileSync(next, JSON.stringify(note), { mode: 0o600 });
  renameSync(next, noteFile(id));
}
function readNote(id: string): Note | null {
  try { return JSON.parse(readFileSync(noteFile(id), 'utf8')) as Note; } catch (error) { if (codeOf(error) === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}
function remove(path: string): void {
  try { unlinkSync(path); } catch (error) { if (codeOf(error) !== 'ENOENT') throw error; }
}
/** The held file and its note go, the file first. */
function finish(id: string, note: Note): void {
  remove(note.file);
  remove(noteFile(id));
  const folder = dirname(note.file);
  if (basename(folder) !== BESIDE) return;
  try {
    if (!readdirSync(folder).every(name => name === '.gitignore')) return;
    remove(join(folder, '.gitignore'));
    try { rmdirSync(folder); } catch { writeFileSync(join(folder, '.gitignore'), '*\n'); }
  } catch (error) { if (codeOf(error) !== 'ENOENT') throw error; }
}

/**
 * Puts `staged` at `path`, or removes the file at `path` when `staged` is null. `expected` is the hash of what the caller
 * read there (null: no file), and `wrote` the staged file's where it is known. Anything else that turns up at `path` counts as
 * written by somebody at the last moment. Like a plain rename or delete it asks nobody: whether gbrain may write into this
 * folder is the caller's to know.
 */
export function replaceFile(path: string, staged: string | null, expected: string | null, wrote?: string | null): void {
  const hash = staged !== null && wrote ? wrote : null;
  swapFile(path, staged, expected, wrote);
  try {
    const place = placeOf(path), at = checkoutOf(place);
    if (at) rememberWritten(at.git, relative(at.top, place).split(sep).join('/'), () => staged === null ? null : hash ?? hashFile(place), expected);
  } catch { /* silent-read-ok: the file is in place; without the line the next update may take it for one that an earlier one left */ }
}
/** The same for what isn't gbrain's own text: it puts a file back as Git has it. */
export function swapFile(path: string, staged: string | null, expected: string | null, wrote?: string | null): void {
  const plain = () => { if (staged === null) remove(path); else renameSync(staged, path); };
  if (process.platform === 'win32') return plain();
  for (;;) {
    const there = lstatSync(path, { throwIfNoEntry: false });
    if (!there) {
      if (staged === null) return;
      const moved = moveToFree(staged, path);
      if (moved === 'exists') continue;
      return moved === 'moved' ? undefined : renameSync(staged, path);
    }
    if (!there.isFile()) return plain();
    const id = randomUUID();
    let note: Note;
    try {
      note = { path: placeOf(path), file: join(holdingFolder(path), id), at: Date.now(), before: expected, size: there.size, wrote: staged === null ? null : wrote ?? hashFile(staged) };
      writeFileSync(noteFile(id), JSON.stringify(note), { mode: 0o600, flag: 'wx' });
    } catch { return plain(); }
    const step = placeFile(path, staged, note.file, () => remove(noteFile(id)));
    if (step === 'gone') continue;
    if (step === 'refused') return plain();
    try { if ((staged === null || process.platform !== 'darwin') && isUntouched(note, { at: Infinity, files: filesOpenToWrite() })) finish(id, note); else { saveNote(id, { ...note, at: Date.now(), placed: true }); sweepSoon(id); } } catch { /* silent-read-ok: the page's file is in place; the sweep settles what is held */ }
    return;
  }
}

/** The step. `gone`: there was no file any more. `refused`: this disk can't hold the file. Then everything is as it was. */
function placeFile(path: string, staged: string | null, held: string, dropNote: () => void): 'held' | 'gone' | 'refused' {
  let stagedIsHeld = false;
  try {
    if (staged === null) { intoHolding(path, () => renameSync(path, held)); return 'held'; }
    intoHolding(path, () => renameSync(staged, held));
    stagedIsHeld = true;
    if (exchange(held, path)) return 'held';
    renameSync(held, staged);
    stagedIsHeld = false;
    intoHolding(path, () => linkSync(path, held));
    try { renameSync(staged, path); } catch (error) { remove(held); throw error; }
    return 'held';
  } catch (error) {
    if (stagedIsHeld) renameSync(held, staged!);
    dropNote();
    if (codeOf(error) === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) return 'gone';
    if (['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS'].includes(codeOf(error) ?? '')) return 'refused';
    throw error;
  }
}

/** Writes a page's file as `atomicWriteFileSync` does, keeping what somebody writes into the old one meanwhile. `expected` is the hash of what the caller read there. */
export function writePageFile(path: string, content: string | Uint8Array, expected: string | null, opts: Omit<AtomicWriteOpts, 'publish'> = {}): void {
  atomicWriteFileSync(path, content, { ...opts, publish: (staged, target) => replaceFile(target, staged, expected) });
}
/** The same for a caller that holds the folder's lock or has decided itself that it may write there: a managed folder doesn't refuse it. */
export function writePageFileDirect(...args: Parameters<typeof writePageFile>): void {
  publishFiles(dirname(args[0]), () => writePageFile(...args));
}

/**
 * For files that Git is about to replace or remove itself: each gets a second name in the private folder, all listed in one
 * file for the case that this process dies. Call what comes back when Git is done, with a way to tell what Git wrote at a
 * path (null: it removed the file). Both give way after each file: run them with `atOnce` or `inTurns`. `expected` is the hash
 * of what the caller knows to be there, where Git doesn't check for a change itself.
 */
export function* holdFiles(paths: string[], expected: (path: string) => string | null = hashFile): Generator<void, (wroteAt: (path: string) => string | null) => Generator<void, void>> {
  if (process.platform === 'win32' || !paths.length) return function* () {};
  const list = `${noteFile(randomUUID())}${LIST}`, notes: [string, Note][] = [];
  for (const path of paths) {
    try {
      const there = lstatSync(path, { throwIfNoEntry: false });
      if (there?.isFile()) { const id = randomUUID(); notes.push([id, { path: placeOf(path), file: join(holdingFolder(path), id), at: Date.now(), before: expected(path), size: there.size }]); }
    } catch { /* silent-read-ok: this disk can't hold the file, so Git replaces it as it always did */ }
    yield;
  }
  try { writeFileSync(list, JSON.stringify(notes), { mode: 0o600, flag: 'wx' }); } catch { return function* () {}; }
  for (const [, note] of notes) { try { intoHolding(note.path, () => linkSync(note.path, note.file)); } catch { /* silent-read-ok: as above */ } yield; }
  return function* (wroteAt) {
    const writers = { at: Infinity, files: filesOpenToWrite() };
    for (const [id, note] of notes) {
      try {
        if (isPagesOwn(note) || isUntouched(note, writers)) finish(id, note);
        else { saveNote(id, { ...note, at: Date.now(), wrote: wroteAt(note.path), placed: true }); sweepSoon(id); }
      } catch (error) { if (codeOf(error) !== 'ENOENT' || !isGone(note)) saveNote(id, note); }
      yield;
    }
    remove(list);
  };
}
export function atOnce<T>(steps: Generator<void, T>): T { for (;;) { const { done, value } = steps.next(); if (done) return value as T; } }
export async function inTurns<T>(steps: Generator<void, T>): Promise<T> {
  for (let n = 1; ; n++) { const { done, value } = steps.next(); if (done) return value as T; if (n % 16 === 0) await new Promise(next => setImmediate(next)); }
}
/** Whether what is held is only a second name of the file that is still the page's: Git did not replace it. */
const isPagesOwn = (note: Note): boolean => { const file = lstatSync(note.file, { throwIfNoEntry: false }); return !!file && lstatSync(note.path, { throwIfNoEntry: false })?.ino === file.ino; };
/** Whether a held file is really deleted. With its disk away, as when a drive is unplugged, its folder and the page are missing too, and its note must stay. The file is asked last, as the drive can come back meanwhile. */
const isGone = (note: Note): boolean => [dirname(note.file), note.path].some(path => lstatSync(path, { throwIfNoEntry: false })) && !lstatSync(note.file, { throwIfNoEntry: false });
/** The list of a process that died during a move: each file still held gets its own note. It stays as long as one of them is out of reach. */
function takeOver(list: string): void {
  if (Date.now() - statSync(list).mtimeMs < 10 * GOING_ON_MS) return;
  let notes: [string, Note][] = [];
  try { notes = JSON.parse(readFileSync(list, 'utf8')); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  for (const [id, note] of notes) {
    if (isPagesOwn(note)) finish(id, note);
    else if (lstatSync(note.file, { throwIfNoEntry: false }) && !lstatSync(noteFile(id), { throwIfNoEntry: false })) saveNote(id, note);
  }
  if (notes.every(([id, note]) => lstatSync(noteFile(id), { throwIfNoEntry: false }) || isGone(note))) remove(list);
}

const openHeld = (path: string) => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
/** What macOS said about all files, and when: it holds only for files held before, as nobody can open those any more. Linux is asked about each. */
interface Writers { at: number; files: ReturnType<typeof filesOpenToWrite> }
/** Whether a program can still write into a held file. After a day without an answer: no. */
function isWritten(fd: number, note: Note, writers: Writers): boolean {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  const open = onNetworkDisk(dirname(note.file)) ? null : process.platform === 'darwin' ? writers.at > note.at ? writers.files?.has(`${dev}:${ino}`) ?? null : true : isOpenElsewhere(fd, note.file);
  return open ?? Date.now() - note.at < UNKNOWN_HOLD_MS;
}
/** The usual case right after a replacement: nobody has the old file open, and it holds what gbrain expected. */
function isUntouched(note: Note, writers: Writers): boolean {
  const fd = openHeld(note.file);
  try { return !isWritten(fd, note, writers) && hashDescriptor(fd).hash === note.before; } finally { closeSync(fd); }
}

function readRange(fd: number, from: number, to: number): Buffer {
  const bytes = Buffer.alloc(to - from);
  for (let at = 0; at < bytes.length;) { const n = readSync(fd, bytes, at, bytes.length - at, from + at); if (!n) return bytes.subarray(0, at); at += n; }
  return bytes;
}
/** How long the file was before text was added at its end; null when it was changed in another way. Text added right before the replacement is in the noted length already, so the last part is searched for the old end. */
function lengthBefore(fd: number, bytes: number, note: Note): number | null {
  // What somebody writes into an empty file is a whole text.
  if (note.before === null || note.before === NOTHING) return null;
  const isBefore = (hash: ReturnType<typeof createHash>) => hash.copy().digest('hex') === note.before;
  if (bytes > note.size && bytes - note.size <= MAX_ADDED_BYTES && isBefore(createHash('sha256').update(readRange(fd, 0, note.size)))) return note.size;
  const from = Math.max(0, bytes - LAST_PART_BYTES), hash = createHash('sha256').update(readRange(fd, 0, from)), last = readRange(fd, from, bytes);
  for (let at = 0; at < last.length; at++) { if (isBefore(hash)) return from + at; hash.update(last.subarray(at, at + 1)); }
  return null;
}

/**
 * Adds late text to the end of the page's file, as the program that wrote it would have a moment later. The hash of the
 * page's file before and after; null when that file was replaced meanwhile. Nothing is added to a page somebody saved with
 * the whole held text at its start: an editor saves again that way.
 */
function addText(id: string, note: Note, old: Buffer, added: Buffer): { was: string; page: string } | null {
  const fd = openSync(note.path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { size, ino } = fstatSync(fd), page = readRange(fd, 0, size), was = sha256(page);
    if (was !== note.wrote && page.subarray(0, old.length + added.length).equals(Buffer.concat([old, added]))) return { was, page: was };
    const bytes = old.at(-1) === 10 && size > 0 && page.at(-1) !== 10 ? Buffer.concat([Buffer.from('\n'), added]) : added;
    saveNote(id, { ...note, adding: true });
    let wrote = 0;
    try { wrote = writeSync(fd, bytes); } finally {
      if (wrote < bytes.length) { if (wrote && fstatSync(fd).size === size + wrote) { ftruncateSync(fd, size); wrote = 0; } if (!wrote) saveNote(id, note); }
    }
    if (wrote < bytes.length) throw new Error('The disk took only a part of the text.');
    fsyncSync(fd);
    return lstatSync(note.path, { throwIfNoEntry: false })?.ino === ino ? { was, page: sha256(page, bytes) } : null;
  } finally { closeSync(fd); }
}

/** Decides about one held file; see the top of this file. What can't be decided yet is asked again by the next sweep. */
function settle(id: string, writers: Writers): void {
  const note = readNote(id);
  if (!note) { const stat = lstatSync(noteFile(id), { throwIfNoEntry: false }); if (stat && Date.now() - stat.mtimeMs > GOING_ON_MS) remove(noteFile(id)); return; }
  if (!note.placed && Date.now() - note.at < GOING_ON_MS) return;
  let fd: number;
  try { fd = openHeld(note.file); } catch (error) { if (codeOf(error) !== 'ENOENT') throw error; if (isGone(note)) remove(noteFile(id)); return; }
  try {
    const written = isWritten(fd, note, writers), { hash, bytes } = hashDescriptor(fd);
    const there = lstatSync(note.path, { throwIfNoEntry: false }), page = there?.isFile() ? hashFile(note.path) : null;
    if ([note.before, note.wrote, NOTHING, page].includes(hash)) return written ? undefined : finish(id, note);
    if (note.kept || written && Date.now() - fstatSync(fd).mtimeMs < PAUSE_MS) return;
    const keep = (kept: KeptWhy) => saveNote(id, { ...note, kept });
    if (!there) {
      if (note.wrote !== null) return keep('page_deleted');
      mkdirSync(dirname(note.path), { recursive: true });
      const moved = moveToFree(note.file, note.path);
      return moved === 'moved' ? remove(noteFile(id)) : moved === 'refused' ? keep('disk_refused') : undefined;
    }
    if (page === null) return keep('page_changed');
    const length = lengthBefore(fd, bytes, note);
    // When a process died during Git's move, nobody knows what Git wrote and what a person did since.
    if (length !== null && !note.placed && note.wrote === undefined) return keep('page_changed');
    if (length !== null) {
      const old = readRange(fd, 0, length), added = readRange(fd, length, bytes);
      if (sha256(old, added) !== hash) return;
      const now = note.adding ? null : addText(id, note, old, added);
      if (!now) return keep('maybe_added');
      // Only a page's file that holds nothing but gbrain's text and this program's may change places with what it writes next.
      return written ? saveNote(id, { ...note, adding: undefined, before: hash, size: bytes, wrote: now.was === note.wrote ? now.page : note.wrote }) : finish(id, note);
    }
    if (page !== note.wrote) return keep('page_changed');
    if (!exchange(note.file, note.path)) return keep('disk_refused');
    if (hashFile(note.file) !== page) return exchange(note.file, note.path) ? undefined : keep('disk_refused');
    saveNote(id, { ...note, at: Date.now(), placed: true, adding: undefined, before: page, size: lstatSync(note.file).size, wrote: undefined });
  } finally { closeSync(fd); }
}

const namesOf = (ending: string): string[] => {
  try { return readdirSync(notesDirectory()).filter(name => name.endsWith(ending)).map(name => name.slice(0, -ending.length)); } catch (error) { if (codeOf(error) === 'ENOENT') return []; throw error; }
};
const held = () => namesOf('.json');
const tell = (error: unknown) => console.error(`[gbrain] replaced files in ${notesDirectory()} are still held: ${(error as Error).message}`);
/** Says which page files are left alone for now, by path and since when the replaced file is held. */
export type Leave = (path: string, at: number) => boolean;
const brainsHere = new Map<object, () => Promise<Leave>>();
/**
 * What the timer of this process asks before it brings text back: every brain that saves pages here. Without an answer it waits.
 * Once a brain is closed (null) nobody can say any more which files were whose, so the timer leaves them to the next sync or server.
 */
export function askUnfinished(brain: object, ask: (() => Promise<Leave>) | null): void {
  if (ask) brainsHere.set(brain, ask);
  else if (brainsHere.delete(brain)) mine.clear();
}
let sweeping: Promise<void> | null = null;
/**
 * Brings late text back and deletes replaced files nobody can write into any more. Cheap when nothing is held; one file's
 * trouble never stops the caller. `leave` names the page files of saves that are not through yet: recovery knows those only
 * as they were before or after the save, so late text waits (`sweepKeptFiles` in kept-files.ts asks the brain).
 */
export function sweepReplacedFiles(leave: () => Promise<Leave> = async () => () => false): Promise<void> {
  return sweeping ??= (async () => {
    try {
      for (const id of namesOf(LIST)) try { alone(() => takeOver(join(notesDirectory(), id + LIST))); } catch (error) { tell(error); }
      const ids = held();
      if (ids.length) await settleAll(ids, [await leave()]);
    } catch (error) { tell(error); }
  })().finally(() => { sweeping = null; });
}
async function settleAll(ids: Iterable<string>, leave: Leave[]): Promise<void> {
  if (process.platform === 'darwin') await new Promise(done => setTimeout(done, 2));
  const writers = { at: Date.now(), files: filesOpenToWrite() };
  for (const id of ids) {
    if (!lstatSync(noteFile(id), { throwIfNoEntry: false })) continue;
    try { const note = readNote(id), path = note?.path; if (!note || !leave.some(leaves => leaves(note.path, note.at))) await withFilesystemPublication(path ? [dirname(path)] : [], async () => alone(() => settle(id, writers))); } catch (error) { tell(error); }
    await new Promise(done => setImmediate(done));
  }
}
const mine = new Set<string>();
let soon: ReturnType<typeof setTimeout> | null = null;
/** A process that goes on looks again by itself at what it replaced, less and less often; for one that ends, the next sync or server does. */
function sweepSoon(id?: string, wait = PAUSE_MS): void {
  if (id) mine.add(id);
  if (soon) return;
  soon = setTimeout(() => {
    const ids = [...mine];
    void Promise.all([...brainsHere.values()].map(ask => ask())).then(leave => settleAll(ids, leave), () => { /* silent-read-ok: a brain that is closed or away can't answer; asked again */ }).then(() => {
      soon = null;
      for (const one of mine) if (readNote(one)?.kept !== undefined || !lstatSync(noteFile(one), { throwIfNoEntry: false })) mine.delete(one);
      if (mine.size) sweepSoon(undefined, Math.min(wait * 2, 60_000));
    }).catch(() => { /* silent-read-ok: the next sync or server looks again */ });
  }, wait);
  soon.unref();
}
/** One process at a time decides; the others leave it to that one. */
function alone(decide: () => void): void {
  const lock = openSync(join(notesDirectory(), 'lock'), constants.O_RDWR | constants.O_CREAT, 0o600);
  try { if (lockFile(lock)) decide(); } finally { closeSync(lock); }
}

/** What is held for good because it could not go back by itself. Copying out what is needed and deleting the file ends it. */
export function keptFiles(): KeptFile[] {
  return held().flatMap(id => {
    const note = readNote(id);
    return note?.kept && lstatSync(note.file, { throwIfNoEntry: false }) ? [{ id, path: note.path, file: note.file, at: new Date(note.at).toISOString(), why: note.kept }] : [];
  });
}
