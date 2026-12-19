/**
 * `gbrain doctor --fix --json` reports the SKILL.md edits it made (or proposes, under --dry-run) on the
 * resolver_health check, as `details.auto_fix`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with --json, the doctor document names every skill file --fix rewrote (mode `applied`), the pattern,
 *    and the block before and after; under --dry-run the same list comes back as `proposed` and nothing on disk
 *    changes; a refused install-path run says `refused`. Without --fix the check carries no auto_fix.
 * 2. Fails when: the report stays in `ctx.autoFixReport`, which nothing reads, while printAutoFixReport returns
 *    early for --json. An agent running `gbrain doctor --fix --json` (the maintain skill's routine) then gets a
 *    document with no trace of the SKILL.md files it just rewrote, and `--fix --dry-run --json` previews nothing.
 * 3. Existing coverage: test/dry-fix.test.ts drives autoFixDryViolations directly; no test reads doctor's JSON
 *    after --fix.
 * 4. Seams: none. buildChecks with no engine (the filesystem checks), on a git-backed skills fixture, as the
 *    doctor CLI runs them.
 */
import { describe, expect, test } from 'bun:test';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChecks } from '../src/commands/doctor.ts';
import { withEnv } from './helpers/with-env.ts';

const SKILL = '---\nname: linker\ndescription: Link entities.\n---\n\n# Linker\n\nIntro paragraph.\n\n'
  + 'Follow the Iron Law: always back-link every entity you mention.\n\n## Steps\n\n- step one\n';

async function withSkills<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-doctor-fix-json-'));
  const dir = join(root, 'skills');
  try {
    mkdirSync(join(dir, 'linker'), { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ skills: [{ name: 'linker', path: 'linker/SKILL.md' }] }, null, 2));
    writeFileSync(join(dir, 'linker', 'SKILL.md'), SKILL);
    execSync('git init --quiet && git config user.email t@example.invalid && git config user.name t && git add -A && git commit --quiet -m init', { cwd: dir });
    return await withEnv({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SKILLS_DIR: undefined, OPENCLAW_WORKSPACE: undefined }, () => fn(dir));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const resolverHealth = async (args: string[]) => (await buildChecks(null, args)).find((c) => c.name === 'resolver_health');

describe('doctor --fix --json carries the auto-fix report', () => {
  test('--fix --json: the rewritten skill file is named on resolver_health', async () => {
    await withSkills(async (dir) => {
      const check = await resolverHealth(['--fix', '--json', '--fast', '--skills-dir', dir]);
      const autoFix = check?.details?.auto_fix as { mode: string; fixed: Array<Record<string, unknown>> } | undefined;
      expect(readFileSync(join(dir, 'linker', 'SKILL.md'), 'utf-8')).not.toBe(SKILL);
      expect(autoFix?.mode).toBe('applied');
      expect(autoFix?.fixed).toHaveLength(1);
      expect(autoFix?.fixed[0]).toMatchObject({ skill: 'linker', path: join(dir, 'linker', 'SKILL.md'), pattern: 'Iron Law back-linking', status: 'applied' });
      expect(String(autoFix?.fixed[0]?.before)).toContain('Iron Law');
      expect(String(autoFix?.fixed[0]?.after)).toContain('Convention');
    });
  });

  test('--fix --dry-run --json: the proposal is reported and the file is untouched', async () => {
    await withSkills(async (dir) => {
      const check = await resolverHealth(['--fix', '--dry-run', '--json', '--fast', '--skills-dir', dir]);
      const autoFix = check?.details?.auto_fix as { mode: string; fixed: unknown[] } | undefined;
      expect(readFileSync(join(dir, 'linker', 'SKILL.md'), 'utf-8')).toBe(SKILL);
      expect(autoFix?.mode).toBe('proposed');
      expect(autoFix?.fixed).toHaveLength(1);
    });
  });

  test('control: without --fix there is no auto_fix and nothing changes', async () => {
    await withSkills(async (dir) => {
      const check = await resolverHealth(['--json', '--fast', '--skills-dir', dir]);
      expect(check?.details?.auto_fix).toBeUndefined();
      expect(readFileSync(join(dir, 'linker', 'SKILL.md'), 'utf-8')).toBe(SKILL);
    });
  });
});
