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
const DIFF_TREE = ['diff-tree', '-r', '-z', '--root', '--no-renames', '--no-abbrev'];

/** The changed files in `diff-tree -z` output, by the commit that heads them ('' when none does). */
function parseChanges(output: string): Map<string, FileChange[]> {
  const changes = new Map<string, FileChange[]>(), fields = output.split('\0').filter(Boolean);
  for (let i = 0, sha = ''; i < fields.length; i++) {
    if (!fields[i]!.startsWith(':')) { sha = fields[i]!; continue; }
    const [oldMode, newMode, oldBlob, newBlob] = fields[i]!.slice(1).split(' ') as [string, string, string, string];
    changes.set(sha, [...changes.get(sha) ?? [], { path: fields[++i]!, oldMode, newMode, oldBlob, newBlob }]);
  }
  return changes;
}

export const filesBetween = (root: string, from: string, to: string): FileChange[] => parseChanges(gitOk(root, [...DIFF_TREE, from, to], 'diff-tree')).get('') ?? [];

/** The value after the change `from` -> `to` is made to `at`; null when `at` was changed another way. */
const changed = (from: string, to: string, at: string): string | null => at === from ? to : from === to || at === to ? at : null;

/** The blob that `change` makes of `at`, another version of its file; 'conflict' when the two overlap, null when it isn't text on every side. */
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
    if (files.some(file => file === null)) return null;
    const merged = git(root, ['merge-file', '--quiet', ...files as string[]]).code;
    return merged === 0 ? gitOk(root, ['hash-object', '--no-filters', '--', files[0]!], 'hash-object') : merged > 0 && merged < 128 ? 'conflict' : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * Files where replaying `commit` onto `onto` gave `result` without a conflict, but making the change by itself gives another file
 * or a conflict. In a file whose parts are all alike, headings included, `git merge-tree` can take an edit for the same one in
 * another part and drop it. A file with a merge driver other than text (`merge=union`) is merged as the owner asked.
 */
export function uncertainFiles(root: string, commit: string, parent: string, onto: string, result: string): string[] {
  const at = new Map(filesBetween(root, parent, onto).map(c => [c.path, c.newBlob])), after = new Map(filesBetween(root, onto, result).map(c => [c.path, c.newBlob]));
  return filesBetween(root, parent, commit).filter(change => {
    const theirs = at.get(change.path), blob = theirs === undefined ? null : madeTo(root, change, theirs);
    return blob !== null && blob !== (after.get(change.path) ?? theirs)
      && ['unspecified', 'set', 'text'].includes(git(root, ['check-attr', '-z', 'merge', '--', change.path]).stdout.split('\0')[2]!);
  }).map(change => change.path);
}

/** `fresh`: committed the second it was written, so not taken over from elsewhere. */
interface Commit { sha: string; parent: string; author: string; fresh: boolean; message: string; files: FileChange[] }

function readCommits(root: string, shas: string[]): Commit[] {
  const input = shas.map(sha => `${sha}\n`).join('');
  const files = parseChanges(gitOk(root, [...DIFF_TREE, '--stdin'], 'diff-tree', { input }));
  const fields = gitOk(root, ['log', '--no-walk=unsorted', '--stdin', '-z', '--format=%H%x00%P%x00%an <%ae> %at%x00%ct%x00%B'], 'log', { input }).split('\0');
  return shas.map((sha, i) => {
    const [parent, author, committed, message] = fields.slice(5 * i + 1, 5 * i + 5) as [string, string, string, string];
    return { sha, parent, author, fresh: author.endsWith(` ${committed}`), message: message.trimEnd(), files: files.get(sha) ?? [] };
  });
}

export interface RemoteCopies {
  /** Local commits the remote holds a copy of. */
  copies: Set<string>;
  /** Local commits that may be copies: only what a merge with and without them agrees on is certain. */
  unclear: Set<string>;
  /** Files changed by either. */
  paths: Set<string>;
}

/**
 * Sorts `candidates`, the local commits Git marks as on the remote, oldest first. One remote commit stands for one local commit: a page
 * closed, reopened and closed again here holds the same change twice, and leaving both out would publish it open.
 *
 * A cherry-pick or rebase keeps the author, the author date and the message, and `cherry-pick -x` names the local commit: such a remote
 * commit is a copy if making the local change there gives that commit. Any other commit is a copy when it took the same files from the
 * same content to the same content, in the order of the commits that change those files. It isn't one when the local change made there
 * clearly gives something else. The rest is unclear, and so is an edit made more than once here that the remote took over and no longer has. `replayed` gives the tree of `commit` made onto another commit, null on a conflict.
 */
