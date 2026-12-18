/**
 * Skillpack commands install into <workspace>/skills/<slug>/ and take the
 * workspace as the parent of the detected skills folder. With
 * $GBRAIN_SKILLS_DIR (the explicit override) pointing at a folder with another
 * name, `skillpack sync` wrote every bundled skill into a new sibling skills/
 * folder, reported them scaffolded, and left the configured folder, the one
 * list_skills serves, empty; `status` called every skill new.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function setup(folderName: string) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-skills-dir-name-'));
  dirs.push(root);
  const skillsDir = join(root, 'agent', folderName);
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(join(skillsDir, 'RESOLVER.md'), '# Resolver\n');
  const home = join(root, 'home');
  mkdirSync(home);
  return { root, skillsDir, home };
}

function gbrain(args: string[], home: string, skillsDir: string) {
  return spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, GBRAIN_HOME: home, HOME: home, GBRAIN_SKILLS_DIR: skillsDir, OPENCLAW_WORKSPACE: '' } });
}

describe('skillpack with $GBRAIN_SKILLS_DIR', () => {
  test('a folder not named skills is refused instead of filling a sibling skills/ folder', () => {
    const { root, skillsDir, home } = setup('agent-skills');
    const sync = gbrain(['skillpack', 'sync', '--json'], home, skillsDir);
    expect(sync.status).toBe(2);
    expect(sync.stderr).toContain(skillsDir);
    expect(existsSync(join(root, 'agent', 'skills'))).toBe(false);
    expect(readdirSync(skillsDir)).toEqual(['RESOLVER.md']);
    expect(gbrain(['skillpack', 'status', '--json'], home, skillsDir).status).toBe(2);
  }, 300_000);

  test('a folder named skills still works', () => {
    const { skillsDir, home } = setup('skills');
    const sync = gbrain(['skillpack', 'sync', '--dry-run', '--json'], home, skillsDir);
    expect(sync.status, sync.stderr).toBe(0);
    expect((JSON.parse(sync.stdout) as { scaffolded: string[] }).scaffolded.length).toBeGreaterThan(10);
  }, 300_000);
});
