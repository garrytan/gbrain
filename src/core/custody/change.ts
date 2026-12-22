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
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { isCovered, type Cover } from './cover.ts';
import { sealedDigest } from './envelope.ts';
import { custodyError } from './errors.ts';
import { isNoting, noteMade } from './made.ts';
import type { ChangeFile, CustodyState, PendingChange } from './types.ts';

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
  constructor(readonly path: string) { super('An encrypted file is not the one this store recorded.'); this.name = 'ChangeConflictError'; }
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
  const fd = openSync(path, 'wx', 0o600);
  try {
    noteMade(fstatSync(fd, { bigint: true }));
    for (let offset = 0; offset < bytes.length;) { onStep(`write ${path}`); offset += writeSync(fd, bytes, offset, Math.min(WRITE_BYTES, bytes.length - offset)); }
    onStep(`sync ${path}`);
    fsyncSync(fd);
    noteMade(fstatSync(fd, { bigint: true }), true);
  } finally { closeSync(fd); }
  if (!readFileSync(path).equals(bytes)) throw new Error('A staged file did not read back as written.');
}

/** The record names files from the store itself, so a copied store finishes its own moves and never touches the original. */
const eachPath = (state: CustodyState, turn: (path: string) => string): CustodyState => !state.applying ? state : {
  ...state, applying: { ...state.applying, files: state.applying.files.map(file => ({ ...file, target: turn(file.target), staged: file.staged && turn(file.staged) })) },
};
export const fromRecord = (dirs: CustodyDirs, state: CustodyState): CustodyState => eachPath(state, path => path.startsWith('creds/') ? join(dirs.creds, path.slice(6)) : join(dirs.custody, path.slice(8)));
export const STORED_PATH = /^(?:creds\/(?:[a-z0-9][a-z0-9._-]{0,63}\.yaml\.age|\.staged-[0-9a-f]{16}\/[a-z0-9._-]+\.age)|custody\/(?:versions\/cu_[0-9a-f]{16}\.age|staged\/[0-9a-f]{16}\/\d+\.age))$/;

export function writeState(dirs: CustodyDirs, state: CustodyState): void {
  const stored = eachPath(state, path => path.startsWith(`${dirs.creds}${sep}`) ? `creds/${relative(dirs.creds, path)}` : `custody/${relative(dirs.custody, path)}`);
  const text = `${JSON.stringify(stored, null, 1)}\n`, path = statePath(dirs);
  if (!isNoting()) return atomicWriteFileSync(path, text, { mode: 0o600, durable: true });
  writeNewPrivateFile(`${path}.new`, Buffer.from(text));
  renameSync(`${path}.new`, path);
}

const stagingFolder = (dirs: CustodyDirs, target: string, op: string): string =>
  dirname(target) === dirs.creds ? join(dirs.creds, `.staged-${op}`) : join(dirs.custody, 'staged', op);

function removeStaging(dirs: CustodyDirs, op: string): void {
  rmSync(join(dirs.creds, `.staged-${op}`), { recursive: true, force: true });
  rmSync(join(dirs.custody, 'staged', op), { recursive: true, force: true });
  try { rmdirSync(join(dirs.custody, 'staged')); } catch { /* absent, or another change is staged there */ }
}

/** Deletes what an interrupted change staged before it was committed. Call only under the lock. */
export function sweepStaging(dirs: CustodyDirs, state: CustodyState): void {
  const live = state.applying?.op;
  const ops = new Set<string>();
  if (existsSync(join(dirs.custody, 'staged'))) for (const name of readdirSync(join(dirs.custody, 'staged'))) ops.add(name);
  if (existsSync(dirs.creds)) for (const name of readdirSync(dirs.creds)) if (/^\.staged-[0-9a-f]{16}$/.test(name)) ops.add(name.slice(8));
  for (const op of ops) if (op !== live) removeStaging(dirs, op);
}

/** The first file standing where an unfinished change has to write, when it is neither the old nor the new one. */
export function fileInTheWay(state: CustodyState): string | null {
  for (const file of state.applying?.files ?? []) {
    let now: string | null;
    try { now = digestAt(file.target); } catch (error) { if (error instanceof ChangeConflictError) return file.target; throw error; }
    if (now !== null && now !== file.new_sha256 && now !== file.old_sha256) return file.target;
  }
  return null;
}

/** Step 3. Returns the state with nothing left to apply. */
export function finishChange(dirs: CustodyDirs, state: CustodyState): CustodyState {
  const pending = state.applying;
  if (!pending) return state;
  const blocked = fileInTheWay(state);
  if (blocked) throw new ChangeConflictError(blocked);
  const touched = new Set<string>();
  for (const file of pending.files) {
    const now = digestAt(file.target);
    if (now !== file.new_sha256) {
      onStep(`place ${file.target}`);
      if (file.staged === null) unlinkSync(file.target);
      else {
        if (digestAt(file.staged) !== file.new_sha256) throw new ChangeConflictError(file.staged);
        mkdirSync(dirname(file.target), { recursive: true, mode: 0o700 });
        renameSync(file.staged, file.target);
      }
    }
    touched.add(dirname(file.target));
  }
  onStep('sync placed');
  for (const folder of touched) flushDirectory(folder);
  const done: CustodyState = { ...state, applying: null };
  onStep('clear');
  writeState(dirs, done);
  onStep('sweep');
  removeStaging(dirs, pending.op);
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
  const folders = new Set<string>();
  const stage = (target: string, bytes: Buffer): string => {
    const folder = stagingFolder(dirs, target, op);
    if (!existsSync(folder)) { mkdirSync(folder, { recursive: true, mode: 0o700 }); folders.add(dirname(folder)); }
    const staged = join(folder, `${files.length}.age`);
    onStep(`stage ${target}`);
    writeNewPrivateFile(staged, bytes);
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
    removeStaging(dirs, op);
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
