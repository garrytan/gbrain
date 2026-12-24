#!/usr/bin/env bun
/**
 * bun run merge:master — bring master into a pull request when only files that
 * nobody writes by hand conflict.
 *
 *   bun run merge:master --head <pull request commit> [--onto <master commit>]
 *
 * It works in a temporary checkout, never in yours, and prints the merge commit
 * it made; it pushes nothing. First parent: the pull request's commit. Second
 * parent: master (default origin/master, fetched first). Three kinds of
 * conflict are settled, anything else stops with the file list:
 *
 *   - files that `bun run regen:all` writes, from scripts/rebuilt-files.txt: it writes them again;
 *   - count and file lists (ROW_FILES): row by row, each row unchanged from one side;
 *   - stored results (JSON_FILES), also on that list: value by value, each unchanged from one side. The hash and size in
 *     cli/tools-json.json come from running `gbrain --tools-json` on the merge.
 *
 * A row or value both sides changed goes to a person. Afterwards the guard or
 * test that owns each settled list runs, so a count that only exceeds its row
 * with both changes together is refused as well.
 *
 * Test seams (test/scripts/merge-master.test.ts): GBRAIN_MERGE_REGEN and
 * GBRAIN_MERGE_CHECK (JSON argv) replace the rebuild and every check.
 *
 * Exit: 0 merged (or nothing to do), 1 stopped, a person decides, 2 usage.
 * Docs: docs/RELEASING.md#merge-master
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { MergeConflict, mergeJsonText, mergeRows } from './lib/merge3.ts';
import { offlineEnv } from './regen-all.ts';

export const REBUILT_LIST = 'scripts/rebuilt-files.txt';
const TOOLS_GOLDEN = 'test/fixtures/goldens/cli/tools-json.json';
const LOCK_HISTORY = 'skills/skills.lock.history.json';
const BUN_TEST = ['bun', 'test', '--timeout=60000'];

/** List files merged row by row: how many leading columns name a row, and the guard that owns the file. */
export const ROW_FILES: Record<string, { key: number; check: string[] }> = {
  'scripts/chunk-visibility-baseline.tsv': { key: 1, check: ['bun', 'scripts/check-chunk-visibility.ts'] },
  'scripts/core-world-reads-baseline.tsv': { key: 2, check: ['bun', 'scripts/check-core-world-reads.ts'] },
  'scripts/engine-kind-branches-baseline.tsv': { key: 2, check: ['bun', 'scripts/check-engine-kind-branches.ts'] },
  'scripts/engine-raw-sql-baseline.tsv': { key: 2, check: ['bun', 'scripts/check-engine-raw-sql-ratchet.ts'] },
  'scripts/function-size-baseline.tsv': { key: 2, check: ['bun', 'scripts/check-function-size.ts'] },
  'scripts/item-allowlist-catches-baseline.tsv': { key: 1, check: ['bun', 'scripts/check-item-allowlist-catches.ts'] },
  'scripts/module-size-limits.tsv': { key: 1, check: ['bash', 'scripts/check-module-size.sh'] },
  'scripts/page-body-readers-baseline.tsv': { key: 3, check: ['bun', 'scripts/check-page-body-readers.ts'] },
  'scripts/silent-read-catches-baseline.tsv': { key: 2, check: ['bun', 'scripts/check-silent-read-catches.ts'] },
  'test/postgres-unit-arms.txt': { key: 0, check: ['bun', 'scripts/check-postgres-lane-coverage.ts'] },
};

/** Stored results merged value by value, and the check that owns each; every one is on the list too. */
export const JSON_FILES: Record<string, string[]> = {
  [TOOLS_GOLDEN]: [...BUN_TEST, 'test/cli-goldens.test.ts'],
  'test/fixtures/goldens/exports/types.json': [...BUN_TEST, 'test/export-surface-golden.test.ts'],
  'test/fixtures/goldens/exports/error-codes.json': [...BUN_TEST, 'test/export-surface-golden.test.ts'],
  'test/fixtures/goldens/exports/runtime.json': [...BUN_TEST, 'test/export-surface-golden.test.ts'],
  [LOCK_HISTORY]: ['bun', 'scripts/check-skills-lock-history.ts'],
};

export function rebuiltPaths(text: string): string[] {
  return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}

