/**
 * How gbrain moves a checkout to an incoming commit without losing a local file. Git treats a file that .gitignore covers
 * as expendable and replaces it when the incoming commit holds a file at that path; `--no-overwrite-ignore` makes it
 * refuse instead, as it does for any other local file. A git that does not know the option refuses too.
 */
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { GIT_READ_ENV, literalPathspecs } from '../git-env.ts';
import { sha256 } from '../persistence/digest.ts';
import { atOnce, holdFiles } from '../replace-file.ts';
import { git, gitOk, type GitRun } from './git-run.ts';
import { absGitPath, indexEntries, putEntries, withIndexRetry } from './index-restore.ts';
import { startMove, versions, type Unfinished } from './unfinished-move.ts';

/** Fast-forward to a commit, or refuse. */
export const FAST_FORWARD = ['merge', '--ff-only', '--no-overwrite-ignore'] as const;

/** The files that keep a checkout from moving, relative to its top. */
export interface BlockedFiles {
  /** On this machine only (ignored or never added to Git), at a path the incoming commits also hold with other content. */
  local_only: string[];
  /** In Git, with a change that is not committed (a file deleted here included). */
  edited: string[];
}

/** The incoming commits a checkout does not have, when the oldest of them was committed, and, when that was later, when this checkout was last seen level with its remote (`missing_since`). */
export interface Behind { commits: number; since: string | null; missing_since?: string }

/** The remote branch that the branch checked out here follows, as a full ref; empty when it follows none. */
export const upstreamRef = (root: string): string => git(root, ['rev-parse', '--symbolic-full-name', '@{upstream}']).stdout.trim();
/** Each branch has its own note, which names the remote branch it is about: another branch being level says nothing about this one. */
const levelNote = (root: string) => absGitPath(root, `brain-level/${git(root, ['symbolic-ref', '--quiet', 'HEAD']).stdout.trim()}`);
/** Notes that the branch checked out here had everything its remote had at `at`, when it did. */
export function noteLevel(root: string, at: Date | null): void {
  if (!at || git(root, ['merge-base', '--is-ancestor', '@{upstream}', 'HEAD']).code !== 0) return;
  try { const file = levelNote(root); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, upstreamRef(root)); utimesSync(file, at, at); } catch { /* best-effort: the age is then that of the oldest missing commit */ }
}
function lastLevel(root: string): number {
  try { const file = levelNote(root); return readFileSync(file, 'utf8') === upstreamRef(root) ? statSync(file).mtimeMs : 0; } catch { return 0; } // silent-read-ok: not noted yet, so the age is that of the oldest missing commit
}

export function behindTarget(root: string, target: string): Behind {
  const times = git(root, ['log', '--no-show-signature', '--format=%ct', `HEAD..${target}`]).stdout.split('\n').filter(Boolean).map(Number);
  if (!times.length) return { commits: 0, since: null };
  const oldest = times.reduce((a, b) => Math.min(a, b)) * 1000, level = lastLevel(root);
  return { commits: times.length, since: new Date(oldest).toISOString(), ...(level > oldest ? { missing_since: new Date(level).toISOString() } : {}) };
}

const PATHS_PER_CALL = 200;
const chunks = (paths: string[]) => Array.from({ length: Math.ceil(paths.length / PATHS_PER_CALL) }, (_, i) => paths.slice(i * PATHS_PER_CALL, (i + 1) * PATHS_PER_CALL));
/** What `read` lists for `paths` and under them. Git reads the whole index for each call, so for many paths it is listed once and picked from here. */
function listAt(paths: string[], read: (some: string[]) => string[], pathOf: (line: string) => string): string[] {
  if (paths.length <= PATHS_PER_CALL) return paths.length ? read(paths) : [];
  const wanted = new Set(paths);
  return read([]).filter(line => {
    for (let at = pathOf(line); at; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) if (wanted.has(at)) return true;
    return false;
  });
}
const pathOfEntry = (line: string) => line.slice(line.indexOf('\t') + 1);
const indexAt = (top: string, paths: string[]) => listAt(paths, some => indexEntries(top, some), pathOfEntry);
export const topOf = (root: string) => git(root, ['rev-parse', '--show-toplevel']).stdout.replace(/\r?\n$/, '') || root;
/** Git prints at most 4 KiB of each list, and then cuts it in the middle of a path. */
const CUT_AT = 4_000;
/** The paths git lists, one per tab-indented line, when it refuses to move a checkout, and whether a list was cut. */
function refusedPaths(stderr: string): { paths: string[]; cut: boolean } {
  let cut = false;
  const paths = stderr.split(/^(?=error: )/m).flatMap(list => {
    const lines = [...list.matchAll(/^\t(.+)$/gm)].map(m => m[1]!.replace(/(.)\/$/, '$1'));
    if (!list.startsWith('error: ') || Buffer.byteLength(list.slice(0, list.indexOf('\n', list.lastIndexOf('\n\t') + 1))) < CUT_AT) return lines;
    cut = true;
    return lines.slice(0, -1);
  });
  return { paths: [...new Set(paths)], cut };
}

