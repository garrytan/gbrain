#!/usr/bin/env bun
/**
 * The two steps of the READY check (.github/workflows/ready-check.yml) that
 * are neither planning nor reporting; those are gate.ts --mode ready.
 *
 *   bun scripts/stress/ready.ts target      PULL_REQUEST + HEAD → base, merge, since in GITHUB_OUTPUT
 *   bun scripts/stress/ready.ts on-master   BASE_SHA + --out <shard dir>: each failed file once more on plain master
 *
 * Docs: scripts/stress/README.md#ready-check.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { restClient, type GitHubClient } from '../lib/gh-issue.ts';
import { READY_DOCS, stressNeedsAddon } from './plan.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
const SHA = /^[0-9a-f]{40}$/;
/** Subdirectory of a shard's output that holds the run on plain master. */
export const ON_MASTER = 'on-master';

interface Pull { state: string; draft?: boolean; created_at: string; mergeable: boolean | null; merge_commit_sha: string | null; head: { sha: string; repo: { full_name: string } | null }; base: { ref: string; repo: { full_name: string } } }
export interface Target { base: string; merge: string; since: string; stale: boolean }

/**
 * GitHub's own merge of a pull request with master, which is what the check
 * runs. A fork is refused: its code never runs on these machines. GitHub makes
 * the merge in the background after the first request, so this asks again until
 * the merge holds the current master, and takes an older one after a minute.
 */
export async function readyTarget(client: GitHubClient, number: string, head: string, sleep = (ms: number) => Bun.sleep(ms) as Promise<unknown>): Promise<Target | { error: string }> {
  if (!/^\d+$/.test(number) || !SHA.test(head)) return { error: 'pull_request must be a number and head a full 40-character commit' };
  let last: Target | undefined;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await sleep(5_000);
    const pull = await client.request<Pull>('GET', `repos/{repo}/pulls/${number}`);
    if (pull.head.repo?.full_name !== pull.base.repo.full_name) return { error: `#${number} comes from a fork, and a fork's code never runs here` };
    if (pull.state !== 'open') return { error: `#${number} is ${pull.state}` };
    if (pull.head.sha !== head) return { error: `#${number} is at ${pull.head.sha} now, not ${head}. Next: start the check for the new commit` };
    if (pull.mergeable === false) return { error: `#${number} does not merge cleanly into ${pull.base.ref}. Next: merge ${pull.base.ref} into the branch` };
    if (!pull.merge_commit_sha) continue;
    const parents = (await client.request<{ parents: Array<{ sha: string }> }>('GET', `repos/{repo}/commits/${pull.merge_commit_sha}`)).parents.map(p => p.sha);
    if (parents.length !== 2 || parents[1] !== head) continue;
    const tip = (await client.request<{ object: { sha: string } }>('GET', `repos/{repo}/git/ref/heads/${pull.base.ref}`)).object.sha;
    last = { base: parents[0]!, merge: pull.merge_commit_sha, since: pull.created_at, stale: parents[0] !== tip };
    if (!last.stale) return last;
  }
  return last ?? { error: `GitHub has no merge commit for #${number} at ${head} yet. Next: start the check again in a few minutes` };
}

/** What a file did on plain master: the names of its failing tests, or why it did not run. */
export type MasterRun = { failed: string[] } | { notRun: string };
export type MasterRuns = Record<string, MasterRun>;

/** Run every file this shard saw fail once more on `base`, in a separate worktree. */
export function runOnMaster(root: string, out: string, base: string): MasterRuns {
  const runs: MasterRuns = {};
  const manifest = join(out, 'stress-manifest.json');
  if (!existsSync(manifest)) return runs;
  const failed = [...new Set((JSON.parse(readFileSync(manifest, 'utf8')) as { failures: Array<{ file: string }> }).failures.map(f => f.file))];
  if (!failed.length) return runs;
  if (!SHA.test(base)) throw new Error('BASE_SHA must be a full 40-character commit');
  const tree = join(out, '..', 'master-tree');
  const step = (cmd: string[], cwd: string) => {
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`${cmd.join(' ')} failed (${r.status ?? r.signal})`);
  };
  step(['git', 'fetch', '--no-tags', '--depth=1', 'origin', base], root);
  step(['git', 'worktree', 'add', '--detach', tree, base], root);
  const work: string[] = [];
  for (const file of failed) {
    if (!existsSync(join(tree, file))) runs[file] = { notRun: 'the file is new' };
    else if (stressNeedsAddon(file)) runs[file] = { notRun: 'it needs the Rust addon, which is built only for the change' };
    else work.push(file);
  }
  if (!work.length) return runs;
  step(['bun', 'scripts/ci-bun-install.ts', '--frozen-lockfile'], tree);
  const dir = join(out, ON_MASTER);
  mkdirSync(dir, { recursive: true });
  spawnSync('bun', ['run', 'test:stress', '--postgres', '--work', JSON.stringify(work.map(file => ({ file, first: 1, count: 1 }))), '--out', dir], { cwd: tree, stdio: 'inherit' });
  const result = join(dir, 'stress-manifest.json');
  const seen = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) as { files: Array<{ file: string; status: string }>; failures: Array<{ file: string; test: string }> } : { files: [], failures: [] };
  for (const file of work) {
    const status = seen.files.find(f => f.file === file)?.status;
    runs[file] = status === 'pass' || status === 'fail' ? { failed: seen.failures.filter(f => f.file === file).map(f => f.test) } : { notRun: 'the run on master did not finish' };
  }
  return runs;
}

/** The master runs of every shard under `dir`. */
export function loadMasterRuns(dir: string): MasterRuns {
  const runs: MasterRuns = {};
  if (existsSync(dir)) for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' })) if (path.endsWith('master-runs.json')) Object.assign(runs, JSON.parse(readFileSync(join(dir, path), 'utf8')));
  return runs;
}

/** The same test fails on plain master, so the change is not to blame. */
export function failsOnMaster(runs: MasterRuns, f: { file: string; test: string }): boolean {
  const run = runs[f.file];
  return !!run && 'failed' in run && run.failed.includes(f.test);
}

async function main(argv: string[]): Promise<number> {
  const { PULL_REQUEST = '', HEAD = '', BASE_SHA = '', GITHUB_REPOSITORY = '', GITHUB_OUTPUT } = process.env;
  if (argv[0] === 'target') {
    const target = await readyTarget(restClient(GITHUB_REPOSITORY), PULL_REQUEST, HEAD);
    if ('error' in target) { console.log(`::error::READY check: ${target.error}. Docs: ${READY_DOCS}`); return 1; }
    console.log(`#${PULL_REQUEST} at ${HEAD}: running merge ${target.merge} with master ${target.base}${target.stale ? ' (not the newest master: GitHub had not redone the merge after a minute)' : ''}`);
    if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `base=${target.base}\nmerge=${target.merge}\nsince=${target.since}\n`);
    return 0;
  }
  const at = argv.indexOf('--out');
  if (argv[0] === 'on-master' && at !== -1 && argv[at + 1]) {
    const out = resolve(argv[at + 1]!);
    const runs = runOnMaster(ROOT, out, BASE_SHA);
    if (Object.keys(runs).length) writeFileSync(join(out, 'master-runs.json'), `${JSON.stringify(runs, null, 2)}\n`);
    return 0;
  }
  console.error('usage: bun scripts/stress/ready.ts target | on-master --out <dir>');
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
