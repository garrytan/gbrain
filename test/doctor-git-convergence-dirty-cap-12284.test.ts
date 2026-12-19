/**
 * #12284: `git_convergence` dates only the first 200 uncommitted changes of a checkout (in `git status` order), so a
 * stale change past them left the checkout `ok` ("no ... stale uncommitted changes"). The undated changes are now a
 * bound of the check, like a git timeout or the root limit (#7145): health unknown when nothing else is wrong, and a
 * "not every checkout was read" note beside other findings. 200 fresh changes alone stay ok, and so does the checkout
 * once the extra change is gone.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { gitConvergenceCheck } from '../src/commands/doctor/checks/git-convergence.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-git-convergence-cap-'));
const HOUR = 3_600_000;
let engine: PGLiteEngine;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}
/** A clone of a bare upstream with one pushed commit, every untracked file listed by `git status`. */
function checkout(name: string): string {
  const bare = join(dir, `${name}.git`), work = join(dir, name);
  git(dir, ['init', '-q', '--bare', bare]);
  git(dir, ['clone', '-q', bare, work]);
  git(work, ['config', 'user.email', 'example@example.invalid']);
  git(work, ['config', 'user.name', 'Example']);
  git(work, ['config', 'status.showUntrackedFiles', 'all']);
  writeFileSync(join(work, 'note.md'), 'first\n');
  git(work, ['add', '-A']); git(work, ['commit', '-q', '-m', 'first']); git(work, ['push', '-q', 'origin', 'HEAD']);
  git(work, ['branch', '--set-upstream-to', `origin/${git(work, ['branch', '--show-current'])}`]);
  return work;
}
function write(work: string, file: string, ageMs = 0) {
  writeFileSync(join(work, file), `${file}\n`);
  if (ageMs) { const at = (Date.now() - ageMs) / 1000; utimesSync(join(work, file), at, at); }
}
type Root = { root: string; dirty: number; undated_dirty?: number; status: string };

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('a stale change past the 200 dated ones is not certified: health unknown until it is gone', async () => {
  const work = checkout('many');
  for (let i = 0; i < 200; i++) write(work, `a${String(i).padStart(3, '0')}.md`);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('many','many',$1)", [work]);
  expect(await gitConvergenceCheck(engine)).toMatchObject({ name: 'git_convergence', status: 'ok' });

  write(work, 'z-old.md', 6 * 365 * 24 * HOUR);
  const check = await gitConvergenceCheck(engine);
  // On master: status ok, "1 Git checkout(s) have no unpushed commits or stale uncommitted changes".
  expect(check).toMatchObject({ name: 'git_convergence', status: 'warn', details: { health: 'unknown', reason: 'bound', bound: 'paths', exact: false, limit: 200 } });
  expect((check!.details as { roots: Root[] }).roots).toEqual([expect.objectContaining({ dirty: 201, undated_dirty: 1, status: 'ok' })]);
  expect(check!.message).toContain('Git convergence unknown');
  expect(check!.message).toContain(`1 uncommitted change(s) in ${work} past the first 200 were not dated`);
  expect(check!.message).toContain('0 other checkout(s)');

  rmSync(join(work, 'z-old.md'));
  const after = await gitConvergenceCheck(engine);
  expect(after).toMatchObject({ name: 'git_convergence', status: 'ok' });
  expect((after!.details as { roots: Root[] }).roots[0]!.undated_dirty).toBeUndefined();
  await engine.executeRaw("DELETE FROM sources WHERE id='many'");
});

test('beside a checkout that is already behind, the undated changes are named and the result is not exact', async () => {
  const many = checkout('many2'), stale = checkout('stale');
  for (let i = 0; i < 201; i++) write(many, `a${String(i).padStart(3, '0')}.md`);
  write(stale, 'draft.md', 10 * HOUR);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('many2','many2',$1),('stale','stale',$2)", [many, stale]);
  const check = await gitConvergenceCheck(engine);
  expect(check).toMatchObject({ name: 'git_convergence', status: 'warn', details: { exact: false, limit: 200 } });
  expect(check!.message).toContain(`${stale} (stale): 1 uncommitted change(s)`);
  expect(check!.message).toContain(`Not every checkout was read: 1 uncommitted change(s) in ${many} past the first 200 were not dated`);
  await engine.executeRaw("DELETE FROM sources WHERE id IN ('many2','stale')");
});
