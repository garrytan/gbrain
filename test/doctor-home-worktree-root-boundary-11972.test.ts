/**
 * #11972: home_dir_in_worktree walks up from the gbrain home's parent until $HOME. With $HOME the filesystem root
 * (a service account or a container user with HOME=/), the containment gate compared against `//`, so the walk never
 * started and a brain inside a git checkout graded ok. The root now bounds the walk like any other home; a home that
 * does not contain the gbrain home still skips it.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHomeDirInWorktreeCheck } from '../src/commands/doctor/checks/home-worktree.ts';

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'gbrain-home-root-')); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

test('a gbrain home inside a checkout warns with $HOME at the checkout root and at the filesystem root', () => {
  const repo = join(scratch, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const gbrainHome = join(repo, 'notes', '.gbrain');
  mkdirSync(gbrainHome, { recursive: true });

  expect(buildHomeDirInWorktreeCheck(gbrainHome, repo, true)).toMatchObject({ status: 'warn', message: expect.stringContaining(`worktree at ${repo}`) });
  // On master: ok, "gbrain home is outside any enclosing git worktree."
  expect(buildHomeDirInWorktreeCheck(gbrainHome, '/', true)).toMatchObject({ status: 'warn', message: expect.stringContaining(`worktree at ${repo}`) });
  expect(buildHomeDirInWorktreeCheck(gbrainHome, '//', true).status).toBe('warn');
  // A home beside the checkout does not bound a walk from inside it.
  const sibling = join(scratch, 'other');
  mkdirSync(sibling);
  expect(buildHomeDirInWorktreeCheck(gbrainHome, sibling, true).status).toBe('ok');
});
