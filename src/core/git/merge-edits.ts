/**
 * Brings a checkout past local edits that merge with the incoming version (#15140). The edit stays what it was: a change on
 * disk that nobody has committed, now on top of the new version. Before any file is touched, all of them are kept as they
 * are in a commit under MERGED_BACKUP_PREFIX. A stop halfway loses nothing: the files then hold both sides already, and the
 * next run finds them merging again.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { literalPathspecs } from '../git-env.ts';
import { OperationError } from '../ops/contract.ts';
import { sha256 } from '../persistence/digest.ts';
import { writePageFileDirect } from '../replace-file.ts';
import { entriesAt, sameEntry, stagedAt, topOf, withOwn, type Entry } from './fast-forward.ts';
import { git, gitOk, type GitRun } from './git-run.ts';
import { putEntries } from './index-restore.ts';
import { mergeTrees } from './merge-trees.ts';

/** Kept for BACKUP_KEEP_DAYS, as the other refs under refs/gbrain/backup/ (redact-finish.ts). */
export const MERGED_BACKUP_PREFIX = 'refs/gbrain/backup/merged-';
/** A file somebody saved this recently may be open in front of them, so it waits for a later run, unless `busyToo`. */
const STILL_MS = 2 * 60_000;

export interface MergedEdits { files: string[]; /** The ref of a commit that holds these files as they were. */ backup: string }

interface Plan {
  /** HEAD with the files as they are on disk. */
  edits: string;
  /** Files where both sides changed the same lines. */
  conflicts: Set<string>;
  /** What gbrain can write itself: what is on disk now and what it becomes. */
  files: Map<string, { was: Buffer; now: Buffer; /** What `now` is in Git. */ merged: Entry; staged: Entry }>;
}

/**
 * Merges what is on disk at `paths` with `target`, without touching the checkout. A file is left out of `files` when it
 * conflicts or when writing it would change more than its lines: a changed mode, a second name (hard link), a mark that
 * hides it from git status, another version staged, a merge driver of its own (it may drop a side), or a file Git itself would write differently. `objects` names another object store.
 */