function trackedAmong(top: string, paths: string[]): Set<string> {
  return new Set(listAt(paths, some => git(top, ['ls-files', '-z', '--', ...literalPathspecs(some)]).stdout.split('\0'), path => path));
}

export interface Entry { mode: string; oid: string }
/** What a commit holds at those of `paths` that are files (or links) in it. */
export function entriesAt(top: string, commit: string, paths: string[], env?: NodeJS.ProcessEnv): Map<string, Entry> {
  const found = new Map<string, Entry>();
  for (const some of chunks(paths)) {
    for (const line of git(top, ['ls-tree', '-z', '--full-tree', commit, '--', ...literalPathspecs(some)], { env }).stdout.split('\0')) {
      const m = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (m) found.set(m[3]!, { mode: m[1]!, oid: m[2]! });
    }
  }
  return found;
}

const isSparse = (root: string) => git(root, ['config', '--type=bool', '--get', 'core.sparseCheckout']).stdout.trim() === 'true';

/** Those of `paths` for which .gitattributes sets `attribute` to something other than `usual`. */
export function withOwn(attribute: string, top: string, paths: string[], usual: string[]): string[] {
  const told = gitOk(top, ['check-attr', '-z', '--stdin', attribute], 'check-attr', { input: paths.map(p => `${p}\0`).join('') }).split('\0');
  return paths.filter((_, i) => !['unspecified', 'unset', ...usual].includes(told[i * 3 + 2]!));
}
/** Those of `paths` that a filter named in .gitattributes changes on the way into Git, Git LFS left out. */
export const ownFilter = (top: string, paths: string[]): string[] => withOwn('filter', top, paths, ['lfs']);

/**
 * Those of `paths` that hold exactly what `target` holds there, as `<mode> <oid>\t<path>` index records. Content counts as
 * Git would store it (line endings applied), because the file itself stays as it is. Every byte has to match in a sparse
 * checkout, which may take the file off the disk. A file with a filter of its own has to be what Git stores or what it
 * would write here: a filter may leave text out of what Git stores, the file would count as unchanged from then on, and the
 * next move would replace it. Git LFS stores the hash of the whole file, so it leaves nothing out.
 */
function sameAsIncoming(top: string, paths: string[], target: string): Map<string, string> {
  const incoming = entriesAt(top, target, paths);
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
  if (!files.length) return same;
  const sparse = isSparse(top), filtered = new Set(sparse ? [] : ownFilter(top, files));
  const byBytes = files.filter(p => filtered.has(p) || /^"|[\r\n]/.test(p)), odd = new Set(byBytes), hashable = files.filter(p => !odd.has(p));
  if (hashable.length) {
    const hashed = git(top, ['hash-object', ...(sparse ? ['--no-filters'] : []), '--stdin-paths'], { input: hashable.map(p => `${p}\n`).join(''), timeoutMs: 120_000 });
    if (hashed.code === 0) hashed.stdout.split('\n').forEach((oid, i) => { if (hashable[i]) keep(hashable[i]!, oid); });
  }
  for (const path of byBytes) if (holdsVersion(top, target, path, sparse)) keep(path, incoming.get(path)!.oid);
  return same;
}

/** Whether the file here is, byte for byte, what `commit` stores for it or (unless `storedOnly`) what Git would write for it. */
export function holdsVersion(top: string, commit: string, path: string, storedOnly = false, env?: NodeJS.ProcessEnv): boolean {
  try {
    const here = readFileSync(join(top, path));
    for (const version of versions(top, commit, path, env)) { if (here.equals(version)) return true; if (storedOnly) return false; }
  } catch { // silent-read-ok: a file that is gone or unreadable is not the same, so the move stops
  }
  return false;
}

/** `ls-files -s` lines by path; a path in a merge conflict has several, so none is kept for it. */
export function stagedAt(top: string, paths: string[]): Map<string, Entry | null> {
  const staged = new Map<string, Entry | null>();
  for (const line of indexAt(top, paths)) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(line);
    if (m) staged.set(m[4]!, m[3] === '0' ? { mode: m[1]!, oid: m[2]! } : null);
  }
  return staged;
}

