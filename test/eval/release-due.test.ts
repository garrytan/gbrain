import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseArg, fragmentsOn, releaseDue } from '../../scripts/release-due.ts';

const now = new Date('2026-12-01T12:00:00Z');
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000);

describe('release-due: when a batched release is due', () => {
  // Value: protects=CLAUDE.md's batched releases (three fragments, or one that waited a day) have one checkable answer an agent reads after a land; fails_when=the count or the day threshold drifts, README.md counts as a fragment, a rename or a draft moved into changelog.d dates a fragment before that commit, signature output or log.follow changes a date, an unreadable date is counted, a non-ASCII name goes uncounted, a name with glob characters takes another file's date, or a malformed --base is taken as a ref; why_new=nothing said when a release was due after #676 batched them; seam=git ls-tree and first-parent git log on a throwaway repository, a --no-ff merge, a rename and a moved-in draft, a signed commit under log.showSignature, a rename under log.follow, a non-ASCII name under core.quotePath, a name with glob characters, a git that prints no date and a shallow clone included; no_claim=whether anyone runs it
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
      for (const f of ['README.md', 'one.md']) writeFileSync(join(repo, 'changelog.d', f), `${f}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', 'first');
      writeFileSync(join(repo, 'changelog.d', 'two.md'), 'two.md\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'second');
      const frags = fragmentsOn('HEAD', repo);
      expect(frags.map(f => f.file)).toEqual(['changelog.d/one.md', 'changelog.d/two.md']);
      for (const f of frags) expect(Number.isNaN(f.mergedAt.getTime())).toBe(false);
      git('checkout', '-q', '-b', 'results');
      writeFileSync(join(repo, 'changelog.d', 'three.md'), 'three.md\n');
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
      const oneDate = fragmentsOn('HEAD', repo).find(f => f.file === 'changelog.d/one.md')!.mergedAt.getTime();
      writeFileSync(join(repo, 'draft.md'), 'draft.md\n');
      git('add', 'draft.md');
      git('commit', '-q', '-m', 'draft');
      Bun.sleepSync(1100);
      git('mv', 'changelog.d/one.md', 'changelog.d/uno.md');
      git('mv', 'draft.md', 'changelog.d/draft.md');
      git('commit', '-q', '-m', 'rename and move');
      const moved = new Date(git('log', '-1', '--format=%cI').trim()).getTime();
      expect(moved).toBeGreaterThan(oneDate);
      const after = fragmentsOn('HEAD', repo);
      expect(after.find(f => f.file === 'changelog.d/uno.md')?.mergedAt.getTime()).toBe(moved);
      expect(after.find(f => f.file === 'changelog.d/draft.md')?.mergedAt.getTime()).toBe(moved);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test('a signed commit read with log.showSignature on still gives its date', () => {
    const repo = mkdtempSync(join(tmpdir(), 'release-due-signed-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
      git('init', '-q');
      git('config', 'log.showSignature', 'true');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(repo, 'key')]);
      mkdirSync(join(repo, 'changelog.d'));
      writeFileSync(join(repo, 'changelog.d', 'signed.md'), 'signed\n');
      git('add', 'changelog.d');
      git('-c', 'gpg.format=ssh', '-c', `user.signingkey=${join(repo, 'key')}`, 'commit', '-q', '-S', '-m', 'signed');
      const [frag] = fragmentsOn('HEAD', repo);
      expect(frag?.mergedAt.getTime()).toBe(new Date(git('log', '-1', '--no-show-signature', '--format=%cI').trim()).getTime());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test('a date git log does not give as a date is refused, not counted', () => {
    const repo = mkdtempSync(join(tmpdir(), 'release-due-baddate-'));
    const path = process.env.PATH;
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
      git('init', '-q');
      mkdirSync(join(repo, 'changelog.d'));
      writeFileSync(join(repo, 'changelog.d', 'a.md'), 'a\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'a');
      const bin = join(repo, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), '#!/bin/sh\nfor a in "$@"; do [ "$a" = log ] && { echo not-a-date; exit 0; }; done\nPATH="$RELEASE_DUE_TEST_PATH" exec git "$@"\n', { mode: 0o755 });
      process.env.RELEASE_DUE_TEST_PATH = path;
      process.env.PATH = `${bin}:${path}`;
      expect(() => fragmentsOn('HEAD', repo)).toThrow(/gave no date for changelog\.d\/a\.md \("not-a-date"\)/);
    } finally {
      process.env.PATH = path;
      delete process.env.RELEASE_DUE_TEST_PATH;
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test('log.follow and core.quotePath in git config, and glob characters in a name, change neither a date nor the count', () => {
    const repo = mkdtempSync(join(tmpdir(), 'release-due-config-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
      git('init', '-q');
      git('config', 'log.follow', 'true');
      git('config', 'core.quotePath', 'true');
      mkdirSync(join(repo, 'changelog.d'));
      writeFileSync(join(repo, 'changelog.d', 'old.md'), 'old\n');
      writeFileSync(join(repo, 'changelog.d', 'café.md'), 'café\n');
      writeFileSync(join(repo, 'changelog.d', 'b[x].md'), 'b[x]\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'first');
      const first = new Date(git('log', '-1', '--format=%cI').trim()).getTime();
      Bun.sleepSync(1100);
      git('mv', 'changelog.d/old.md', 'changelog.d/new.md');
      writeFileSync(join(repo, 'changelog.d', 'bx.md'), 'bx\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'rename');
      const renamed = new Date(git('log', '-1', '--format=%cI').trim()).getTime();
      const frags = fragmentsOn('HEAD', repo);
      expect(frags.map(f => f.file).sort()).toEqual(['changelog.d/b[x].md', 'changelog.d/bx.md', 'changelog.d/café.md', 'changelog.d/new.md']);
      expect(frags.find(f => f.file === 'changelog.d/new.md')?.mergedAt.getTime()).toBe(renamed);
      expect(frags.find(f => f.file === 'changelog.d/b[x].md')?.mergedAt.getTime()).toBe(first);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test('--base takes a spaced or = value, and anything else is a usage error', () => {
    expect(baseArg([])).toBe('origin/main');
    expect(baseArg(['--base', 'origin/x'])).toBe('origin/x');
    expect(baseArg(['--base=origin/x'])).toBe('origin/x');
    for (const bad of [['--base'], ['--base='], ['--base', '--json'], ['--base=--json'], ['--bse', 'x'], ['origin/x'], ['--base', 'a', 'b']]) expect(baseArg(bad)).toBeNull();
  });
});
