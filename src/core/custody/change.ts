/**
 * The one way custody changes its files. A change names every encrypted file it writes, keeps or removes; one atomic
 * replacement of `state.json` commits all of it, and the file moves that follow need no key.
 *
 *   1. stage   new files, and copies of old files to keep, are written to staging folders, synced and read back
 *   2. commit  `state.json` is replaced and its folder synced, listing each move with the digest before and after
 *   3. place   kept files go to their new place, then each new file is renamed over its target, or removed; then the list is cleared
 *
 * A crash before 2 leaves the old set untouched. After it, the next writing command repeats 3: every move is checked by
 * digest, so repeating one is harmless. A file that matches neither digest stops it before anything moves: the owner has to
 * look at it, and the new bytes stay staged and readable until then.
 *
 * No step replaces or deletes a file that it hasn't just seen. An old file first moves to a new random name in the staging
 * folder and is compared there, and a new one only takes a free name. So another program's file that arrives after the last
 * look is given back its name, or stays under the random one, which ends in the old one, and is named. A file that another
 * program can still write into stays as well: see `alone.ts`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { deleteSeen } from './alone.ts';
import { isCovered, type Cover } from './cover.ts';
import { sealedDigest } from './envelope.ts';
import { custodyError } from './errors.ts';
import { asideName, calledBefore, isHolding, newFile } from './made.ts';
import type { ChangeFile, CustodyState, PendingChange } from './types.ts';
import { linkNew, moveNew } from './unnamed.ts';

export interface CustodyDirs { home: string; custody: string; creds: string }

export interface PlannedFile {
  target: string;
  /** The new encrypted bytes, or null to remove the target. */
  bytes: Buffer | null;
  /** Digest the target must have now, or null when it must not exist. */
  old: string | null;
  /** Where the old file goes when the change is committed, when it is still needed. */
  keepAs?: string;
}

/** Test seam: called before every write that a crash could follow. */
export type ChangeStep = (step: string) => void;
let onStep: ChangeStep = () => {};
export function __setChangeStepForTest(step: ChangeStep | null): void { onStep = step ?? (() => {}); }
export const reachedStep: ChangeStep = step => onStep(step);

export class ChangeConflictError extends Error {
  /** `was` is what the file at `path` was called, when a change had moved it and its name is taken. */
  constructor(readonly path: string, readonly was: string | null = null) { super('An encrypted file is not the one this store recorded.'); this.name = 'ChangeConflictError'; }
}

export const statePath = (dirs: Pick<CustodyDirs, 'custody'>): string => join(dirs.custody, 'state.json');

/** The digest of a regular file, or null when nothing is there. A symlink or another kind of file is a conflict. */
export function digestAt(path: string): string | null {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) throw new ChangeConflictError(path);
  return sealedDigest(readFileSync(path));
}

export const WRITE_BYTES = 256 * 1024;
/** Creates a private file that must not exist, syncs it, and proves that the disk returns the same bytes. */
export function writeNewPrivateFile(path: string, bytes: Uint8Array): void {
  const fd = openSync(path, 'wx+', 0o600), file = newFile(fd, bytes);
  try {
    for (let offset = 0; offset < bytes.length;) { onStep(`write ${path}`); offset += writeSync(fd, bytes, offset, Math.min(WRITE_BYTES, bytes.length - offset)); file.wrote(offset); }
    onStep(`sync ${path}`);
    fsyncSync(fd);
  } finally { file.end(); }
  if (!readFileSync(path).equals(bytes)) throw new Error('A staged file did not read back as written.');
}

/** The record names files from the store itself, so a copied store finishes its own moves and never touches the original. */
const eachPath = (state: CustodyState, turn: (path: string) => string): CustodyState => !state.applying ? state : {
  ...state, applying: { ...state.applying, files: state.applying.files.map(file => ({ ...file, target: turn(file.target), staged: file.staged && turn(file.staged) })) },
};
export const fromRecord = (dirs: CustodyDirs, state: CustodyState): CustodyState => eachPath(state, path => path.startsWith('creds/') ? join(dirs.creds, path.slice(6)) : join(dirs.custody, path.slice(8)));
export const STORED_PATH = /^(?:creds\/(?:[a-z0-9][a-z0-9._-]{0,63}\.yaml\.age|\.staged-[0-9a-f]{16}\/[a-z0-9._-]+\.age)|custody\/(?:versions\/cu_[0-9a-f]{16}\.age|staged\/[0-9a-f]{16}\/[a-z0-9._-]+\.age))$/;

