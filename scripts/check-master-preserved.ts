#!/usr/bin/env bun
/**
 * Refuse Rust cuts that undo master. Approval: owner go-ahead, Dec 7.
 * Shared definition for CI, the parts cutter and the part driver:
 * `bun scripts/check-master-preserved.ts [--head <commit>] [--no-fetch]`.
 * Default: fetch origin/master, inspect committed trees only, exit 1 for drift,
 * 2 for unavailable history/invalid policy. --no-fetch is for offline fixtures
 * whose caller already fetched master; CI must never use it.
 *
 * Protect paths changed since merge-base, cut-plan.json's master (if present),
 * AND the original first-parent fork. That last range catches a cut which merged
 * master then reset its tree, even when the cut plan is absent from the PR.
 * Also protect every PR-different path with master history: this conservative
 * fallback catches fast-forward resets with no surviving pre-cut baseline.
 * Match means identical current master tree entry (blob/type/mode or absence),
 * not the intermediate content of each historical commit. Rename sides count
 * as delete/add. Intentional Rust edits need exact paths and nonempty reasons in
 * scripts/master-preserved-allowlist.json in the PR tree (no globs).
 * Callers can import inspectMasterPreserved to inspect pinned commits without
 * checkout changes. This does not implement cutter stale-base/test-delete rules.
 */
import { spawnSync } from 'node:child_process';

const PLAN = 'docs/handoff/parts-cutter/cut-plan.json';
const ALLOWLIST = 'scripts/master-preserved-allowlist.json';
type RevertedCommit = { commit: string; paths: string[] };

function git(root: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}
function commitId(root: string, ref: string): string {
  return git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}
function tree(root: string, ref: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const row of git(root, 'ls-tree', '-r', '-z', ref).split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    entries.set(row.slice(tab + 1), row.slice(0, tab));
  }
  return entries;
}
function jsonFile(root: string, head: string, entries: Map<string, string>, path: string): unknown {
  if (!entries.has(path)) return undefined;
  if (!entries.get(path)!.startsWith('100644 blob ') && !entries.get(path)!.startsWith('100755 blob ')) {
    throw new Error(`${path} must be a regular JSON file`);
  }
  return JSON.parse(git(root, 'show', `${head}:${path}`));
}
function exceptions(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${ALLOWLIST} must map exact paths to reasons`);
  for (const [path, reason] of Object.entries(value)) {
    if (!path || path.startsWith('/') || path.split('/').some(p => !p || p === '.' || p === '..') || /[*?\[\]\\\x00-\x1f]/.test(path)
      || typeof reason !== 'string' || !reason.trim()) throw new Error(`${ALLOWLIST}: invalid exact path or empty reason: ${JSON.stringify(path)}`);
  }
  return new Set(Object.keys(value));
}

export function inspectMasterPreserved(root: string, headRef = 'HEAD', masterRef = 'origin/master') {
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Error('Full history required; shallow repository refused');
  const head = commitId(root, headRef);
  const master = commitId(root, masterRef);
  const bases = new Set([git(root, 'merge-base', head, master).trim()]);
  const headTree = tree(root, head);
  const masterTree = tree(root, master);
  const plan = jsonFile(root, head, headTree, PLAN);
  if (plan !== undefined) {
    if (!plan || typeof plan !== 'object' || !('master' in plan) || typeof plan.master !== 'string' || !/^[a-f0-9]{40}$/.test(plan.master)) {
      throw new Error(`${PLAN}: master must be a full commit SHA`);
    }
    const base = commitId(root, plan.master);
    // An unrelated or future plan base must not silently produce an empty range.
    git(root, 'merge-base', '--is-ancestor', base, master);
    bases.add(base);
  }
  // Merging master makes the ordinary merge-base too recent to see a tree reset.
  const branchCommits = git(root, 'rev-list', '--first-parent', '--reverse', head, '--not', master).trim().split('\n').filter(Boolean);
  if (branchCommits.length) {
    const first = branchCommits[0]!;
    const parents = git(root, 'rev-list', '--parents', '-n', '1', first).trim().split(' ').slice(1);
    if (!parents[0]) throw new Error('Cannot compute original branch fork');
    bases.add(git(root, 'merge-base', parents[0], master).trim());
  }
  const allow = exceptions(jsonFile(root, head, headTree, ALLOWLIST));
  const commits = new Set<string>();
  for (const base of bases) {
    if (!base) throw new Error('Cannot compute merge-base');
    for (const c of git(root, 'rev-list', '--reverse', `${base}..${master}`).trim().split('\n').filter(Boolean)) commits.add(c);
  }
  // A fast-forward can erase every recoverable old baseline. Protect existing
  // master paths changed by the PR as well, attributed to their latest master
  // commit. Additions unique to the PR remain free; intentional edits use policy.
  const differences = git(root, 'diff', '--name-only', '--no-renames', '-z', master, head).split('\0').filter(Boolean);
  for (const path of commits.size === 0 ? differences : []) {
    if (allow.has(path)) continue;
    const last = git(root, 'log', '-1', '--format=%H', master, '--', `:(literal)${path}`).trim();
    if (last) commits.add(last);
    else if (masterTree.has(path)) throw new Error(`Cannot attribute master path: ${JSON.stringify(path)}`);
  }
  const reverted: RevertedCommit[] = [];
  for (const c of commits) {
    const changed = new Set(git(root, 'diff-tree', '--root', '--first-parent', '--diff-merges=first-parent', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', c).split('\0').filter(Boolean));
    const paths = [...changed].filter(path => !allow.has(path) && headTree.get(path) !== masterTree.get(path)).sort();
    if (paths.length) reverted.push({ commit: c, paths });
  }
  return { head, master, bases: [...bases], checked: commits.size, reverted };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    let head = 'HEAD'; let fetch = true;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--no-fetch') fetch = false;
      else if (args[i] === '--head' && args[i + 1]) head = args[++i]!;
      else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
    }
    const root = process.cwd();
    if (fetch) git(root, 'fetch', '--no-tags', 'origin', '+refs/heads/master:refs/remotes/origin/master');
    const result = inspectMasterPreserved(root, head);
    for (const item of result.reverted) {
      console.log(`REVERTED ${item.commit}`);
      for (const path of item.paths) console.log(`  ${JSON.stringify(path)}`);
    }
    console.log(`master-preserved: ${result.reverted.length ? 'FAIL' : 'PASS'} (${result.reverted.length}/${result.checked} master commits have unapproved tree differences)`);
    process.exitCode = result.reverted.length ? 1 : 0;
  } catch (error) {
    console.error(`master-preserved: ERROR: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  }
}