export const isRebuilt = (path: string, list: string[]) => list.some(entry => entry.endsWith('/') ? path.startsWith(entry) : path === entry);

class Stop extends Error {}

interface Ran { code: number; out: string; err: string }
function run(cwd: string, argv: string[], env: Record<string, string | undefined> = process.env): Ran {
  const r = Bun.spawnSync(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
function git(cwd: string, ...args: string[]): string {
  const r = run(cwd, ['git', ...args]);
  if (r.code !== 0) throw new Stop(`git ${args.join(' ')} failed: ${(r.err || r.out).trim()}`);
  return r.out;
}
const seam = (name: string): string[] | null => process.env[name] ? JSON.parse(process.env[name]!) as string[] : null;

type Golden = { golden: { stdoutBytes: number; stdoutSha256: string; tools: unknown[] } };

/** Take the size and hash from the merged program, after checking that it prints exactly the merged tools. */
function settleToolsGolden(tree: string): void {
  const path = join(tree, TOOLS_GOLDEN);
  const value = JSON.parse(readFileSync(path, 'utf8')) as Golden;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-merge-home-'));
  try {
    const r = Bun.spawnSync(['bun', 'src/cli.ts', '--tools-json'], { cwd: tree, env: { ...offlineEnv(), HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) throw new Stop(`${TOOLS_GOLDEN}: gbrain --tools-json failed on the merge: ${r.stderr.toString().trim().slice(-400)}`);
    if (!Bun.deepEquals(JSON.parse(r.stdout.toString()), value.golden.tools, true)) throw new Stop(`${TOOLS_GOLDEN}: the merged program does not print the tools the two sides recorded`);
    value.golden.stdoutBytes = r.stdout.length;
    value.golden.stdoutSha256 = createHash('sha256').update(r.stdout).digest('hex');
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export interface Settled { rebuilt: string[]; rows: string[]; json: string[] }

/** Settle every conflict in `tree`, a checkout with an unfinished merge, or throw Stop naming what a person has to decide. */
function settle(tree: string, base: string, head: string, master: string): Settled {
  const list = rebuiltPaths(readFileSync(join(import.meta.dir, '..', REBUILT_LIST), 'utf8'));
  const conflicts = git(tree, 'diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean);
  const settled: Settled = { rebuilt: [], rows: [], json: [] };
  const byHand: string[] = [];
  const side = (commit: string, path: string) => {
    const r = run(tree, ['git', 'show', `${commit}:${path}`]);
    if (r.code !== 0) throw new MergeConflict('one side added, removed or moved this file');
    return r.out;
  };
  for (const path of conflicts) {
    try {
      const sides = () => [side(base, path), side(master, path), side(head, path)] as const;
      if (Object.hasOwn(JSON_FILES, path)) {
        const derived = path === TOOLS_GOLDEN
          ? (value: unknown) => { const v = value as Golden; v.golden.stdoutBytes = 0; v.golden.stdoutSha256 = ''; return value as never; }
          : undefined;
        writeFileSync(join(tree, path), mergeJsonText(...sides(), derived));
        settled.json.push(path);
      } else if (Object.hasOwn(ROW_FILES, path)) {
        writeFileSync(join(tree, path), mergeRows(...sides(), ROW_FILES[path]!.key));
        settled.rows.push(path);
      } else if (isRebuilt(path, list)) {
        if (run(tree, ['git', 'cat-file', '-e', `${master}:${path}`]).code === 0) git(tree, 'checkout', master, '--', path);
        else git(tree, 'rm', '-q', '-f', '--ignore-unmatch', '--', path);
        settled.rebuilt.push(path);
      } else byHand.push(path);
    } catch (error) {
      if (!(error instanceof MergeConflict)) throw error;
      byHand.push(`${path} (${error.message})`);
    }
  }
  if (byHand.length) throw new Stop(`a person has to settle:\n${byHand.map(path => `  ${path}`).join('\n')}`);
  return settled;
}

function must(tree: string, what: string, argv: string[]): void {
  const r = run(tree, argv, offlineEnv());
  if (r.code !== 0) throw new Stop(`${what} (${argv.join(' ')}):\n${`${r.out}${r.err}`.trim().split('\n').slice(-20).join('\n')}`);
}

export function mergeMaster(root: string, headRef: string, ontoRef: string): { commit: string; settled: Settled } | null {
  const [head, master] = [headRef, ontoRef].map(ref => git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()) as [string, string];
  if (run(root, ['git', 'merge-base', '--is-ancestor', master, head]).code === 0) return null;
  const bases = git(root, 'merge-base', '--all', master, head).trim().split('\n');
  if (bases.length !== 1) throw new Stop('the pull request and master met at more than one commit, so there is no single starting point to compare with');
  const parent = mkdtempSync(join(tmpdir(), 'gbrain-merge-master-'));
  const tree = join(parent, 'tree');
  try {
    git(root, 'worktree', 'add', '-q', '--detach', tree, head);
    if (existsSync(join(root, 'node_modules'))) symlinkSync(resolve(root, 'node_modules'), join(tree, 'node_modules'));
    const merge = run(tree, ['git', '-c', 'rerere.enabled=false', 'merge', '--no-ff', '--no-commit', master]);
    if (!git(tree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').trim()) throw new Stop(`git merge failed: ${(merge.err || merge.out).trim()}`);
    const settled = settle(tree, bases[0]!, head, master);

    must(tree, 'rebuilding the generated files failed', seam('GBRAIN_MERGE_REGEN') ?? ['bun', 'scripts/regen-all.ts']);
    if (settled.json.includes(TOOLS_GOLDEN)) settleToolsGolden(tree);
    const checks = [...settled.rows.map(path => ROW_FILES[path]!.check), ...settled.json.map(path => JSON_FILES[path]!)];
    for (const argv of new Map(checks.map(c => [c.join(' '), c])).values()) must(tree, 'the two changes together do not pass', seam('GBRAIN_MERGE_CHECK') ?? argv);

    const list = rebuiltPaths(readFileSync(join(import.meta.dir, '..', REBUILT_LIST), 'utf8'));
    rmSync(join(tree, 'node_modules'), { force: true });
    git(tree, 'add', '-A');
    const plain = run(tree, ['git', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, master]).out.split('\0')[0]!;
    const differs = git(tree, 'diff', '--cached', '--name-only', '--no-renames', '-z', plain).split('\0').filter(Boolean);
    const unexpected = differs.filter(path => !isRebuilt(path, list) && !settled.rows.includes(path) && !settled.json.includes(path));
    if (unexpected.length) throw new Stop(`rebuilding also changed files that aren't in ${REBUILT_LIST}:\n${unexpected.map(path => `  ${path}`).join('\n')}`);

    const all = [...settled.rebuilt, ...settled.rows, ...settled.json];
    git(tree, 'commit', '-q', '-m', all.length ? `Merge master and rebuild the files nobody writes by hand\n\n${all.map(path => `- ${path}`).join('\n')}` : 'Merge master');
    return { commit: git(tree, 'rev-parse', 'HEAD').trim(), settled };
  } finally {
    run(root, ['git', 'worktree', 'remove', '--force', tree]);
    rmSync(parent, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) if (['--head', '--onto'].includes(args[i]!) && args[i + 1]) options.set(args[i]!, args[i + 1]!);
  if (!options.has('--head') || options.size * 2 !== args.length) {
    console.log('Usage: bun run merge:master --head <pull request commit> [--onto <master commit>]\nDocs: docs/RELEASING.md#merge-master');
    process.exit(2);
  }
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim();
  try {
    if (!options.has('--onto')) git(root, 'fetch', '-q', 'origin', '+refs/heads/master:refs/remotes/origin/master');
    const done = mergeMaster(root, options.get('--head')!, options.get('--onto') ?? 'origin/master');
    if (!done) console.log('merge:master: this commit already contains master; nothing to do.');
    else {
      const { settled, commit } = done;
      console.log(`merge:master: merged as ${commit}`);
      for (const [what, paths] of [['rebuilt', settled.rebuilt], ['merged row by row', settled.rows], ['merged value by value', settled.json]] as const) if (paths.length) console.log(`  ${what}: ${paths.join(', ')}`);
      console.log(`Nothing is pushed yet: git push origin ${commit}:refs/heads/<branch>`);
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    console.log(`merge:master: stopped, nothing changed. ${error.message}\nSee: docs/RELEASING.md#merge-master`);
    process.exit(1);
  }
}
