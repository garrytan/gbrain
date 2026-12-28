/**
 * GST-4182 A5b/A5c, Postgres side of test/init-first-value.test.ts: a fresh
 * `gbrain init --url` on an empty content database finishes the setup
 * migrations with their effects, passes the first-run memory check on a
 * throwaway PGLite check brain, and leaves no check fact in the user's
 * Postgres brain.
 *
 * Runs against a scratch database created from DATABASE_URL so the shared E2E
 * database's content cannot make the install look non-fresh.
 *
 * Run: DATABASE_URL=... bun test test/e2e/init-first-value-postgres.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeE2E = DATABASE_URL ? describe : describe.skip;
const REPO_ROOT = join(import.meta.dir, '..', '..');

describeE2E('init on Postgres: setup migrations and the first-run memory check (GST-4182 A5)', () => {
  let admin: ReturnType<typeof postgres> | undefined;
  let scratchName = '';
  let scratchUrl = '';
  let root = '';

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    scratchName = `gbrain_test_init_first_value_${randomUUID().replaceAll('-', '')}`;
    admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
    await admin.unsafe(`CREATE DATABASE ${scratchName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${scratchName}`;
    scratchUrl = url.toString();
    root = mkdtempSync(join(tmpdir(), 'gbrain-init-first-value-pg-'));
  }, 60_000);

  afterAll(async () => {
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`);
      await admin.end();
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('a fresh install: none pending with their effects, a passed check, no check fact in the Postgres brain', async () => {
    const home = join(root, 'home');
    const tmp = join(root, 'tmp');
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, TMPDIR: tmp, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    const r = Bun.spawnSync(['bun', '--no-env-file', join(REPO_ROOT, 'src', 'cli.ts'), 'init', '--url', scratchUrl, '--non-interactive', '--no-embedding', '--json'],
      { env, cwd: home, stdout: 'pipe', stderr: 'pipe', timeout: 240_000 });
    const stderr = r.stderr.toString();
    expect(r.exitCode, stderr).toBe(0);
    const doc = JSON.parse(r.stdout.toString());
    expect(doc.engine).toBe('postgres');
    expect(doc.first_value).toMatchObject({ setup_migrations: { pending: [] }, memory_check: { status: 'passed', check_brain_deleted: true } });
    expect(stderr).toMatch(/\[init\] Migrations: \d+ recorded as not needed on a new brain; \d+ setup migration\(s\) applied by init without installing services \([^)]+\); none pending\./);
    expect(JSON.parse(readFileSync(join(home, '.gbrain', 'preferences.json'), 'utf8')).minion_mode).toBe('pain_triggered');
    const ledger = readFileSync(join(home, '.gbrain', 'migrations', 'completed.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(ledger.find((e: { version: string; fresh_install?: boolean }) => e.version === '0.53.0' && !e.fresh_install)?.phases?.[0]?.name).toBe('content-checkpoints');
    expect(readdirSync(tmp).filter(n => n.startsWith('gbrain-first-run-check-'))).toEqual([]);

    const sql = postgres(scratchUrl, { max: 1, prepare: false });
    try {
      const [{ n }] = await sql.unsafe<{ n: number }[]>("SELECT count(*)::int AS n FROM facts WHERE fact LIKE '%first-run memory check%' OR source = 'install-check'");
      expect(n).toBe(0);
    } finally {
      await sql.end();
    }
  }, 300_000);
});
