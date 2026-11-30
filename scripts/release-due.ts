#!/usr/bin/env bun
/**
 * Say whether a release is due under CLAUDE.md's batched releases ("Versions and the changelog"): one is due when
 * changelog.d on the base holds three or more fragments, or when one has waited a day since the first-parent commit
 * that added it there: its pull request's squash merge, or the merge commit of a results pull request merged by hand.
 * A fragment renamed or moved into changelog.d counts from that commit, so a rename can only restart its wait, never
 * make a release due early. A pull request that lands by fast-forward, which this repository doesn't do, would date its
 * fragment by its own commit instead of the land. It refuses a shallow
 * clone, which would date every fragment at its shallow root. It passes --no-show-signature, --no-follow and -z to
 * git, so log.showSignature, log.follow and core.quotePath in the user's git config can't change what it reads, and
 * --literal-pathspecs, so a fragment name with *, ? or [ never matches another file.
 * Fetch the base first, then:
 *
 *   bun scripts/release-due.ts [--base <ref>]   (default origin/main; --base=<ref> works too)
 *
 * Prints RELEASE_DUE: yes or no with the count and the oldest fragment's wait, and exits 0 either way.
 */
import { execFileSync } from 'node:child_process';

export const BATCH = 3;
export const WAIT_MS = 24 * 60 * 60 * 1000;

export interface Fragment { file: string; mergedAt: Date }

export function releaseDue(fragments: Fragment[], now: Date): { due: boolean; line: string } {
  if (!fragments.length) return { due: false, line: 'RELEASE_DUE: no (changelog.d holds no fragment)' };
  const oldest = fragments.reduce((a, b) => (b.mergedAt < a.mergedAt ? b : a));
  const hours = Math.floor((now.getTime() - oldest.mergedAt.getTime()) / 3_600_000);
  const why = `${fragments.length} fragment(s); oldest ${oldest.file} waited ${hours} h`;
  const due = fragments.length >= BATCH || now.getTime() - oldest.mergedAt.getTime() >= WAIT_MS;
  return { due, line: `RELEASE_DUE: ${due ? 'yes' : 'no'} (${why})` };
}

export function fragmentsOn(base: string, cwd = process.cwd()): Fragment[] {
  const run = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const git = (...args: string[]) => run(...args).trim();
  if (git('rev-parse', '--is-shallow-repository') === 'true') throw new Error('release-due: this clone is shallow, so fragment dates would be wrong; run git fetch --unshallow origin first');
  return run('ls-tree', '-z', '--name-only', base, 'changelog.d/')
    .split('\0')
    .filter(f => f.endsWith('.md') && f !== 'changelog.d/README.md')
    .map(file => {
      const added = git('--literal-pathspecs', 'log', '-1', '--no-show-signature', '--no-follow', '--first-parent', '--diff-filter=A', '--format=%cI', base, '--', file);
      const mergedAt = new Date(added);
      if (Number.isNaN(mergedAt.getTime())) throw new Error(`release-due: git log gave no date for ${file} (${JSON.stringify(added)})`);
      return { file, mergedAt };
    });
}

export function baseArg(args: string[]): string | null {
  if (!args.length) return 'origin/main';
  const value = args.length === 1 && args[0]!.startsWith('--base=') ? args[0]!.slice(7) : args.length === 2 && args[0] === '--base' ? args[1]! : '';
  return value && !value.startsWith('-') ? value : null;
}

if (import.meta.main) {
  const base = baseArg(process.argv.slice(2));
  if (!base) {
    console.error('usage: bun scripts/release-due.ts [--base <ref>]');
    process.exit(2);
  }
  console.log(releaseDue(fragmentsOn(base), new Date()).line);
}
