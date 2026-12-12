/**
 * 1. Protects: `skills saves --refresh --after <bad cursor>` rejects the cursor
 *    before observation, so no pending edit is recorded.
 * 2. Fails when: the refresh observes an edit and only then validates the cursor.
 * 3. Uses scratch HOME, GBRAIN_HOME and CODEX_HOME folders only.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const roots: string[] = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

test('a rejected save cursor records no pending edit', () => {
  const tmpBase = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmpBase.startsWith(ROOT + '/') ? '/tmp' : tmpBase, 'saves-cursor-'));
  roots.push(root);
  const home = join(root, 'home'), gh = join(root, 'gh'), codex = join(root, 'codex'), cwd = join(root, 'work');
  const skill = join(codex, 'skills', 'paper-folding');
  for (const d of [home, gh, cwd, skill]) mkdirSync(d, { recursive: true });
  const write = (body: string) => writeFileSync(join(skill, 'SKILL.md'), `---\nname: paper-folding\ndescription: Make a crane.\n---\n${body}\n`);
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: gh, CODEX_HOME: codex, PATH: process.env.PATH ?? '' };
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(ROOT, 'src', 'cli.ts'), 'skills', 'saves', ...args, '--json'], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const refresh = ['--refresh', '--harness', 'codex'];
  write('Crease.');
  expect(run(...refresh, '--limit', '0').code).toBe(0);
  write('Crease twice.');
  const bad = run(...refresh, '--after', 'v1.invalid.-1');
  expect(bad.code).toBe(2);
  const events = (r: { out: string }) => (JSON.parse(r.out).saves as { event: string }[]).map((s) => s.event);
  const listed = run();
  expect(listed.code).toBe(0);
  expect(events(listed)).toEqual([]);
  const good = run(...refresh);
  expect(good.code).toBe(0);
  expect(events(good)).toEqual(['updated']);
});
