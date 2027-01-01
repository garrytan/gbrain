/**
 * Moves of a checkout that stopped part-way (#14140). Git checks every incoming file for local changes first, then writes
 * the files one by one and moves HEAD last. A full disk, a Git LFS file that does not download or a killed process leaves
 * incoming files written, the last one possibly cut short, under the old HEAD: to Git they are local edits, which block
 * every later move and delete text when somebody commits them.
 *
 * So gbrain notes in the Git folder which incoming files were the person's own before a move starts, and puts every other
 * one back when the move did not finish, at once or, after a kill, before the next move. For a checkout that an older
 * gbrain or a plain `git pull` left behind, the content alone decides, more strictly. A file is put back only when all it
 * says is in Git: it is missing, or it is an incoming version or a cut-off beginning of one. Callers hold the commit lock.
 */
import { lstatSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV } from '../git-transport.ts';
import { opError } from '../ops/contract.ts';
import { execFileSync } from '../spawn.ts';
import { git } from './git-run.ts';
import { absGitPath, withIndexRetry } from './index-restore.ts';

const NOTE = 'gbrain-unfinished-move.json';

/** A move from commit `from` to `to`; `own`: incoming files that already differed from `from` when it started. */
interface Move { from: string; to: string; own: string[] }
interface Changed { path: string; added: boolean; missing: boolean }

const lines = (out: string) => out.split('\0').filter(Boolean);
const head = (top: string) => git(top, ['rev-parse', 'HEAD']).stdout.trim();
const topOf = (root: string) => git(root, ['rev-parse', '--show-toplevel']).stdout.replace(/\r?\n$/, '') || root;
const there = (top: string, path: string) => lstatSync(join(top, path), { throwIfNoEntry: false }) !== undefined;

/** The files that differ between two commits and whose copy here is not the one `from` holds. */
function changedHere(top: string, from: string, to: string): Changed[] {
  const diff = lines(git(top, ['diff-tree', '-r', '-z', '--name-status', '--no-renames', from, to]).stdout);
  const state = new Map(lines(git(top, ['status', '--porcelain', '-z', '--no-renames', '-uno']).stdout).map(entry => [entry.slice(3), entry.slice(0, 2)]));
  const changed: Changed[] = [];
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const path = diff[i + 1]!, added = diff[i] === 'A', here = state.get(path);
    if (added ? here !== undefined || there(top, path) : here !== undefined) changed.push({ path, added, missing: here === ' D' });
  }
  return changed;
}

