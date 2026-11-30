import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fragmentsOn, releaseDue } from '../../scripts/release-due.ts';

const now = new Date('2026-12-01T12:00:00Z');
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000);

describe('release-due: when a batched release is due', () => {
  // Value: protects=CLAUDE.md's batched releases (three fragments, or one that waited a day) have one checkable answer an agent reads after a land; fails_when=the count or the day threshold drifts, or README.md counts as a fragment; why_new=nothing said when a release was due after #676 batched them; seam=git ls-tree and first-parent git log on a throwaway repository, a --no-ff merge and a shallow clone included; no_claim=whether anyone runs it
  test('three fragments, or one that waited a day, make a release due; fewer and fresher do not', () => {
    expect(releaseDue([], now)).toEqual({ due: false, line: 'RELEASE_DUE: no (changelog.d holds no fragment)' });
    expect(releaseDue([{ file: 'changelog.d/a.md', mergedAt: at(2) }, { file: 'changelog.d/b.md', mergedAt: at(5) }], now))
      .toEqual({ due: false, line: 'RELEASE_DUE: no (2 fragment(s); oldest changelog.d/b.md waited 5 h)' });
    expect(releaseDue(['a', 'b', 'c'].map(f => ({ file: `changelog.d/${f}.md`, mergedAt: at(1) })), now).due).toBe(true);
    expect(releaseDue([{ file: 'changelog.d/a.md', mergedAt: at(24) }], now))
      .toEqual({ due: true, line: 'RELEASE_DUE: yes (1 fragment(s); oldest changelog.d/a.md waited 24 h)' });
  });

  test('fragments are the changelog.d entries on the base other than README.md, dated by the first-parent commit that added them, a merge commit included', () => {
    const repo = mkdtempSync(join(tmpdir(), 'release-due-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
      git('init', '-q');
      mkdirSync(join(repo, 'changelog.d'));
      for (const f of ['README.md', 'one.md']) writeFileSync(join(repo, 'changelog.d', f), 'x\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'first');
      writeFileSync(join(repo, 'changelog.d', 'two.md'), 'x\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'second');
      const frags = fragmentsOn('HEAD', repo);
      expect(frags.map(f => f.file)).toEqual(['changelog.d/one.md', 'changelog.d/two.md']);
      for (const f of frags) expect(Number.isNaN(f.mergedAt.getTime())).toBe(false);
      git('checkout', '-q', '-b', 'results');
      writeFileSync(join(repo, 'changelog.d', 'three.md'), 'x\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'branch');
      const branchDate = git('log', '-1', '--format=%cI').trim();
      Bun.sleepSync(1100);
      git('checkout', '-q', '-');
      git('merge', '-q', '--no-ff', '-m', 'merge results', 'results');
      const mergeDate = git('log', '-1', '--format=%cI').trim();
      expect(mergeDate).not.toBe(branchDate);
      expect(fragmentsOn('HEAD', repo).find(f => f.file === 'changelog.d/three.md')?.mergedAt.getTime()).toBe(new Date(mergeDate).getTime());
      const shallow = join(repo, 'shallow');
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow]);
      expect(() => fragmentsOn('HEAD', shallow)).toThrow(/shallow/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
