/**
 * `gbrain skills check` (and `activate`, which refuses a failed check) capped
 * every SKILL.md at 16 KiB, while the documented rule is "16 KB unless
 * skills/skill-budgets.tsv gives it a ceiling" and skill health, doctor and CI
 * apply those ceilings. Nine bundled skills sit above 16 KiB within their
 * ceilings, so `gbrain skills evolve book-mirror` followed by `activate` was
 * refused with skill_md_too_large whatever the edit.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseSkillBudgets } from '../src/core/skill-health.ts';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const ceilings = parseSkillBudgets(readFileSync(join(REPO, 'skills', 'skill-budgets.tsv'), 'utf8')).rows;

function check(folder: string): { codes: string[]; messages: string[] } {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-check-budget-home-'));
  dirs.push(home);
  const run = spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), 'skills', 'check', folder, '--json'],
    { cwd: REPO, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GBRAIN_HOME: home, HOME: home } });
  const lint = (JSON.parse(run.stdout) as { lint: Array<{ code: string; level: string; message: string }> }).lint.filter(l => l.level === 'error');
  return { codes: lint.map(l => l.code), messages: lint.map(l => l.message) };
}

function skillFolder(name: string, bytes: number): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-check-budget-'));
  dirs.push(root);
  const dir = join(root, name);
  mkdirSync(dir);
  const head = `---\nname: ${name}\ndescription: Synthetic skill for the size check.\ntriggers:\n  - check the size of ${name}\n---\n\n# ${name}\n\n`;
  writeFileSync(join(dir, 'SKILL.md'), head + 'x'.repeat(bytes - Buffer.byteLength(head) - 1) + '\n');
  return dir;
}

describe('skills check size limit', () => {
  test('the bundled skills listed in skill-budgets.tsv pass at their size', () => {
    const over = [...ceilings.keys()].filter(name => check(join(REPO, 'skills', name)).codes.includes('skill_md_too_large'));
    expect(over).toEqual([]);
  }, 300_000);

  test('a copy of a budgeted skill gets its ceiling; any other skill keeps 16 KiB', () => {
    const max = ceilings.get('book-mirror')!.max;
    expect(check(skillFolder('book-mirror', max - 100)).codes).not.toContain('skill_md_too_large');
    expect(check(skillFolder('book-mirror', max + 100)).messages).toContain(`SKILL.md is ${max + 100} bytes; the limit is ${max}.`);
    expect(check(skillFolder('weekly-report', 17_000)).messages).toContain('SKILL.md is 17000 bytes; the limit is 16384.');
  }, 300_000);
});