export const sameEntry = (a: Entry | null | undefined, b: Entry | undefined) => !!a && !!b && a.mode === b.mode && a.oid === b.oid;

/**
 * Those of `paths` where the move has nothing to write and nothing to lose, as index records: the file, in Git or not,
 * holds what `target` holds there, and nothing else is staged for it (a third version, its removal, or files in a folder of
 * that name).
 */
function alreadyIncoming(top: string, paths: string[], target: string): Map<string, string> {
  const same = sameAsIncoming(top, paths, target);
  const held = [...same.keys()];
  if (!held.length) return same;
  const staged = stagedAt(top, held), before = entriesAt(top, 'HEAD', held), incoming = entriesAt(top, target, held);
  const folders = new Set([...staged.keys()].flatMap(p => p.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  for (const path of held) {
    const clean = folders.has(path) ? false : staged.has(path) ? sameEntry(staged.get(path), before.get(path)) || sameEntry(staged.get(path), incoming.get(path)) : !before.has(path);
    if (!clean) same.delete(path);
  }
  return same;
}

/** Those of `paths` that do not keep a checkout from moving to `target`, because they already hold what it holds there. */
export const withIncomingContent = (root: string, paths: string[], target: string): Set<string> => new Set(alreadyIncoming(topOf(root), paths, target).keys());

const isGone = (top: string, path: string) => { try { lstatSync(join(top, path)); return false; } catch { return true; } };

/** Sorts files that are in the way of a move to `target`, leaving out those that already hold the incoming content (all of them stay named when nothing else is in the way). */
function sortBlocked(top: string, paths: string[], target: string): BlockedFiles {
  const same = alreadyIncoming(top, paths, target);
  const differing = paths.filter(p => !same.has(p)), named = differing.length ? differing : paths;
  const tracked = trackedAmong(top, named), before = entriesAt(top, 'HEAD', named);
  const inGit = (p: string) => tracked.has(p) || (before.has(p) && isGone(top, p));
  return { local_only: named.filter(p => !inGit(p)), edited: named.filter(inGit) };
}

/** Every file a move to `target` has to get past, read without trying the move: what git refuses over, the ignored files gbrain keeps, and the files deleted here (`deletionsUndone`). Those that already hold the incoming content are included. */
function inTheWay(top: string, target: string, timeoutMs = 60_000): string[] {
  const list = (...args: string[]) => gitOk(top, [...args, '-z', '--no-renames'], args[0]!, { env: GIT_READ_ENV, timeoutMs }).split('\0').filter(Boolean);
  const status = list('diff', '--name-status', 'HEAD', target);
  const base = git(top, ['merge-base', 'HEAD', target]).stdout.trim();
  const theirs = base ? new Set(list('diff', '--name-only', base, target)) : null; // what only a commit made here changed is not incoming
  const change = new Map(status.flatMap((s, i) => i % 2 || (theirs && !theirs.has(status[i + 1]!)) ? [] : [[status[i + 1]!, s] as const]));
  const dirty = [...new Set([...list('diff', '--name-only', '--ignore-submodules=all', 'HEAD'), ...list('diff', '--cached', '--name-only', 'HEAD')])].filter(p => change.has(p));
  const staged = stagedAt(top, dirty), before = entriesAt(top, 'HEAD', dirty), incoming = entriesAt(top, target, dirty);
  const edited = dirty.filter(p => staged.has(p) ? !sameEntry(staged.get(p), incoming.get(p)) && (incoming.has(p) || !isGone(top, p) || !sameEntry(staged.get(p), before.get(p))) : incoming.has(p) && isGone(top, p));
  return [...new Set([...edited, ...stagedUnderneath(top, target), ...untrackedAt(top, [...change.keys()].filter(p => !staged.has(p) && (change.get(p) === 'A' || dirty.includes(p))))])];
}

/** The files named by a refused move to `target`, or null when git refused for another reason. */
export function blockedFiles(root: string, stderr: string, target: string): BlockedFiles | null {
  const { paths, cut } = refusedPaths(stderr);
  if (!paths.length) return null;
  const top = topOf(root);
  return sortBlocked(top, cut ? [...new Set([...paths, ...inTheWay(top, target)])] : paths, target);
}

/** The files that would keep the checkout from moving to `target`, read without trying the move; null when nothing would. */
export function wouldBlock(root: string, target: string, timeoutMs?: number): BlockedFiles | null {
  const top = topOf(root), paths = inTheWay(top, target, timeoutMs), same = alreadyIncoming(top, paths, target);
  const differing = paths.filter(p => !same.has(p));
  return differing.length ? sortBlocked(top, differing, target) : null;
}

/**
 * A fast-forward brings a file back that was deleted here without `git add`, when the remote changed it. That undoes what
 * somebody did, so such a file is in the way like any other local change: all files in the way then, or null when the move undoes no deletion. `cut`: files that are missing because an earlier move stopped.
 */
export function deletionsUndone(root: string, target: string, cut: string[]): BlockedFiles | null {
  const top = topOf(root), gone = gitOk(top, ['diff-files', '--name-only', '--diff-filter=D', '-z'], 'diff-files', { env: GIT_READ_ENV }).split('\0').filter(p => p && !cut.includes(p));
  if (!gone.length) return null;
  const incoming = entriesAt(top, target, gone), before = entriesAt(top, 'HEAD', gone);
  return gone.some(p => incoming.has(p) && !sameEntry(before.get(p), incoming.get(p))) ? wouldBlock(root, target) : null;
}

/** Sets the permissions of a file (never of what a link points to) to `to` of what they are; null when it can't or `to` is null. Returns what they were. */
function setMode(file: string, to: (now: number) => number | null): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const now = fstatSync(fd).mode & 0o7777, mode = to(now);
    if (mode === null) return null;
    fchmodSync(fd, mode);
    return now;
  } catch { // silent-read-ok: the bit then shows as a local change, as git shows it
    return null;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Gives a file whose content came in already the executable bit the incoming commit sets, unless the bit itself was changed here. Returns the undo. */
function adoptModes(top: string, records: Map<string, string>, before: Map<string, Entry>): () => void {
  const undo: Array<() => void> = [];
  for (const [path, record] of records) {
    const mode = record.slice(0, 6), was = before.get(path)?.mode, file = join(top, path);
    if (!was || was === mode || mode === '120000' || was === '120000') continue;
    const old = setMode(file, now => ((now & 0o100) !== 0) !== (was === '100755') ? null : mode === '100755' ? now | ((now & 0o444) >> 2) : now & ~0o111);
    if (old !== null) undo.push(() => { setMode(file, () => old); });
  }
  return () => undo.forEach(back => back());
}

/**
 * Git refuses a file that differs from the checkout's own commit, or that it does not track, even when the file already
 * holds the incoming content. When that is all that blocks the move, put those files in the index as the incoming commit
 * has them, so the move has nothing left to write there. An edit made meanwhile stays an edit: git keeps a file whose index
 * entry is the incoming one. Returns the undo, or null when something else blocks.
 */
export function adoptSameContent(root: string, stderr: string, target: string): (() => void) | null {
  const refused = refusedPaths(stderr);
  if (!refused.paths.length) return null;
  const top = topOf(root);
  const same = alreadyIncoming(top, refused.cut ? [...new Set([...refused.paths, ...inTheWay(top, target)])] : refused.paths, target);
  if (refused.paths.some(p => !same.has(p))) return null;
  const paths = [...same.keys()];
  const staged = indexAt(top, paths), had = new Set(staged.map(line => line.slice(line.indexOf('\t') + 1)));
  const flagged = listAt(paths, some => git(top, ['ls-files', '-v', '-z', '--', ...literalPathspecs(some)]).stdout.split('\0').filter(Boolean), line => line.slice(2));
  const none = `0 ${'0'.repeat([...same.values()][0]!.split(/[ \t]/)[1]!.length)}`;
  const entries = () => putEntries(top, [...paths.filter(p => !had.has(p)).map(p => `${none}\t${p}`), ...staged], flagged);
  if (withIndexRetry(top, ['update-index', '--add', '-z', '--index-info'], 'checkout advance', undefined, [...same.values()].map(r => `${r}\0`).join('')).code !== 0) { entries(); return null; }
  try { putEntries(top, [], flagged); } catch (error) { entries(); throw error; }
  const modes = adoptModes(top, same, entriesAt(top, 'HEAD', paths));
  return () => { modes(); entries(); };
}

/**
 * Files staged here that differ from HEAD, where the move puts a file or link in place of a folder they are in, or a folder
 * in place of the file. Git clears the way there without a word, and what was staged is then in no file and no commit.
 */
export function stagedUnderneath(root: string, target: string): string[] {
  const top = topOf(root), list = (...args: string[]) => gitOk(top, ['diff', '--name-only', '-z', '--no-renames', ...args], 'diff', { env: GIT_READ_ENV }).split('\0').filter(Boolean);
  const born = git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).code === 0, from = born ? 'HEAD' : gitOk(top, ['hash-object', '-t', 'tree', '--stdin'], 'hash-object', { input: '' }).trim();
  const staged = list('--cached', '--diff-filter=d', from);
  if (!staged.length) return [];
  const above = (p: string) => p.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
  const added = list('--diff-filter=A', from, target), files = new Set(added), folders = new Set(added.flatMap(above));
  return staged.filter(p => folders.has(p) || above(p).some(at => files.has(at)));
}

/** What git would have printed to refuse a move to `target` that it makes although a local file is lost by it; null when the move loses nothing. */
export function moveRefusal(root: string, target: string): string | null {
  const staged = stagedUnderneath(root, target);
  return staged.length ? `These staged files would be lost:\n${staged.map(p => `\t${p}\n`).join('')}` : sparseRefusal(root, target);
}

/**
 * In a sparse checkout git checks no local file, ignored or not, before it writes an added one there, whatever the options
 * say. So gbrain looks first: what git would have printed to refuse, or null when the move loses nothing.
 */
function sparseRefusal(root: string, target: string): string | null {
  if (!isSparse(root)) return null;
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
  const kept = moveRefusal(root, target);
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
export function occupiedAt(root: string, path: string): string | null {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const at = parts.slice(0, i).join('/');
    try { if (i === parts.length || !lstatSync(join(root, at)).isDirectory()) { lstatSync(join(root, at)); return at; } } catch { return null; }
  }
  return null;
}

const isFolder = (file: string) => { try { return lstatSync(file).isDirectory(); } catch { return false; } };
/** What this machine has at `added` (paths the checkout's HEAD does not hold) that Git does not track; a folder only when it holds such a file. */
function untrackedAt(top: string, added: string[]): string[] {
  const present = [...new Set(added.flatMap(p => occupiedAt(top, p) ?? []))];
  if (!present.length) return [];
  const tracked = trackedAmong(top, present);
  const empty = (p: string) => { const own = git(top, ['ls-files', '--others', '-z', '--', ...literalPathspecs([p])]); return own.code === 0 && !own.stdout; };
  return present.filter(p => !tracked.has(p) && !(isFolder(join(top, p)) && empty(p)));
}

/** Those of `added` (paths `target` holds and the checkout's HEAD does not) where a local file with other content is. */
export function localOnlyAt(root: string, added: string[], target: string): string[] {
  const local = untrackedAt(root, added), same = sameAsIncoming(root, local, target);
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
  const ends = files.length > 3 ? `all ${files.length} are dealt with` : [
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