/** The exact text of a record. It doesn't say where the store is. */
export const recordText = (dirs: CustodyDirs, state: CustodyState): string => `${JSON.stringify(eachPath(state, path => path.startsWith(`${dirs.creds}${sep}`) ? `creds/${relative(dirs.creds, path)}` : `custody/${relative(dirs.custody, path)}`), null, 1)}\n`;
export function writeState(dirs: CustodyDirs, state: CustodyState): void {
  const text = recordText(dirs, state), path = statePath(dirs);
  if (!isHolding()) return atomicWriteFileSync(path, text, { mode: 0o600, durable: true });
  writeNewPrivateFile(`${path}.new`, Buffer.from(text));
  renameSync(`${path}.new`, path);
}

const stagingFolder = (dirs: CustodyDirs, target: string, op: string): string =>
  dirname(target) === dirs.creds ? join(dirs.creds, `.staged-${op}`) : join(dirs.custody, 'staged', op);

const stagingFolders = (dirs: CustodyDirs, op: string): string[] => [join(dirs.creds, `.staged-${op}`), join(dirs.custody, 'staged', op)];
type IsOurs = (bytes: Buffer) => boolean;
/** Also asks for the name that the file was found under. */
type IsOursAt = (bytes: Buffer, path: string) => boolean;
/** Deletes what this change staged or moved there. Anything else stays, with its folder. */
function removeStaging(dirs: CustodyDirs, op: string, isOurs: IsOursAt): void {
  for (const folder of stagingFolders(dirs, op)) dropFrom(folder, isOurs);
  removeEmpty(join(dirs.custody, 'staged'));
}
/** Deletes a folder with the files in it that are ours. When another one is in it, that one stays, and so does the folder. */
export function dropFrom(folder: string, isOurs: IsOursAt): void {
  if (!existsSync(folder)) return;
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, item.name), isIts: IsOurs = bytes => isOurs(bytes, path);
    if (item.isDirectory()) dropFrom(path, isOurs);
    else if (item.isFile()) try { if (isIts(readFileSync(path))) drop(path, isIts); } catch (error) { if (!(error instanceof ChangeConflictError)) throw error; }
  }
  removeEmpty(folder);
}
/** Files that one change writes, for the case that it fails. Then each goes only while it is whole, or still empty. One that is cut short stays and is named, because another program can have shortened it. */
export function newFiles(): { write(path: string, bytes: Uint8Array): void; isOurs: IsOursAt } {
  const written = new Map<string, Uint8Array>();
  return {
    write(path, bytes) { written.set(path, bytes); writeNewPrivateFile(path, bytes); },
    isOurs(bytes, path) { const its = written.get(path); return its !== undefined && (bytes.length === 0 || bytes.equals(its)); },
  };
}
const namesIn = (folder: string): string[] => existsSync(folder) ? readdirSync(folder) : [];
export function removeEmpty(folder: string): void { try { rmdirSync(folder); } catch { /* silent-read-ok: absent, or something is still in it */ } }