/** The bytes a checkout of `commit` writes for `path` (line endings and filters applied; as stored when its filter fails), or null. */
function bytesAt(top: string, commit: string, path: string): Buffer | null {
  for (const how of [['--filters'], ['blob']]) {
    try {
      return execFileSync('git', ['-C', top, 'cat-file', ...how, `${commit}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: Infinity, env: gitChildEnv({ ...GIT_ENV }) }) as Buffer;
    } catch { // silent-read-ok: no such file in that commit, or its filter fails; the file is then told by what Git stores, or left alone
    }
  }
  return null;
}

function bytesHere(top: string, path: string): Buffer | null {
  try { return lstatSync(join(top, path)).isSymbolicLink() ? Buffer.from(readlinkSync(join(top, path))) : readFileSync(join(top, path)); } catch { return null; }
}

const beginningOf = (file: Buffer, whole: Buffer | null) => whole !== null && file.length <= whole.length && whole.subarray(0, file.length).equals(file);

function readNote(root: string): Move | null {
  try {
    const note = JSON.parse(readFileSync(absGitPath(root, NOTE), 'utf8')) as Move;
    return typeof note.from === 'string' && typeof note.to === 'string' && Array.isArray(note.own) ? note : null;
  } catch { return null; }
}

function writeNote(root: string, move: Move): void {
  const note = absGitPath(root, NOTE), staged = `${note}.${process.pid}`;
  try { writeFileSync(staged, JSON.stringify(move), { mode: 0o600, flush: true }); renameSync(staged, note); } catch (error) { rmSync(staged, { force: true }); throw error; }
}

const dropNote = (root: string) => rmSync(absGitPath(root, NOTE), { force: true });

/** Put these files back as HEAD has them; those Git could not write (the disk is still full, the filter still fails) are returned. */
function putBack(top: string, files: Changed[]): string[] {
  for (const file of files) if (file.added) rmSync(join(top, file.path), { force: true });
  const write = (paths: string[]) => withIndexRetry(top, ['checkout-index', '-f', '-u', '-z', '--stdin'], 'putting files back', undefined, paths.map(path => `${path}\0`).join('')).code === 0;
  const kept = files.filter(file => !file.added).map(file => file.path);
  return !kept.length || write(kept) ? [] : kept.filter(path => !write([path]));
}

/** Undo `move`, which did not finish. Returns the files that are still not back. */
function undo(root: string, top: string, move: Move): { put: number; left: string[] } {
  const own = new Set(move.own);
  const gits = changedHere(top, move.from, move.to).filter(file => {
    if (own.has(file.path)) return false;
    if (file.missing) return true;
    const held = bytesHere(top, file.path);
    return held !== null && (beginningOf(held, bytesAt(top, move.to, file.path)) || beginningOf(held, bytesAt(top, move.from, file.path)));
  });
  const left = gits.length ? putBack(top, gits) : [];
  if (!left.length) dropNote(root);
  return { put: gits.length - left.length, left };
}

/**
 * Put back what an earlier move that stopped left behind; returns files still missing or cut because they cannot be
 * written now. With `target`, also without a note: only when every file that blocks the move to it is such a leftover,
 * and with `alone` only when the checkout has no other change either.
 */
export function undoUnfinishedMove(root: string, target?: string, opts: { alone?: boolean } = {}): string[] {
  const note = readNote(root);
  if (!note && !target) return [];
  const top = topOf(root), at = head(top);
  if (note) {
    if (note.from === at) return undo(root, top, note).left;
    dropNote(root);
  }
  const to = target && git(top, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`]).stdout.trim();
  if (!to || to === at) return [];
  const changed = changedHere(top, at, to);
  if (!changed.some(file => !file.missing)) return [];
  const leftOver = (file: Changed) => {
    if (file.missing) return true;
    const held = bytesHere(top, file.path), arriving = bytesAt(top, to, file.path);
    if (held === null || arriving === null || !beginningOf(held, arriving)) return false;
    // A note that is also the beginning of the version here may be one the person shortened.
    return file.added || held.length === arriving.length || !beginningOf(held, bytesAt(top, at, file.path));
  };
  if (!changed.every(leftOver)) return [];
  if (opts.alone) {
    const known = new Set(changed.map(file => file.path));
    if (lines(git(top, ['status', '--porcelain', '-z', '--no-renames', '-uall']).stdout).some(entry => !known.has(entry.slice(3)))) return [];
  }
  return putBack(top, changed);
}

const cutShort = (top: string, paths: string[]) => {
  const one = paths.length === 1;
  return opError('storage_error', `An earlier update of ${top} stopped while it wrote ${paths.slice(0, 20).join(', ')}, and Git still cannot write ${one ? 'it' : 'them'}. Nothing was changed.`,
    `Make room on the disk (or fix what keeps Git from writing there), then run the same command again. Do not commit ${one ? 'this file: it is' : 'these files: they are'} incomplete here, and the whole text is in Git.`);
};

/** Before a commit: put back what a stopped move left, so its cut-off files are never published as the person's edits. */
export function assertNoneCutShort(root: string, paths: string[]): void {
  const left = undoUnfinishedMove(root).filter(path => paths.some(named => named === '' || named === '.' || path === named || path.startsWith(`${named}/`)));
  if (left.length) throw cutShort(topOf(root), left);
}

/** What an unfinished move left, in the words of a refusal. */
export interface Unfinished { message: string }

/**
 * Before a move to `target`: undo an earlier one that stopped, and note this one. Call the result once the move has
 * returned. It is null when the move finished or Git refused it before it wrote anything; otherwise it says what was put back.
 */
export function startMove(root: string, target: string): () => Unfinished | null {
  const left = undoUnfinishedMove(root, target);
  const top = topOf(root), from = head(top), to = git(top, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`]).stdout.trim();
  const cut = left.filter(path => there(top, path));
  if (cut.length) throw cutShort(top, cut);
  if (!from || !to || from === to) return () => null;
  const missing = new Set(left);
  const move: Move = { from, to, own: changedHere(top, from, to).filter(file => !missing.has(file.path)).map(file => file.path) };
  try { writeNote(root, move); } catch (error) {
    throw opError('storage_error', `gbrain could not write in the Git folder of ${top} (${(error as Error).message}), so it did not start to update the files there. Nothing was changed.`,
      'Make room on the disk (or fix what keeps gbrain from writing there), then run the same command again.');
  }
  return () => {
    if (head(top) !== from) { dropNote(root); return null; }
    const { put, left: still } = undo(root, top, move);
    if (!put && !still.length) return null;
    return { message: still.length
      ? `Git stopped while it wrote the incoming files, and ${still.slice(0, 20).join(', ')} could not be put back yet; the next update does that. Do not commit ${still.length === 1 ? 'it' : 'them'}: the whole text is in Git.`
      : 'Git stopped while it wrote the incoming files. Those already written were put back, so the checkout is as it was.' };
  };
}
