/**
 * The one way custody changes its files. A change names every encrypted file it writes, keeps or removes; one atomic
 * replacement of `state.json` commits all of it, and the file moves that follow need no key.
 *
 *   1. stage   new files are written beside their targets, synced and read back; files to keep are copied to `versions/`
 *   2. commit  `state.json` is replaced and its folder synced, listing each move with the digest before and after
 *   3. place   each file is renamed over its target, or removed; then the list is cleared
 *
 * A crash before 2 leaves the old set untouched. After it, the next writing command repeats 3: every move is checked by
 * digest, so repeating one is harmless, and a file that matches neither digest is kept and named, never overwritten.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { sealedDigest } from './envelope.ts';
import type { ChangeFile, CustodyState, PendingChange } from './types.ts';

export interface CustodyDirs { home: string; custody: string; creds: string }

export interface PlannedFile {
  target: string;
  /** The new encrypted bytes, or null to remove the target. */
  bytes: Buffer | null;
  /** Digest the target must have now, or null when it must not exist. */
  old: string | null;
  /** Where the old file is copied before the commit, when it is still needed. */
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

/** Creates a private file that must not exist, syncs it, and proves that the disk returns the same bytes. */
export function writeNewPrivateFile(path: string, bytes: Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (!readFileSync(path).equals(bytes)) throw new Error('A staged file did not read back as written.');
}

export function writeState(dirs: CustodyDirs, state: CustodyState): void {
  atomicWriteFileSync(statePath(dirs), `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600, durable: true });
}

const stagingFolder = (dirs: CustodyDirs, target: string, op: string): string =>
  dirname(target) === dirs.creds ? join(dirs.creds, `.staged-${op}`) : join(dirs.custody, 'staged', op);

function removeStaging(dirs: CustodyDirs, op: string): void {
  rmSync(join(dirs.creds, `.staged-${op}`), { recursive: true, force: true });
  rmSync(join(dirs.custody, 'staged', op), { recursive: true, force: true });
}

/** Deletes what an interrupted change staged before it was committed. Call only under the lock. */
export function sweepStaging(dirs: CustodyDirs, state: CustodyState): void {
  const live = state.applying?.op;
  const ops = new Set<string>();
  if (existsSync(join(dirs.custody, 'staged'))) for (const name of readdirSync(join(dirs.custody, 'staged'))) ops.add(name);
  if (existsSync(dirs.creds)) for (const name of readdirSync(dirs.creds)) if (/^\.staged-[0-9a-f]{16}$/.test(name)) ops.add(name.slice(8));
  for (const op of ops) if (op !== live) removeStaging(dirs, op);
}

/** Step 3. Returns the state with nothing left to apply, and the files that were neither the old nor the new bytes. */
export function finishChange(dirs: CustodyDirs, state: CustodyState): { state: CustodyState; foreign: string[] } {
  const pending = state.applying;
  if (!pending) return { state, foreign: [] };
  const foreign: string[] = [];
  const touched = new Set<string>();
  for (const file of pending.files) {
    const now = digestAt(file.target);
    if (now !== file.new_sha256) {
      if (now !== file.old_sha256 && now !== null) { foreign.push(file.target); continue; }
      onStep(`place ${file.target}`);
      if (file.staged === null) unlinkSync(file.target);
      else {
        if (digestAt(file.staged) !== file.new_sha256) throw new ChangeConflictError(file.staged);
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
  if (foreign.length === 0) removeStaging(dirs, pending.op);
  return { state: done, foreign };
}

/** Runs one change. `next` is the state the store should have; its `applying` is filled in here. */
export function applyChange(dirs: CustodyDirs, kind: string, next: CustodyState, planned: readonly PlannedFile[]): CustodyState {
  const op = randomBytes(8).toString('hex');
  const files: ChangeFile[] = [];
  const folders = new Set<string>();
  try {
    for (const [index, plan] of planned.entries()) {
      if (digestAt(plan.target) !== plan.old) throw new ChangeConflictError(plan.target);
      if (plan.keepAs) {
        const kept = digestAt(plan.keepAs);
        if (kept === null) {
          onStep(`keep ${plan.keepAs}`);
          writeNewPrivateFile(plan.keepAs, readFileSync(plan.target));
          if (digestAt(plan.keepAs) !== plan.old) throw new ChangeConflictError(plan.target);
        } else if (kept !== plan.old) throw new ChangeConflictError(plan.keepAs);
        folders.add(dirname(plan.keepAs));
      }
      let staged: string | null = null;
      if (plan.bytes) {
        const folder = stagingFolder(dirs, plan.target, op);
        if (!existsSync(folder)) { mkdirSync(folder, { recursive: true, mode: 0o700 }); folders.add(dirname(folder)); }
        staged = join(folder, `${index}.age`);
        onStep(`stage ${plan.target}`);
        writeNewPrivateFile(staged, plan.bytes);
        folders.add(folder);
      }
      files.push({ staged, target: plan.target, keep_as: plan.keepAs ?? null, old_sha256: plan.old, new_sha256: plan.bytes ? sealedDigest(plan.bytes) : null });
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
  return finishChange(dirs, { ...next, applying }).state;
}

/** Where a recorded file is right now: at its final path, or still staged by a change that has not finished. */
export function locateSealed(state: CustodyState, target: string, digest: string): Buffer | null {
  const staged = state.applying?.files.find(file => file.target === target && file.new_sha256 === digest)?.staged;
  for (const path of [target, staged]) {
    if (!path) continue;
    try {
      if (!lstatSync(path).isFile()) continue;
      const bytes = readFileSync(path);
      if (sealedDigest(bytes) === digest) return bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}