/** Puts a file at a name that must be free. A disk that can neither move to a free name nor give a second one gets a new file there, unless it has to be this one. */
export function placeNew(from: string, to: string, itself = false): boolean {
  const moved = moveNew(from, to);
  if (moved !== 'refused') return moved === 'moved';
  // One folder takes the place of another only when that is empty.
  if (lstatSync(from).isDirectory()) { if (existsSync(to)) return false; renameSync(from, to); return true; }
  const linked = linkNew(from, to);
  if (linked === 'exists' || linked === 'refused' && itself) return false;
  if (linked === 'refused') try { writeNewPrivateFile(to, readFileSync(from)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  // With a second name the file itself stays. A copy that somebody still writes into stays beside the new one, for the sweep.
  if (linked === 'moved') unlinkSync(from); else deleteSeen(from, from, bytes => bytes.equals(readFileSync(to)), () => unlinkSync(from));
  return true;
}
export const isSealedAs = (path: string, digest: string | null): boolean => { try { return digest !== null && digestAt(path) === digest; } catch (error) { if (error instanceof ChangeConflictError) return false; throw error; } };
/** Gives a file its old name back, and says where it is now. */
const giveBack = (aside: string, was: string): ChangeConflictError => {
  onStep(`back ${was}`);
  let back = false;
  try { back = placeNew(aside, was, true); } catch { /* silent-read-ok: then it stays where it is, and is named there */ }
  return back ? new ChangeConflictError(was) : new ChangeConflictError(aside, was);
};
/** Moves a file to a new random name in `folder`. If it is not the expected one there, it gets its name back. Null when nothing was there. */
function takeAside(path: string, folder: string, isExpected: (path: string) => boolean): string | null {
  const aside = join(folder, asideName(basename(path)));
  try { renameSync(path, aside); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  onStep(`moved ${path}`);
  if (!isExpected(aside)) throw giveBack(aside, path);
  return aside;
}
/** Deletes one file of the store, if it still is ours. Throws when it isn't, or when somebody can still write into it, and then the file is there. */
function drop(path: string, isOurs: IsOurs): void {
  const aside = takeAside(path, dirname(path), at => lstatSync(at).isFile() && isOurs(readFileSync(at)));
  if (aside !== null) dropAside(aside, path, isOurs);
}
const isSealed = (digest: string): IsOurs => bytes => sealedDigest(bytes) === digest;
export const dropSealed = (path: string, digest: string): void => drop(path, isSealed(digest));
/** Deletes a file that has its random name. */
function dropAside(aside: string, was: string, isOurs: IsOurs): void {
  if (!deleteSeen(aside, was, isOurs, () => unlinkSync(aside))) throw giveBack(aside, was);
}

/** Files that an unfinished change moved out of the way and that are not the old ones that it knows. */
export function leftAside(dirs: CustodyDirs, state: CustodyState): Array<{ path: string; was: string }> {
  const pending = state.applying;
  return pending ? pending.files.flatMap(file => movedAside(dirs, file.target, pending.op).filter(path => !isSealedAs(path, file.old_sha256)).map(path => ({ path, was: file.target }))) : [];
}
const movedAside = (dirs: CustodyDirs, target: string, op: string): string[] => { const folder = stagingFolder(dirs, target, op); return namesIn(folder).filter(name => calledBefore(name) === basename(target)).map(name => join(folder, name)); };

/** The first file standing where an unfinished change has to write, when it is neither the old nor the new one. */
export function fileInTheWay(state: CustodyState): string | null {
  for (const file of state.applying?.files ?? []) {
    let now: string | null;
    try { now = digestAt(file.target); } catch (error) { if (error instanceof ChangeConflictError) return file.target; throw error; }
    if (now !== null && now !== file.new_sha256 && now !== file.old_sha256) return file.target;
  }
  return null;
}

/** Puts a copy of a staged file at its name. The staged one stays until the change is finished, so nothing is lost when another program writes over the new one at once. */
function placeCopy(staged: string, target: string, bytes: Buffer): boolean {
  const copy = join(dirname(staged), `put-${randomBytes(4).toString('hex')}-${basename(staged)}`);
  writeNewPrivateFile(copy, bytes);
  onStep(`put ${target}`);
  return placeNew(copy, target);
}
/** The file that a change put in place has to be there, and one that it removed has to be gone, before a copy of it goes. */
function requirePlaced(file: PendingChange['files'][number]): void {
  if (digestAt(file.target) !== file.new_sha256) throw new ChangeConflictError(file.target);
}

/** Step 3. Returns the state with nothing left to apply. */
export function finishChange(dirs: CustodyDirs, state: CustodyState): CustodyState {
  const pending = state.applying;
  if (!pending) return state;
  for (const { path, was } of leftAside(dirs, state)) throw giveBack(path, was);
  const blocked = fileInTheWay(state);
  if (blocked) throw new ChangeConflictError(blocked);
  const touched = new Set<string>();
  for (const file of pending.files) {
    const now = digestAt(file.target);
    if (now !== file.new_sha256) {
      onStep(`place ${file.target}`);
      const bytes = file.staged === null || digestAt(file.staged) === null ? null : readFileSync(file.staged);
      if (file.staged !== null && (bytes === null || sealedDigest(bytes) !== file.new_sha256)) throw new ChangeConflictError(file.staged);
      if (now !== null) {
        const folder = stagingFolder(dirs, file.target, pending.op);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        takeAside(file.target, folder, at => isSealedAs(at, file.old_sha256));
      }
      if (file.staged !== null) {
        mkdirSync(dirname(file.target), { recursive: true, mode: 0o700 });
        if (!placeCopy(file.staged, file.target, bytes!)) throw new ChangeConflictError(file.target);
      }
    }
    touched.add(dirname(file.target));
  }
  onStep('sync placed');
  for (const folder of touched) flushDirectory(folder);
  for (const file of pending.files) requirePlaced(file);
  // The old files that were moved out of the way go while the record still knows them. One that changed since isn't the old one any more.
  // Each is looked at again right before its own turn, because dropping the ones before it took time.
  for (const { path, was } of leftAside(dirs, state)) throw giveBack(path, was);
  for (const file of pending.files) for (const path of movedAside(dirs, file.target, pending.op)) {
    if (!isSealedAs(path, file.old_sha256)) { if (lstatSync(path, { throwIfNoEntry: false })) throw giveBack(path, file.target); continue; }
    onStep(`drop ${path}`);
    requirePlaced(file);
    dropAside(path, file.target, isSealed(file.old_sha256!));
  }
  const done: CustodyState = { ...state, applying: null };
  onStep('clear');
  for (const file of pending.files) requirePlaced(file);
  writeState(dirs, done);
  onStep('sweep');
  const known = new Set(pending.files.flatMap(file => [file.old_sha256, file.new_sha256]));
  const isPlaced = (digest: string): boolean => pending.files.every(file => file.new_sha256 !== digest || isSealedAs(file.target, digest));
  removeStaging(dirs, pending.op, bytes => bytes.length === 0 || known.has(sealedDigest(bytes)) && isPlaced(sealedDigest(bytes)));
  return done;
}

/**
 * Runs one change. `next` is the state the store should have; its `applying` is filled in here. A copy that this would end
 * has to be covered: `cover.ts` says how. One that is kept elsewhere, or placed again with the same bytes, doesn't end.
 */
export function applyChange(dirs: CustodyDirs, kind: string, next: CustodyState, planned: readonly PlannedFile[], cover: Cover | null = null): CustodyState {
  const placed = new Set(planned.flatMap(plan => plan.bytes ? [sealedDigest(plan.bytes)] : []));
  if (planned.some(plan => plan.old !== null && !plan.keepAs && !placed.has(plan.old) && !isCovered(cover, plan.old))) {
    throw custodyError('custody_unprotected_loss', 'Nothing was changed, because no other copy was read back first.');
  }
  const op = randomBytes(8).toString('hex');
  const files: ChangeFile[] = [];
  const folders = new Set<string>(), made = newFiles();
  // The name says which version it is and its digest, so that after a kill it goes only when it is still that file and that version is stored here.
  const versions = new Map([...next.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...next.unverified].map(record => [record.sealed_sha256, record.version_id]));
  const stage = (target: string, bytes: Buffer): string => {
    const folder = stagingFolder(dirs, target, op);
    if (!existsSync(folder)) { mkdirSync(folder, { recursive: true, mode: 0o700 }); folders.add(dirname(folder)); }
    const version = versions.get(sealedDigest(bytes)), staged = join(folder, `${files.length}${version ? `-${version}-${sealedDigest(bytes)}` : ''}.age`);
    onStep(`stage ${target}`);
    made.write(staged, bytes);
    folders.add(folder);
    return staged;
  };
  try {
    for (const plan of planned) {
      if (digestAt(plan.target) !== plan.old) throw new ChangeConflictError(plan.target);
      if (!plan.keepAs) continue;
      const there = digestAt(plan.keepAs);
      if (there === plan.old) continue;
      if (there !== null) throw new ChangeConflictError(plan.keepAs);
      const bytes = readFileSync(plan.target);
      if (sealedDigest(bytes) !== plan.old) throw new ChangeConflictError(plan.target);
      files.push({ staged: stage(plan.keepAs, bytes), target: plan.keepAs, old_sha256: null, new_sha256: plan.old });
    }
    for (const plan of planned) {
      files.push({ staged: plan.bytes ? stage(plan.target, plan.bytes) : null, target: plan.target, old_sha256: plan.old, new_sha256: plan.bytes ? sealedDigest(plan.bytes) : null });
    }
    onStep('sync staged');
    for (const folder of folders) flushDirectory(folder);
  } catch (error) {
    removeStaging(dirs, op, made.isOurs);
    throw error;
  }
  const applying: PendingChange | null = files.length ? { op, kind, files } : null;
  onStep('commit');
  writeState(dirs, { ...next, applying });
  onStep('committed');
  return finishChange(dirs, { ...next, applying });
}

/** Where a recorded file is right now: at its final path, or still staged by a change that has not finished. */
export function locateSealed(state: CustodyState, target: string, digest: string): Buffer | null {
  const staged = state.applying?.files.find(file => file.target === target && file.new_sha256 === digest)?.staged;
  for (const path of [target, staged]) {
    if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = readFileSync(path);
    if (sealedDigest(bytes) === digest) return bytes;
  }
  return null;
}
