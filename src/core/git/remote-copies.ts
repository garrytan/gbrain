/**
 * #14161: which local commits the remote already holds as a cherry-picked or rebased copy, for `integrate` (commit-push.ts), which
 * leaves those out of a merge. Git's own mark (`rev-list --cherry-mark`) only finds candidates: it compares patch ids, which ignore
 * whitespace and where in the file a change sits, so the same box ticked under another day of a list looks like a copy too.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenedGitSync } from '../hardened-git.ts';
import { git, gitOk } from './git-run.ts';

interface FileChange { path: string; oldMode: string; newMode: string; oldBlob: string; newBlob: string }

const ABSENT = /^0+$/;
const READ_LIMITS = { timeoutMs: 60_000, maxBytes: 1024 ** 3 };

/** The files that differ between two trees, or that one commit changes against its parent (all of them for a root commit), in Git's order. */
function fileChanges(root: string, ...trees: [string] | [string, string]): FileChange[] {
  const fields = gitOk(root, ['diff-tree', '-r', '-z', '--root', '--no-commit-id', '--no-renames', '--no-abbrev', ...trees], 'diff-tree').split('\0');
  const changes: FileChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldBlob, newBlob] = fields[i]!.slice(1).split(' ') as [string, string, string, string];
    changes.push({ path: fields[i + 1]!, oldMode, newMode, oldBlob, newBlob });
  }
  return changes;
}

/** `git patch-id` by commit. Only sorts out pairs that can't be copies: a commit without an id here is still compared. */
function patchIds(root: string, commits: string[]): Map<string, string> {
  const patches = git(root, ['diff-tree', '--stdin', '--root', '-r', '-p', '--no-renames', '--no-ext-diff', '--no-textconv'], { input: commits.map(sha => `${sha}\n`).join(''), returnStopped: true });
  const ids = patches.code === 0 ? git(root, ['patch-id'], { input: patches.stdout, returnStopped: true }) : patches;
  return new Map(ids.code === 0 ? ids.stdout.split('\n').filter(Boolean).map(line => line.split(' ').reverse() as [string, string]) : []);
}

/** The value after the change `from` -> `to` is made to `at`; null when `at` was changed another way. */
const changed = (from: string, to: string, at: string): string | null => at === from ? to : from === to || at === to ? at : null;

/** The blob that `change` makes of `at`, another version of its file; null when the two overlap or the content can't be merged. */
function madeTo(root: string, change: FileChange, at: string): string | null {
  const blob = changed(change.oldBlob, change.newBlob, at);
  if (blob !== null) return blob;
  const sides = [at, change.oldBlob, change.newBlob];
  if (sides.some(oid => ABSENT.test(oid)) || ![change.oldMode, change.newMode].every(mode => mode.startsWith('100'))) return null;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-copy-'));
  try {
    const files = sides.map((oid, i) => {
      const read = hardenedGitSync(root, ['cat-file', 'blob', oid], READ_LIMITS), file = join(dir, String(i));
      if (read.ok) writeFileSync(file, read.stdout, { mode: 0o600 });
      return read.ok ? file : null;
    });
    if (files.some(file => file === null) || git(root, ['merge-file', '--quiet', ...files as string[]]).code !== 0) return null;
    return gitOk(root, ['hash-object', '--no-filters', '--', files[0]!], 'hash-object');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Whether `mine`, made to the file `theirs` started from, gives exactly the file `theirs` ended with. */
const sameResult = (root: string, mine: FileChange, theirs: FileChange): boolean => mine.path === theirs.path
  && changed(mine.oldMode, mine.newMode, theirs.oldMode) === theirs.newMode && madeTo(root, mine, theirs.oldBlob) === theirs.newBlob;

/**
 * Files where replaying `commit` onto `onto` gave `result`, but making the change by itself gives another file. In a file whose
 * parts are all alike, headings included, `git merge-tree` can take an edit for the same one in another part and drop it.
 */
export function uncertainFiles(root: string, commit: string, parent: string, onto: string, result: string): string[] {
  const at = new Map(fileChanges(root, parent, onto).map(c => [c.path, c.newBlob])), after = new Map(fileChanges(root, onto, result).map(c => [c.path, c.newBlob]));
  return fileChanges(root, parent, commit).filter(change => {
    const theirs = at.get(change.path), blob = theirs === undefined ? null : madeTo(root, change, theirs);
    return blob !== null && blob !== (after.get(change.path) ?? theirs);
  }).map(change => change.path);
}

/**
 * The commits of `candidates` (local commits Git marks as on the remote, oldest first) that are real copies. One remote commit
 * stands for one local commit: a page closed, reopened and closed again here holds the same change twice, and leaving both out
 * would publish it open.
 */
export function copiesOnRemote(root: string, local: string, remote: string, candidates: string[]): Set<string> {
  const copies = new Set<string>();
  if (!candidates.length) return copies;
  const theirs = gitOk(root, ['rev-list', '--reverse', '--topo-order', '--cherry-mark', '--left-only', '--no-merges', `${remote}...${local}`], 'rev-list')
    .split('\n').filter(line => line.startsWith('=')).map(line => line.slice(1));
  const ids = patchIds(root, [...theirs, ...candidates]);
  const read = new Map<string, FileChange[]>();
  const changesOf = (sha: string) => read.get(sha) ?? read.set(sha, fileChanges(root, sha)).get(sha)!;
  for (const sha of candidates) {
    const at = theirs.findIndex(other => {
      if (ids.has(sha) && ids.has(other) && ids.get(sha) !== ids.get(other)) return false;
      const mine = changesOf(sha), upstream = changesOf(other);
      return mine.length === upstream.length && mine.every((change, i) => sameResult(root, change, upstream[i]!));
    });
    if (at !== -1) { theirs.splice(at, 1); copies.add(sha); }
  }
  return copies;
}
