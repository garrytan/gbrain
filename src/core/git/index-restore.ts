/** The index writes of the commit door: the bounded retry on Git's index lock, and putting the index back after a commit or an untrack that did not land. */
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, linkSync, openSync, renameSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { literalPathspecs } from '../git-env.ts';
import { opError } from '../ops/contract.ts';
import { git, gitOk, type GitRun } from './git-run.ts';

export const sleeper = new Int32Array(new SharedArrayBuffer(4));
const INDEX_LOCK_RETRIES = 5;

export function absGitPath(root: string, rel: string): string {
  const p = gitOk(root, ['rev-parse', '--git-path', rel], 'rev-parse --git-path');
  if (!p) throw opError('git_unavailable', `git rev-parse --git-path ${rel} printed nothing in ${root}.`, 'Check that git works in this checkout (git status).');
  return isAbsolute(p) ? p : resolve(root, p);
}

function indexLocked(r: GitRun): boolean {
  return /index\.lock': File exists|Unable to create '.*index\.lock'/.test(r.stderr);
}

/** Waits for Git's index lock to go, a little longer with each attempt; after the last one it refuses. */
function waitForIndexLock(root: string, attempt: number, what: string): void {
  if (attempt >= INDEX_LOCK_RETRIES) {
    const lock = absGitPath(root, 'index.lock');
    let ageMs = 0;
    try { ageMs = Date.now() - statSync(lock).mtimeMs; } catch { /* gone */ }
    if (ageMs > 10 * 60_000) {
      throw opError('git_index_stale', `A Git index lock older than 10 minutes blocks ${root}: ${lock}.`,
        `If no git command is running in that checkout, remove ${lock}, then rerun. Nothing was committed.`, { detail: lock });
    }
    throw opError('git_index_locked', `Another git process kept ${root}'s index locked during ${what}.`,
      'A git command that does not take the commit lock is running in this checkout. Retry shortly; nothing was committed.', { detail: lock, retryable: true });
  }
  Atomics.wait(sleeper, 0, 0, 100 * 2 ** attempt + Math.floor(Math.random() * 100));
}

/** Run an index-writing git command; a lockless git holding index.lock gets a bounded, jittered retry. */
export function withIndexRetry(root: string, args: string[], what: string, env?: NodeJS.ProcessEnv, input?: string): GitRun {
  for (let attempt = 0; ; attempt++) {
    const r = git(root, args, { env, timeoutMs: 120_000, input });
    if (r.code === 0 || !indexLocked(r)) return r;
    waitForIndexLock(root, attempt, what);
  }
}

/** Refuses while another git holds index.lock, or a killed one left it: nothing may be taken away that Git then cannot write. */
export function assertIndexFree(root: string, what: string): void {
  const lock = absGitPath(root, 'index.lock');
  for (let attempt = 0; existsSync(lock); attempt++) waitForIndexLock(root, attempt, what);
}

/** The index entries under `rel` as `ls-files -s` records, so a failed commit can put them back exactly. */
export function indexEntries(root: string, rel: string[]): string[] {
  return git(root, ['ls-files', '-s', '-z', '--', ...literalPathspecs(rel)]).stdout.split('\0').filter(Boolean);
}

/**
 * Put the index under `rel` back to `before` after a commit that did not land:
 * `git add` already staged the paths, and an entry left staged in the shared
 * index is what the next writer's commit without paths sweeps up. `--index-info`
 * writes fresh entries, so the skip-worktree and assume-unchanged flags in
 * `flagged` (`ls-files -v` records) are set again: a dropped flag lets the
 * next commit publish the edit it hid.
 */
export function restoreIndex(root: string, rel: string[], before: string[], flagged: string[]): void {
  const kept = new Set(before.map(entryPath));
  const zero = '0'.repeat(git(root, ['rev-parse', 'HEAD']).stdout.trim().length || 40);
  putEntries(root, [...indexEntries(root, rel).map(entryPath).filter(p => !kept.has(p)).map(p => `0 ${zero}\t${p}`), ...before], flagged);
}

const entryPath = (line: string) => line.slice(line.indexOf('\t') + 1);

/** Write `records` (`ls-files -s` lines, or mode 0 for no entry) into the index and set the flags of `flagged` (`ls-files -v` lines) again. */
export function putEntries(root: string, records: string[], flagged: string[], env?: NodeJS.ProcessEnv): void {
  if (records.length) withIndexRetry(root, ['update-index', '-z', '--index-info'], 'index restore', env, records.map(l => `${l}\0`).join(''));
  for (const [option, pattern] of [['--skip-worktree', /^[sS] /], ['--assume-unchanged', /^[a-z] /]] as const) {
    const paths = flagged.filter(entry => pattern.test(entry)).map(entry => `${entry.slice(2)}\0`);
    if (paths.length) withIndexRetry(root, ['update-index', option, '-z', '--stdin'], 'index restore', env, paths.join(''));
  }
}

/** Creates Git's lock file, or returns null while another process holds it. */
function takeLock(lock: string): number | null {
  try { return openSync(lock, 'wx'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

/**
 * {@link restoreIndex} for paths `git rm --cached` took out: only a path that still has no entry is put back, since one
 * with an entry was staged by someone else meanwhile (#13265). The read and the write share Git's own index lock, as in
 * the strict door's index refresh, so no `git add` can land between them.
 */
export function restoreRemoved(root: string, rel: string[], before: string[], flagged: string[]): void {
  const index = absGitPath(root, 'index'), lock = `${index}.lock`, copy = `${index}.gbrain-${process.pid}-${randomBytes(6).toString('hex')}`;
  let fd: number | null = null;
  for (let attempt = 0; (fd = takeLock(lock)) === null; attempt++) {
    if (attempt >= INDEX_LOCK_RETRIES) throw new Error(`Another git process kept ${lock}.`);
    Atomics.wait(sleeper, 0, 0, 100 * 2 ** attempt + Math.floor(Math.random() * 100));
  }
  let held = true;
  try {
    try { linkSync(index, copy); } catch { copyFileSync(index, copy); }
    const env = { GIT_INDEX_FILE: copy };
    const present = new Set(gitOk(root, ['ls-files', '-s', '-z', '--', ...literalPathspecs(rel)], 'ls-files -s', { env }).split('\0').map(entryPath)), gone = before.filter(line => !present.has(entryPath(line)));
    if (!gone.length) return;
    putEntries(root, gone, flagged.filter(entry => !present.has(entry.slice(2))), env);
    if (statSync(copy).ino === statSync(index).ino) return;
    closeSync(fd);
    fd = null;
    renameSync(copy, lock);
    renameSync(lock, index);
    held = false;
  } finally {
    if (fd !== null) closeSync(fd);
    rmSync(copy, { force: true });
    if (held) rmSync(lock, { force: true });
  }
}
