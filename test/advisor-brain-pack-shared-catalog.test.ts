/**
 * The advisor's uninstalled-brain-pack finding tells the agent to copy a
 * brain-resident pack into the workspace with `gbrain skillpack scaffold`.
 * Every new brain's content root is such a pack (gbrain-memory, published
 * through the shared skill catalog that list_skills and get_skill already
 * serve), so a fresh `gbrain init` got "Brain source "default" ships 3 skills
 * you haven't installed (gbrain-memory)" and a fix that makes legacy copies of
 * the same skills. A pack the catalog does not publish keeps its finding.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInitBrainPack } from '../src/core/skillpack/init-brain-pack.ts';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function cli(root: string, home: string) {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_HOME: home, HOME: home, GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0' };
  for (const key of ['GBRAIN_SOURCE', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SKILLS_DIR', 'OPENCLAW_WORKSPACE']) delete env[key];
  return (...args: string[]) => spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), ...args],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env: env as NodeJS.ProcessEnv });
}

describe('advisor uninstalled-brain-pack on a brain with the shared skill catalog', () => {
  test('the packaged pack the catalog serves is not reported; another source pack still is', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-advisor-shared-'));
    dirs.push(root);
    const gbrain = cli(root, join(root, 'home'));
    const init = gbrain('init', '--pglite', '--non-interactive', '--no-embedding', '--skip-embed-check');
    expect(init.status, init.stderr).toBe(0);
    const pack = join(root, 'deal');
    runInitBrainPack({ targetDir: pack, name: 'deal-brain', firstSkillSlug: 'diligence' });
    expect(gbrain('sources', 'add', 'deal', '--path', pack).status).toBe(0);

    const advisor = gbrain('advisor', '--json');
    const findings = (JSON.parse(advisor.stdout) as { findings: Array<{ id: string; collector: string }> }).findings;
    expect(findings.filter(f => f.collector === 'uninstalled-brain-pack').map(f => f.id))
      .toEqual(['uninstalled_brain_pack:deal:deal-brain']);
  }, 300_000);
});
