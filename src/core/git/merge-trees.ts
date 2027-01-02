/** Merging two commits in memory: the tree and the paths in conflict, never touching the index or a file of the checkout. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opError } from '../ops/contract.ts';
import { git, gitOk } from './git-run.ts';

export function gitVersion(root: string): [number, number] {
  const m = /git version (\d+)\.(\d+)/.exec(gitOk(root, ['version'], 'version'));
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

export interface MergeTree {
  /** The merged tree; with conflicts, a placeholder every conflicted path must be resolved over. */
  tree: string | null;
  /** Raw repo-relative paths (NUL-delimited from git, never C-quoted). */
  conflicts: string[];
  /** Conflicts that are not one path's content (file/directory, renames): never resolvable by a blob choice. */
  structural: string[];
}

/** merge-tree conflict types a per-path blob choice fully resolves; anything else is structural. */
const RESOLVABLE_CONFLICTS = new Set(['CONFLICT (contents)', 'CONFLICT (add/add)', 'CONFLICT (modify/delete)', 'CONFLICT (binary)']);

const versions = new Map<string, [number, number]>();
export function cachedGitVersion(root: string): [number, number] {
  let v = versions.get(root);
  if (!v) { v = gitVersion(root); versions.set(root, v); }
  return v;
}

/**
 * merge-tree --write-tree on git >= 2.38; else (or with the GBRAIN_GIT_NO_MERGE_TREE=1 test seam) a 3-way read-tree
 * that treats any same-path change on both sides as a conflict. `base` replaces the merge base (a replayed commit's
 * parent); merge-tree takes it from git 2.40. `objects`: an object directory other than the checkout's (behind.ts).
 */
export function mergeTrees(root: string, ours: string, theirs: string, base?: string, objects: NodeJS.ProcessEnv = {}): MergeTree {
  const [maj, min] = cachedGitVersion(root);
  if ((maj > 2 || (maj === 2 && min >= (base ? 40 : 38))) && process.env.GBRAIN_GIT_NO_MERGE_TREE !== '1') {
    const r = git(root, ['merge-tree', '--write-tree', '--name-only', '-z', ...(base ? [`--merge-base=${base}`] : []), ours, theirs], { env: objects });
    if (r.code !== 0 && r.code !== 1) throw opError('git_unavailable', 'git merge-tree failed.', r.stderr.trim().slice(0, 300));
    const f = r.stdout.split('\0');
    const tree = f[0] || null;
    if (r.code === 0) return { tree, conflicts: [], structural: [] };
    let i = 1;
    const conflicts = new Set<string>();
    while (i < f.length && f[i] !== '') conflicts.add(f[i++]);
    i++;
    const structural = new Set<string>();
    while (i < f.length && f[i] !== '') {
      const n = Number(f[i++]);
      if (!Number.isInteger(n) || n < 1) break;
      const paths = f.slice(i, i + n);
      const type = f[i + n] ?? '';
      i += n + 2;
      if (type.startsWith('CONFLICT') && !RESOLVABLE_CONFLICTS.has(type)) for (const p of paths) structural.add(p);
    }
    return { tree, conflicts: [...conflicts], structural: [...conflicts].filter(p => structural.has(p)) };
  }
  const mergeBase = base ?? git(root, ['merge-base', ours, theirs], { env: objects }).stdout.trim();
  if (!mergeBase) throw opError('integrate_conflict', 'The local and remote branches share no history.', 'Reconcile the branches by hand.');
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-integrate-'));
  try {
    const env = { ...objects, GIT_INDEX_FILE: join(dir, 'index') };
    const read = git(root, ['read-tree', '-m', '-i', '--aggressive', mergeBase, ours, theirs], { env });
    if (read.code !== 0) throw opError('git_unavailable', 'git read-tree failed.', read.stderr.trim().slice(0, 300));
    const unmerged = git(root, ['ls-files', '-u', '-z'], { env }).stdout.split('\0').filter(Boolean);
    if (!unmerged.length) return { tree: gitOk(root, ['write-tree'], 'write-tree', { env }), conflicts: [], structural: [] };
    const conflicts = [...new Set(unmerged.map(l => l.slice(l.indexOf('\t') + 1)))];
    const structural: string[] = [];
    for (const path of conflicts) {
      gitOk(root, ['update-index', '--force-remove', '--', path], 'update-index', { env });
      const mine = unmerged.find(l => l.slice(l.indexOf('\t') + 1) === path && l.split('\t')[0].split(' ')[2] === '2');
      if (!mine) continue;
      const [mode, sha] = mine.split('\t')[0].split(' ');
      if (git(root, ['update-index', '--add', '--cacheinfo', `${mode},${sha},${path}`], { env }).code !== 0) structural.push(path);
    }
    return { tree: gitOk(root, ['write-tree'], 'write-tree', { env }), conflicts, structural };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
