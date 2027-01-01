/**
 * Every job of e2e.yml with a Postgres service turns crash protection off before its first database work, and
 * persistence-validation.yml, whose suites prove what survives a crash, never does. The script refuses outside CI.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const root = join(import.meta.dir, '..', '..');
interface Step { name?: string; run?: string; env?: Record<string, string> }
const jobs = (file: string) => Object.entries((load(readFileSync(join(root, '.github/workflows', file), 'utf8')) as {
  jobs: Record<string, { services?: { postgres?: unknown }; steps?: Step[] }>;
}).jobs);
const RUN = 'bun scripts/ci-postgres-durability.ts';

describe('throwaway Postgres without crash protection', () => {
  test('each e2e.yml job with a Postgres service switches it over before any step uses a database', () => {
    const withServer = jobs('e2e.yml').filter(([, job]) => job.services?.postgres);
    expect(withServer.length).toBeGreaterThanOrEqual(9);
    for (const [name, job] of withServer) {
      const at = job.steps!.findIndex(step => step.run === RUN);
      expect(at, name).toBeGreaterThan(0);
      const earlier = job.steps!.slice(0, at).filter(step => /postgres(ql)?:\/\/|psql/.test((step.run ?? '') + JSON.stringify(step.env ?? {})));
      expect(earlier, name).toEqual([]);
    }
    for (const [name, job] of jobs('e2e.yml')) if (!job.services?.postgres) expect(job.steps?.some(step => step.run === RUN), name).toBeFalsy();
  });

  test('persistence-validation.yml keeps the real settings', () => {
    for (const [name, job] of jobs('persistence-validation.yml')) expect(job.steps?.some(step => step.run?.includes('ci-postgres-durability')), name).toBeFalsy();
  });

  test('the script refuses outside GitHub Actions', () => {
    const run = Bun.spawnSync([process.execPath, 'scripts/ci-postgres-durability.ts'], { cwd: root, env: { ...process.env, GITHUB_ACTIONS: '' }, stderr: 'pipe' });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain('refusing outside GitHub Actions');
  });
});
