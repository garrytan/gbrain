/**
 * A file called `a [final].md` is a pattern to Git: it also matches `a f.md`. Every place that asks Git about one page's
 * file, and every command a person is told to run, means that file alone.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFrontmatter } from '../src/commands/frontmatter.ts';
import { classicFileHoldFix } from '../src/core/classic-file-holds.ts';
import { renderCommitPushHelper } from '../src/core/commit-push-helper.ts';
import { gitPathState } from '../src/core/facts/fence-write.ts';
import { shownPathspecs } from '../src/core/git-env.ts';
import { inSyncableTree } from '../src/core/persistence/detached-pages.ts';
import { fileCommitEvidence, fileCommitEvidenceBatch } from '../src/core/repair/file-drift-compare.ts';
import { missingFileRoute } from '../src/core/persistence/reconcile-state.ts';
import { ghostKeptDetail, skillPathRestore, WORKTREE_ONLY_CODE } from '../src/core/repair/ghost-pages.ts';

const NAMED = 'notes/a [final].md', SIBLING = 'notes/a f.md';
let root = '';
const git = (args: string[], date?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } }).trim();
const write = (path: string, text: string) => writeFileSync(join(root, path), text);
const read = (path: string) => readFileSync(join(root, path), 'utf8');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-bracket-git-'));
  mkdirSync(join(root, 'notes'));
  git(['init', '-q']);
  write(NAMED, 'named\n'); write(SIBLING, 'sibling\n');
  git(['add', '-A']); git(['commit', '-qm', 'both'], '2026-01-01T00:00:00Z');
  write(SIBLING, 'sibling, newer\n');
  git(['commit', '-qam', 'the sibling alone'], '2026-06-01T00:00:00Z');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a file name in square brackets means that file alone', () => {
  test('the age of a file that decides whether it may replace a page is its own, not its sibling\'s', () => {
    write(SIBLING, 'sibling, not committed\n');
    for (const evidence of [fileCommitEvidence(root, NAMED), fileCommitEvidenceBatch(root, [NAMED]).get(NAMED)!]) {
      expect(new Date(evidence.committed_at!).toISOString()).toBe('2026-01-01T00:00:00.000Z');
      expect(evidence.uncommitted).toBe(false);
    }
  });

  test('a sibling\'s uncommitted edit is not the page\'s', () => {
    write(SIBLING, 'sibling, not committed\n');
    expect(gitPathState(root, join(root, NAMED))).toBe('clean');
  });

  test('an ignored file is not in the synced tree because its sibling is', () => {
    write('.gitignore', '/notes/b \\[final\\].md\n');
    write('notes/b f.md', 'sibling\n'); write('notes/b [final].md', 'ignored\n');
    expect(inSyncableTree(join(root, 'notes/b f.md'))).toBe(true);
    expect(inSyncableTree(join(root, 'notes/b [final].md'))).toBe(false);
  });

  test('the commands that restore one file leave the sibling\'s uncommitted edit alone', () => {
    const fix = classicFileHoldFix({ source_id: 'default', path: NAMED, code: 'absent_from_worktree', meta: { reason: 'deleted_locally' } } as never);
    const between = (text: string, before: string, after: string) => { const at = text.indexOf(before); expect(at).toBeGreaterThan(-1); return text.slice(at, text.indexOf(after, at)); };
    const inRoot = (command: string) => execFileSync('bash', ['-c', command], { cwd: root });
    const printed = /\((git -C <checkout> restore -- [^)]*\).*?'?)\) and the next sync/.exec(fix.user_message!)![1]!;
    for (const run of [
      () => execFileSync('git', fix.argv!.slice(1).map(arg => arg === '<checkout>' ? root : arg)),
      () => execFileSync('bash', ['-c', printed.replace('<checkout>', root)]),
      () => execFileSync('bash', ['-c', skillPathRestore(root, { path: NAMED } as never)]),
      () => inRoot(between(ghostKeptDetail(WORKTREE_ONLY_CODE, { path: NAMED, slug: 'notes/a-final' } as never, root), 'git -C ', ' and sync the source')),
      () => inRoot(between(missingFileRoute('default', 'notes/a-final', NAMED, 'in_head'), 'git checkout HEAD', ') and sync')),
      () => inRoot(between(missingFileRoute('default', 'notes/a-final', NAMED, 'unknown' as never), 'git checkout HEAD', ') or commit')),
    ]) {
      write(SIBLING, 'sibling, not committed\n'); rmSync(join(root, NAMED));
      run();
      expect([read(NAMED), read(SIBLING)]).toEqual(['named\n', 'sibling, not committed\n']);
    }
  });

  test('the command that stages a repaired file stages no sibling', async () => {
    const unquoted = '---\ntitle: a: b\n---\nbody\n';
    write(NAMED, unquoted); git(['add', '-A']);
    write(NAMED, '---\ntitle: "a: b"\n---\nbody\n'); write(SIBLING, 'sibling, not staged\n');
    const said: string[] = [], exit = process.exitCode;
    const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { said.push(args.join(' ')); });
    try { await runFrontmatter(['validate', '--staged'], { cwd: root }); } finally { log.mockRestore(); process.exitCode = exit ?? 0; }
    const command = /(git add .+)$/m.exec(said.join('\n'))![1]!;
    execFileSync('bash', ['-c', command], { cwd: root });
    expect(git(['diff', '--name-only', '-z']).split('\0').filter(Boolean)).toEqual([SIBLING]);
    expect(git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean)).toEqual([NAMED]);
  });

  test('the commit helper a brain carries commits the named file and says so', () => {
    const origin = mkdtempSync(join(tmpdir(), 'gbrain-bracket-origin-')), helper = join(origin, 'helper.sh');
    try {
      execFileSync('git', ['init', '-q', '--bare', join(origin, 'o.git')]);
      git(['remote', 'add', 'origin', join(origin, 'o.git')]); git(['push', '-q', 'origin', 'HEAD']);
      writeFileSync(helper, renderCommitPushHelper());
      write(NAMED, 'named, newer\n'); write(SIBLING, 'sibling, not committed\n');
      const run = spawnSync('bash', [helper, 'the named file', NAMED], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: origin, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' } });
      expect([run.status, run.stderr.includes('commit_paths_skipped')]).toEqual([4, false]);
      expect(git(['show', '--name-only', '--format=', '-z', 'HEAD']).split('\0').filter(Boolean)).toEqual([NAMED]);
    } finally { rmSync(origin, { recursive: true, force: true }); }
  });

  test('an ordinary name is shown as it is', () => {
    expect(shownPathspecs(['notes/a b.md', ':x.md', 'notes/*.md'])).toEqual(['notes/a b.md', ':(literal):x.md', ':(literal)notes/*.md']);
  });
});