export function copiesOnRemote(root: string, local: string, remote: string, candidates: string[], replayed: (onto: string, commit: string, parent: string) => string | null): RemoteCopies {
  const found: RemoteCopies = { copies: new Set(), unclear: new Set(), paths: new Set() };
  if (!candidates.length) return found;
  const marked = gitOk(root, ['rev-list', '--reverse', '--topo-order', '--cherry-mark', '--left-only', '--no-merges', `${remote}...${local}`], 'rev-list')
    .split('\n').filter(line => line.startsWith('=')).map(line => line.slice(1));
  if (!marked.length) return found;
  const mine = readCommits(root, candidates), theirs = readCommits(root, marked);
  const partner = new Map<number, number>(), taken = new Set<number>();
  const match = (kind: 'copies' | 'unclear', i: number, j: number) => {
    partner.set(i, j); taken.add(j); found[kind].add(mine[i]!.sha);
    for (const file of mine[i]!.files) found.paths.add(file.path);
  };
  const pairs = (fits: (a: Commit, b: Commit) => boolean): [number, number][] => mine.flatMap((a, i) => partner.has(i) ? []
    : theirs.flatMap((b, j): [number, number][] => a.files.length === b.files.length && a.files.every((file, k) => file.path === b.files[k]!.path) && fits(a, b) ? [[i, j]] : []));
  const free = ([i, j]: [number, number]) => !partner.has(i) && !taken.has(j);
  /** For each file, the blob the local change gives there: the remote's own, another one, or none that is certain. */
  const results = (a: Commit, b: Commit) => a.files.map((file, k) => {
    const other = b.files[k]!, mode = changed(file.oldMode, file.newMode, other.oldMode), blob = madeTo(root, file, other.oldBlob);
    return blob === null || blob === 'conflict' ? 'unclear' : mode === other.newMode && blob === other.newBlob ? 'same' : 'other';
  });
  const gives = (a: Commit, b: Commit) => results(a, b).every(result => result === 'same')
    || (a.parent !== '' && b.parent !== '' && replayed(b.parent, a.sha, a.parent) === gitOk(root, ['rev-parse', `${b.sha}^{tree}`], 'rev-parse tree'));

  const names = (b: Commit, a: Commit) => b.message.includes(`(cherry picked from commit ${a.sha})`);
  const named = pairs((a, b) => names(b, a) || (a.author === b.author && !b.fresh && `${b.message}
`.startsWith(`${a.message}
`) && !mine.some(other => names(b, other))));
  const sure = named.filter(([i, j]) => gives(mine[i]!, theirs[j]!));
  for (const [i, j] of sure) if (sure.filter(pair => pair[1] === j).length === 1 && free([i, j])) match('copies', i, j);
  for (const [i, j] of named.filter(free)) if (!partner.has(i)) match('unclear', i, j);
  const crosses = (i: number, j: number) => [...partner].some(([a, b]) => (a < i) !== (b < j) && mine[a]!.files.some(file => mine[i]!.files.some(other => other.path === file.path)));
  const exact = (a: Commit, b: Commit) => a.files.every((file, k) => (['oldMode', 'newMode', 'oldBlob', 'newBlob'] as const).every(key => file[key] === b.files[k]![key]));
  /** Whether the remote's files still have the change, so it wasn't reverted since. */
  const stands = (b: Commit) => {
    const since = new Map(filesBetween(root, b.sha, remote).map(file => [file.path, file]));
    return b.files.every(file => { const now = since.get(file.path); return !now || (now.oldMode === now.newMode && madeTo(root, file, now.newBlob) === now.newBlob); });
  };
  const possible = pairs((a, b) => !results(a, b).includes('other'));
  for (const j of new Set(possible.map(pair => pair[1]))) {
    const fits = possible.filter(pair => pair[1] === j && !partner.has(pair[0]));
    const same = fits.find(([i]) => exact(mine[i]!, theirs[j]!) && !crosses(i, j)), one = same ?? fits[0];
    if (fits.length + Number(taken.has(j)) < 2 || stands(theirs[j]!)) { if (one && !taken.has(j)) match(same ? 'copies' : 'unclear', ...one); }
    else for (const pair of fits) match('unclear', ...pair);
  }
  return found;
}
