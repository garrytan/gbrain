/**
 * `gbrain skillpack scaffold a b c` scaffolded `a` and ignored the other names
 * (exit 0). The advisor's uninstalled-bundled finding, the post-upgrade
 * advisory and init's skills_scaffold decision all print or run exactly that
 * form for the missing recommended skills, so accepting them installed one
 * skill per run while the advisory kept counting the rest as missing.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function workspace(): { root: string; skills: string } {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-names-'));
  dirs.push(root);
  mkdirSync(join(root, 'skills'));
  writeFileSync(join(root, 'skills', 'RESOLVER.md'), '# Resolver\n');
  return { root, skills: join(root, 'skills') };
}

function scaffold(ws: string, ...names: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-scaffold-names-home-'));
  dirs.push(home);
  return spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), 'skillpack', 'scaffold', ...names, '--workspace', ws, '--json'],
    { cwd: REPO, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GBRAIN_HOME: home, HOME: home } });
}

describe('skillpack scaffold with several names', () => {
  test('every bundled name is scaffolded', () => {
    const ws = workspace();
    const run = scaffold(ws.root, 'ask-user', 'query', 'brain-ops');
    expect(run.status, run.stderr).toBe(0);
    expect(['ask-user', 'query', 'brain-ops'].filter(s => !existsSync(join(ws.skills, s, 'SKILL.md')))).toEqual([]);
  }, 300_000);

  test('a name that is not a bundled skill refuses the whole run before writing', () => {
    const ws = workspace();
    const run = scaffold(ws.root, 'ask-user', 'no-such-skill');
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('no-such-skill');
    expect(existsSync(join(ws.skills, 'ask-user'))).toBe(false);
  }, 300_000);
});