export function planMerge(top: string, paths: string[], target: string, objects: NodeJS.ProcessEnv = {}): Plan {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-merge-'));
  try {
    const env = { ...objects, GIT_INDEX_FILE: join(dir, 'index') };
    const list = (some: string[]) => some.map(p => `${p}\0`).join('');
    /** The files of a tree as Git writes them to disk. */
    const written = (name: string, tree: string) => {
      const at = join(dir, name);
      mkdirSync(at);
      gitOk(top, ['read-tree', tree], 'read-tree', { env });
      gitOk(top, ['checkout-index', '-z', '--stdin', `--prefix=${at}/`], 'checkout-index', { env, input: list(paths) });
      return (path: string) => readFileSync(join(at, path));
    };
    gitOk(top, ['read-tree', 'HEAD'], 'read-tree', { env });
    gitOk(top, ['update-index', '--add', '--remove', '-z', '--stdin'], 'update-index', { env, input: list(paths) });
    const edits = gitOk(top, ['-c', 'user.name=gbrain', '-c', 'user.email=gbrain@localhost', 'commit-tree', '--no-gpg-sign', gitOk(top, ['write-tree', '--missing-ok'], 'write-tree', { env }), '-p', 'HEAD', '-m', 'Local edits, as they were before gbrain merged them'], 'commit-tree', { env });
    const merged = mergeTrees(top, edits, target, undefined, objects), plan: Plan = { edits, conflicts: new Set(merged.conflicts), files: new Map() };
    const free = paths.filter(p => !plan.conflicts.has(p));
    if (!free.length || !merged.tree) return plan;
    // A driver of the user's own may drop a side without calling it a conflict.
    if (git(top, ['config', '--get-regexp', '^merge\\.(default|(text|union|binary)\\.driver)$']).code !== 1) return plan;
    const changed = (a: string, b: string) => gitOk(top, ['diff', '--name-only', '-z', '--no-renames', a, b], 'diff', { env: objects }).split('\0').filter(Boolean);
    // Attributes decide how a file is written, so a change of them leaves nothing to compare with; a rename would put an edit at another path.
    if ([...changed('HEAD', edits), ...changed('HEAD', target)].some(p => /(^|\/)\.gitattributes$/.test(p))) return plan;
    if (changed(target, merged.tree).some(p => !paths.includes(p))) return plan;
    const was = written('was', edits), now = written('now', merged.tree);
    const sides = [entriesAt(top, 'HEAD', free), entriesAt(top, target, free), entriesAt(top, edits, free, objects), entriesAt(top, merged.tree, free, objects)] as const;
    const driven = new Set(withOwn('merge', top, free, ['set', 'text', 'union', 'binary']));
    const staged = stagedAt(top, free), marks = new Map(gitOk(top, ['ls-files', '-v', '-z', '--', ...literalPathspecs(free)], 'ls-files').split('\0').map(line => [line.slice(2), line[0]]));
    for (const path of free) {
      const [head, incoming, mine, result] = sides.map(side => side.get(path));
      if (!head || !incoming || !mine || !result || marks.get(path) !== 'H' || driven.has(path)) continue;
      if (![incoming, mine, result].every(e => e.mode === head.mode) || !['100644', '100755'].includes(head.mode)) continue;
      const index = staged.get(path);
      if (!index || !sameEntry(index, head) && !sameEntry(index, mine)) continue;
      try {
        const at = join(top, path), st = lstatSync(at), content = readFileSync(at);
        if (st.isFile() && st.nlink === 1 && content.equals(was(path))) plan.files.set(path, { was: content, now: now(path), merged: result, staged: index });
      } catch { // silent-read-ok: a file that is gone or unreadable is not merged, and is named as in the way
      }
    }
    return plan;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Merges the local edits at `paths` with `target` on disk and then runs `move`, which has nothing left to write there. All
 * or nothing: null, with every file and index entry as before, when one file can't be merged, was saved just now (see
 * STILL_MS), or the move does not go through. The caller holds the commit lock.
 */
export function moveOverEdits(root: string, target: string, paths: string[], move: () => GitRun, busyToo = false): MergedEdits | null {
  const top = topOf(root), at = (path: string) => join(top, path);
  if (!busyToo && paths.some(p => Date.now() - (lstatSync(at(p), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < STILL_MS)) return null;
  const { edits, files } = planMerge(top, paths, target);
  if (paths.some(p => !files.has(p))) return null;
  const backup = `${MERGED_BACKUP_PREFIX}${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${edits.slice(0, 12)}`;
  gitOk(top, ['update-ref', backup, edits], 'update-ref');
  const head = entriesAt(top, 'HEAD', paths), incoming = entriesAt(top, target, paths), entry = (path: string, of: Entry) => `${of.mode} ${of.oid}\t${path}`;
  const done: string[] = [];
  let indexed = false;
  const holds = (path: string, content: Buffer) => { try { return readFileSync(at(path)).equals(content); } catch { return false; } }; // silent-read-ok: a file that is gone or unreadable does not hold it, so nothing is written over it
  // The index goes back first: should Git keep it locked, the files hold both sides and the next run goes on from there.
  const undo = () => {
    if (indexed) putEntries(top, paths.map(p => entry(p, files.get(p)!.staged)), []);
    const kept = done.filter(path => {
      const { was, now } = files.get(path)!;
      if (!holds(path, now)) return true;
      writePageFileDirect(at(path), was, sha256(now));
      return false;
    });
    if (!kept.length) git(top, ['update-ref', '-d', backup, edits]);
    return null;
  };
  /** Git moves the files first and the branch last, so once HEAD is there the move is through, whatever came after it. */
  const isThere = () => gitOk(top, ['rev-parse', 'HEAD'], 'rev-parse') === gitOk(top, ['rev-parse', `${target}^{commit}`], 'rev-parse');
  try {
    for (const [path, { was, now }] of files) {
      if (!holds(path, was)) return undo();
      writePageFileDirect(at(path), now, sha256(was));
      done.push(path);
    }
    const index = stagedAt(top, paths);
    if (paths.some(p => !sameEntry(index.get(p), files.get(p)!.staged))) return undo();
    indexed = true;
    putEntries(top, paths.map(p => entry(p, incoming.get(p)!)), []);
    if (move().code !== 0 && !isThere()) return undo();
  } catch (error) {
    if (!indexed || !isThere()) {
      undo();
      if (error instanceof OperationError) throw error;
      return null;
    }
  }
  const staged = paths.filter(p => !sameEntry(files.get(p)!.staged, head.get(p)));
  try { putEntries(top, staged.map(p => entry(p, files.get(p)!.merged)), []); } catch { /* the edit is on disk all the same, only no longer staged */ }
  return { files: paths, backup };
}
