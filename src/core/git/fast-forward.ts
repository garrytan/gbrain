/**
 * How gbrain moves a checkout to an incoming commit without losing a local file. Git treats a file that .gitignore covers
 * as expendable and replaces it when the incoming commit holds a file at that path; `--no-overwrite-ignore` makes it
 * refuse instead, as it does for any other local file. A git that does not know the option refuses too.
 */
import { lstatSync, readlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { literalPathspecs } from '../git-env.ts';
import { sha256 } from '../persistence/digest.ts';
import { atOnce, holdFiles } from '../replace-file.ts';
import { git, type GitRun } from './git-run.ts';
import { withIndexRetry } from './index-restore.ts';
import { startMove, type Unfinished } from './unfinished-move.ts';

/** Fast-forward to a commit, or refuse. */
export const FAST_FORWARD = ['merge', '--ff-only', '--no-overwrite-ignore'] as const;

/** The files that keep a checkout from moving, relative to its top. */
export interface BlockedFiles {
  /** On this machine only (ignored or never added to Git), at a path the incoming commits also hold with other content. */
  local_only: string[];
  /** In Git, with a change that is not committed. */
  edited: string[];
}

/** The incoming commits a checkout does not have, and when the oldest of them was committed. */
export interface Behind { commits: number; since: string | null }

export function behindTarget(root: string, target: string): Behind {
  const times = git(root, ['log', '--format=%ct', `HEAD..${target}`]).stdout.split('\n').filter(Boolean).map(Number);
  return { commits: times.length, since: times.length ? new Date(times.reduce((a, b) => Math.min(a, b)) * 1000).toISOString() : null };
}

const PATHS_PER_CALL = 200;
const chunks = (paths: string[]) => Array.from({ length: Math.ceil(paths.length / PATHS_PER_CALL) }, (_, i) => paths.slice(i * PATHS_PER_CALL, (i + 1) * PATHS_PER_CALL));
const topOf = (root: string) => git(root, ['rev-parse', '--show-toplevel']).stdout.replace(/\r?\n$/, '') || root;
/** The paths git lists, one per tab-indented line, when it refuses to move a checkout. */
const refusedPaths = (stderr: string) => [...new Set([...stderr.matchAll(/^\t(.+)$/gm)].map(m => m[1]!.replace(/(.)\/$/, '$1')))];

function trackedAmong(top: string, paths: string[]): Set<string> {
  return new Set(chunks(paths).flatMap(some => git(top, ['ls-files', '-z', '--', ...literalPathspecs(some)]).stdout.split('\0')));
}

/** Those of `paths` that hold exactly what `target` holds there, as `<mode> <oid>\t<path>` index records. */
function sameAsIncoming(top: string, paths: string[], target: string): Map<string, string> {
  const incoming = new Map<string, { mode: string; oid: string }>();
  for (const some of chunks(paths)) {
    for (const line of git(top, ['ls-tree', '-z', '--full-tree', target, '--', ...some]).stdout.split('\0')) {
      const m = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (m) incoming.set(m[3]!, { mode: m[1]!, oid: m[2]! });
    }
  }
  const same = new Map<string, string>();
  const files: string[] = [];
  const keep = (path: string, oid: string) => { const at = incoming.get(path)!; if (at.oid === oid.trim()) same.set(path, `${at.mode} ${at.oid}\t${path}`); };
  for (const [path, { mode }] of incoming) {
    try {
      const st = lstatSync(join(top, path));
      if (st.isSymbolicLink() && mode === '120000') keep(path, git(top, ['hash-object', '--stdin'], { input: readlinkSync(join(top, path)) }).stdout);
      else if (st.isFile() && mode !== '120000') files.push(path);
    } catch { // silent-read-ok: a file that is gone or unreadable is not the same, so the move stops
    }
  }
  if (files.length) {
    const hashed = git(top, ['hash-object', '--stdin-paths'], { input: files.map(p => `${p}\n`).join(''), timeoutMs: 120_000 });
    if (hashed.code === 0) hashed.stdout.split('\n').forEach((oid, i) => { if (files[i]) keep(files[i]!, oid); });
  }
  return same;
}

/** The files named by a refused move to `target`, or null when git refused for another reason. */
export function blockedFiles(root: string, stderr: string, target: string): BlockedFiles | null {
  const paths = refusedPaths(stderr);
  if (!paths.length) return null;
  const top = topOf(root);
  const tracked = trackedAmong(top, paths);
  const local = paths.filter(p => !tracked.has(p));
  const same = sameAsIncoming(top, local, target);
  const differing = local.filter(p => !same.has(p));
  const edited = paths.filter(p => tracked.has(p));
  return differing.length || edited.length ? { local_only: differing, edited } : { local_only: local, edited };
}

/**
 * Git refuses an untracked or ignored file even when it already holds the incoming content. When that is all that blocks
 * the move, put those files in the index as the incoming commit has them, so the move has nothing left to write there.
 * Returns the undo, or null when something else blocks.
 */
export function adoptSameContent(root: string, stderr: string, target: string): (() => void) | null {
  const paths = refusedPaths(stderr);
  if (!paths.length) return null;
  const top = topOf(root);
  const tracked = trackedAmong(top, paths);
  if (paths.some(p => tracked.has(p))) return null;
  const same = sameAsIncoming(top, paths, target);
  if (same.size !== paths.length) return null;
  const undo = () => { withIndexRetry(top, ['update-index', '--force-remove', '-z', '--stdin'], 'checkout advance', undefined, paths.map(p => `${p}\0`).join('')); };
  if (withIndexRetry(top, ['update-index', '--add', '-z', '--index-info'], 'checkout advance', undefined, [...same.values()].map(r => `${r}\0`).join('')).code !== 0) { undo(); return null; }
  return undo;
}

/**
 * In a sparse checkout git checks no local file, ignored or not, before it writes an added one there, whatever the options
 * say. So gbrain looks first: what git would have printed to refuse, or null when the move loses nothing.
 */
export function sparseRefusal(root: string, target: string): string | null {
  if (git(root, ['config', '--type=bool', '--get', 'core.sparseCheckout']).stdout.trim() !== 'true') return null;
  const top = topOf(root);
  const added = git(top, ['diff', '--name-only', '--diff-filter=A', '-z', '--no-renames', 'HEAD', target]);
  if (added.code !== 0) return added.stderr || 'git diff failed';
  const local = localOnlyAt(top, added.stdout.split('\0').filter(Boolean), target);
  return local.length ? `These local files would be overwritten:\n${local.map(p => `\t${p}\n`).join('')}` : null;
}

/** Before a move to `target`: keeps the pages it replaces or removes until nobody writes into them any more (replace-file.ts). Run the result after the move. */
export function* holdMovedPages(root: string, target: string): Generator<void, () => Generator<void, void>> {
  const changed = git(root, ['diff', '--name-only', '--diff-filter=MDT', '-z', '--no-renames', 'HEAD', target]).stdout.split('\0').filter(path => /\.mdx?$/i.test(path));
  if (!changed.length) return function* () {};
  const top = topOf(root), commit = git(root, ['rev-parse', `${target}^{commit}`]).stdout.trim();
  const done = yield* holdFiles(changed.map(path => join(top, path)));
  return () => done(path => {
    const written = git(top, ['cat-file', '--filters', `${commit}:${relative(top, path).split(sep).join('/')}`]);
    return written.code === 0 ? sha256(written.stdout) : null;
  });
}

/**
 * Run a move to `target`; when only files with the incoming content block it, run it once more over them. A move that
 * stops part-way leaves the checkout as it was, and `unfinished` says so. `holdsPages` false: a checkout of gbrain itself,
 * not of a brain: nothing there is a person's text, and nothing is put back.
 */
export function moveKeepingLocalFiles(root: string, target: string, move: () => GitRun, holdsPages = true): GitRun & { unfinished?: Unfinished } {
  const kept = sparseRefusal(root, target);
  if (kept) return { code: 1, stdout: '', stderr: kept };
  const settle = holdsPages ? startMove(root, target) : () => null;
  const done = holdsPages ? atOnce(holdMovedPages(root, target)) : null;
  let moved: GitRun | undefined;
  let unfinished: Unfinished | null = null;
  try { moved = moveOver(root, target, move); } finally { try { unfinished = settle(); } finally { if (done) atOnce(done()); } }
  return unfinished ? { ...moved, unfinished } : moved;
}
function moveOver(root: string, target: string, move: () => GitRun): GitRun {
  const first = move();
  const undo = first.code === 0 ? null : adoptSameContent(root, first.stderr, target);
  if (!undo) return first;
  const second = move();
  if (second.code !== 0) undo();
  return second;
}

/** What stands on this machine where `path` would be written: the path itself, or a file or link in place of one of its folders. */
function occupiedAt(root: string, path: string): string | null {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/');
    try { if (i === parts.length || !lstatSync(join(root, at)).isDirectory()) { lstatSync(join(root, at)); return at; } } catch { return null; }
  }
  return null;
}

