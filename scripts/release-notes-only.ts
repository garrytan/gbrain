#!/usr/bin/env bun
/**
 * Decide whether a pull request may land without the full suites because it changes release notes only
 * (docs/ci-event-parity.md#release-notes-only).
 *
 *   bun scripts/release-notes-only.ts --head <sha> [--master origin/master] [--repo garrytan/gbrain] [--diff-only]
 *
 * The question is what landing would change on master, not what the last push changed: the head is merged into
 * master in memory and every path that differs from master must be a changelog.d fragment. Anything else, a
 * conflict or a git error means the full suites. The head's tree must equal the merged tree, so the checks on the
 * head read the exact code that lands. Last of all, that master must still be GitHub's, so a checkout that has not
 * fetched lately approves nothing.
 *
 * It starts and skips no run, so no green result exists for tests that never ran, and scripts/ci-reuse.ts can
 * never take one as a full run. Instead it requires a real success, never a skip, from every check the master
 * ruleset names plus the pull request's own aggregate and census tests, which read the fragments. The push to
 * master then runs the full suites on the landed tree as usual.
 *
 * Exit: 0 land without the full suites, 3 run the full suites, 4 notes only but master moved, or a check is missing,
 * running or not green (fetch, wait for it, fix it, or run the full suites), 2 usage.
 */
import { spawnSync } from 'node:child_process';
import { restClient } from './lib/gh-issue.ts';

/** behavior-changes.d is not here: its text is generated into src/core/behavior-changes.generated.ts and ships. */
const FRAGMENT = /^changelog\.d\/(?!README\.md$)[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const PLAIN_FILE = '100644';
const NO_FILE = '000000';
const AGGREGATE = 'cheap-tier (full suite not run)';
const CENSUS = /^enumeration and census tests \((\d+)\/(\d+)\)$/;

export type Diff = { notesOnly: true; tree: string; files: string[] } | { notesOnly: false; why: string };
export type CheckRun = { id: number; name: string; status: string; conclusion: string | null; app?: { id: number } | null };
export type RequiredCheck = { context: string; integration_id?: number | null };

function git(root: string, ...args: string[]) {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: !run.error && run.status === 0, out: run.stdout ?? '', err: (run.stderr || run.error?.message || run.stdout || '').trim().split('\n')[0] ?? '' };
}

/** What landing `head` would change on `master`. Every doubt is notesOnly: false. */
export function landingDiff(root: string, master: string, head: string): Diff {
  const merged = git(root, 'merge-tree', '--write-tree', '--no-messages', master, head);
  if (!merged.ok) return { notesOnly: false, why: `the head does not merge cleanly into master (${merged.err})` };
  const tree = merged.out.trim();
  const headTree = git(root, 'rev-parse', '--verify', `${head}^{tree}`);
  if (!headTree.ok || headTree.out.trim() !== tree) return { notesOnly: false, why: 'the head does not contain current master, so its checks did not read the tree that would land' };
  const raw = git(root, 'diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', `${master}^{tree}`, tree);
  if (!raw.ok) return { notesOnly: false, why: `git could not list the changed files (${raw.err})` };
  const fields = raw.out.split('\0').filter(Boolean);
  if (fields.length === 0 || fields.length % 2 !== 0) return { notesOnly: false, why: 'no changed files could be read' };
  const files: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, newMode] = fields[i]!.slice(1).split(' ');
    const path = fields[i + 1]!;
    if (!FRAGMENT.test(path)) return { notesOnly: false, why: `${path} is not a changelog.d release note` };
    if (![oldMode, newMode].every(mode => mode === PLAIN_FILE || mode === NO_FILE)) return { notesOnly: false, why: `${path} is not a plain file` };
    files.push(path);
  }
  return { notesOnly: true, tree, files };
}

/** The checks that keep a notes-only head from landing, empty when every one really passed. */
export function unproven(required: RequiredCheck[], runs: CheckRun[]): string[] {
  if (required.length === 0) return ['the master ruleset names no required check'];
  const newest = new Map<string, CheckRun>();
  for (const run of runs) if ((newest.get(run.name)?.id ?? -1) < run.id) newest.set(run.name, run);
  const problems: string[] = [];
  const need = (name: string, app?: number | null) => {
    const run = newest.get(name);
    if (!run) problems.push(`${name}: missing`);
    else if (app && run.app?.id !== app) problems.push(`${name}: reported by app ${run.app?.id ?? 'unknown'}, not ${app}`);
    else if (run.status !== 'completed') problems.push(`${name}: ${run.status}`);
    else if (run.conclusion !== 'success') problems.push(`${name}: ${run.conclusion}`);
  };
  for (const check of required) need(check.context, check.integration_id);
  need(AGGREGATE);
  const totals = new Set([...newest.keys()].map(name => CENSUS.exec(name)?.[2]).filter((n): n is string => n !== undefined));
  if (totals.size !== 1) problems.push(`enumeration and census tests: ${totals.size === 0 ? 'missing' : 'more than one shard count'}`);
  else for (let shard = 1; shard <= Number([...totals][0]); shard++) need(`enumeration and census tests (${shard}/${[...totals][0]})`);
  return problems;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const repo = flag('--repo') ?? 'garrytan/gbrain';
  const root = process.cwd();
  const resolve = (ref: string | undefined) => (ref ? git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).out.trim() : '');
  const head = resolve(flag('--head'));
  const master = resolve(flag('--master') ?? 'origin/master');
  if (!head || !master) {
    console.error('usage: bun scripts/release-notes-only.ts --head <sha> [--master origin/master] [--repo <owner/name>] [--diff-only]');
    process.exit(2);
  }
  const diff = landingDiff(root, master, head);
  if (!diff.notesOnly) {
    console.log(`FULL_SUITES head=${head} master=${master}: ${diff.why}`);
    process.exit(3);
  }
  const proof = `head=${head} master=${master} tree=${diff.tree} files=${diff.files.length}`;
  if (args.includes('--diff-only')) {
    console.log(`NOTES_ONLY_DIFF ${proof}`);
    process.exit(0);
  }
  try {
    const client = restClient(repo);
    const rules = (await client.request('GET', 'repos/{repo}/rules/branches/master?per_page=100')) as Array<{ type: string; parameters?: { required_status_checks?: RequiredCheck[] } }>;
    const required = rules.filter(rule => rule.type === 'required_status_checks').flatMap(rule => rule.parameters?.required_status_checks ?? []);
    const runs: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const got = (await client.request('GET', `repos/{repo}/commits/${head}/check-runs?per_page=100&page=${page}`)) as { total_count: number; check_runs: CheckRun[] };
      runs.push(...got.check_runs);
      if (runs.length >= got.total_count || got.check_runs.length === 0) break;
    }
    const problems = unproven(required, runs);
    if (problems.length) {
      console.log(`NOTES_ONLY_NOT_READY ${proof}: ${problems.join('; ')}`);
      process.exit(4);
    }
    const tip = ((await client.request('GET', 'repos/{repo}/git/ref/heads/master')) as { object?: { sha?: string } }).object?.sha;
    if (tip !== master) {
      console.log(`NOTES_ONLY_NOT_READY ${proof}: master on GitHub is ${tip ?? 'unreadable'}; fetch it and run this again`);
      process.exit(4);
    }
    console.log(`RELEASE_NOTES_ONLY ${proof} required=${required.length}: every check that reads these files passed on this commit; land it without the full suites`);
  } catch (error) {
    console.log(`NOTES_ONLY_NOT_READY ${proof}: GitHub could not be read (${(error as Error).message.split('\n')[0]})`);
    process.exit(4);
  }
}
