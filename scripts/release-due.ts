#!/usr/bin/env bun
/**
 * Say whether a release is due under CLAUDE.md's batched releases ("Versions and the changelog"): one is due when
 * changelog.d on the base holds three or more fragments, or when one has waited a day since the first-parent commit
 * that added it there: its pull request's squash merge, or the merge commit of a results pull request merged by hand.
 * It refuses a shallow clone, which would date every fragment at its shallow root. Fetch the base first, then:
 *
 *   bun scripts/release-due.ts [--base origin/main]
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
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  if (git('rev-parse', '--is-shallow-repository') === 'true') throw new Error('release-due: this clone is shallow, so fragment dates would be wrong; run git fetch --unshallow origin first');
  return git('ls-tree', '--name-only', base, 'changelog.d/')
    .split('\n')
    .filter(f => f.endsWith('.md') && f !== 'changelog.d/README.md')
    .map(file => ({ file, mergedAt: new Date(git('log', '-1', '--first-parent', '--diff-filter=A', '--format=%cI', base, '--', file)) }));
}

if (import.meta.main) {
  const i = process.argv.indexOf('--base');
  const base = i > 0 ? process.argv[i + 1] : 'origin/main';
  if (!base) {
    console.error('usage: bun scripts/release-due.ts [--base <ref>]');
    process.exit(2);
  }
  console.log(releaseDue(fragmentsOn(base), new Date()).line);
}