/** Those of `added` (paths `target` holds and the checkout's HEAD does not) where a local file with other content is. */
export function localOnlyAt(root: string, added: string[], target: string): string[] {
  const present = [...new Set(added.flatMap(p => occupiedAt(root, p) ?? []))];
  if (!present.length) return [];
  const tracked = trackedAmong(root, present);
  const local = present.filter(p => !tracked.has(p));
  const same = sameAsIncoming(root, local, target);
  return local.filter(p => !same.has(p));
}

/** Every path, for a message: the first 20 by name. */
export const nameFiles = (paths: string[]): string => `${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ` and ${paths.length - 20} more` : ''}`;

/** What blocks the move, as one clause that fits after "not advanced: ". */
export function blockedReason(b: BlockedFiles): string {
  return [
    ...(b.local_only.length ? [`the incoming commits hold ${b.local_only.length === 1 ? 'a file' : 'files'} where this machine has its own, which Git does not track: ${nameFiles(b.local_only)}; nothing was overwritten`] : []),
    ...(b.edited.length ? [`local edits in ${nameFiles(b.edited)} block the fast-forward`] : []),
  ].join('; ');
}

/** That the checkout stays where it is, how far behind that is, and what ends it. */
export function staysBehind(b: BlockedFiles, behind: Behind): string {
  const files = [...b.local_only, ...b.edited];
  const ends = [
    ...(b.local_only.length ? [`${nameFiles(b.local_only)} ${b.local_only.length === 1 ? 'is' : 'are'} moved or renamed`] : []),
    ...(b.edited.length ? [`the local edits in ${nameFiles(b.edited)} are committed or put back`] : []),
  ].join(' and ');
  return `This checkout is ${behind.commits} commit${behind.commits === 1 ? '' : 's'} behind${behind.since ? ` (the oldest is from ${behind.since})` : ''}. It stays behind, and later pushes and pulls stop at the same ${files.length === 1 ? 'file' : 'files'}, until ${ends}.`;
}

/** What the person does about it, as full sentences. */
export function blockedNextStep(b: BlockedFiles): string {
  return [
    ...(b.local_only.length ? [`Move or rename ${nameFiles(b.local_only)} (or delete ${b.local_only.length === 1 ? 'it' : 'them'} if you do not need ${b.local_only.length === 1 ? 'it' : 'them'}); the incoming ${b.local_only.length === 1 ? 'file' : 'files'} then ${b.local_only.length === 1 ? 'takes' : 'take'} that path.`] : []),
    ...(b.edited.length ? [`Commit or put back the local edits in ${nameFiles(b.edited)}.`] : []),
  ].join(' ');
}
