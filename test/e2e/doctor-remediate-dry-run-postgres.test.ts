import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { hasPendingMigrations, LATEST_VERSION } from '../../src/core/migrate.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { makeDoctorHome, runGbrain, type GbrainRun } from '../helpers/doctor-json-golden.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { withEnv } from '../helpers/with-env.ts';
import { assertSafeE2eDatabaseUrl, hasDatabase } from './helpers.ts';

const PENDING = String(LATEST_VERSION - 1);
type Doctor = (...args: string[]) => Promise<GbrainRun>;

async function withDatabase(fn: (engine: PostgresEngine, doctor: Doctor) => Promise<void>) {
  const adminUrl = process.env.DATABASE_URL!;
  assertSafeE2eDatabaseUrl(adminUrl);
  const name = `gbrain_test_doctor_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(adminUrl, { max: 1, prepare: false });
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const database_url = url.toString();
  const h = makeDoctorHome('remediate-postgres');
  try {
    mkdirSync(join(h.home, '.gbrain'), { recursive: true });
    writeFileSync(join(h.home, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'postgres', database_url, embedding_disabled: true, ...LEGACY_EMBEDDING_CONFIG,
    }), { mode: 0o600 });
    const env = { DATABASE_URL: database_url, GBRAIN_DATABASE_URL: database_url, GBRAIN_DIRECT_DATABASE_URL: undefined,
      GBRAIN_NON_INTERACTIVE: '1', GBRAIN_BRAIN_ID: 'host' };
    const doctor: Doctor = (...args) => runGbrain(h, ['doctor', ...args, '--json'], env);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    try {
      await withEnv({ ...env, HOME: h.home, GBRAIN_HOME: h.home }, async () => {
        const engine = new PostgresEngine();
        try {
          await engine.connect({ database_url, poolSize: 2 });
          await fn(engine, doctor);
        } finally {
          await engine.disconnect();
        }
      });
    } finally {
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  } finally {
    h.cleanup();
    await admin.end();
  }
}

async function pendingState(engine: PostgresEngine) {
  expect(await engine.getConfig('version')).toBe(PENDING);
  expect(await hasPendingMigrations(engine)).toBe(true);
  return {
    pages: await engine.executeRaw('SELECT * FROM pages ORDER BY id'),
    timeline: await engine.executeRaw('SELECT * FROM timeline_entries ORDER BY id'),
    jobs: await engine.executeRaw('SELECT * FROM minion_jobs ORDER BY id'),
    facts: await engine.executeRaw('SELECT * FROM facts ORDER BY id'),
    config: await engine.executeRaw('SELECT * FROM config ORDER BY key'),
  };
}

test.skipIf(!hasDatabase())('doctor previews the pending Postgres schema and stale lock before --fix handles both', async () => {
  await withDatabase(async (engine, doctor) => {
    await engine.initSchema();
    await engine.setConfig('version', PENDING);
    await engine.executeRaw(`INSERT INTO gbrain_cycle_locks(id, holder_pid, holder_host, acquired_at, ttl_expires_at)
      VALUES ('gbrain-sync:preview-example', $1, $2, now() - interval '2 hours', now() - interval '1 hour')`,
    [spawnSync('true').pid, hostname()]);
    const locks = () => engine.executeRaw("SELECT id FROM gbrain_cycle_locks WHERE id = 'gbrain-sync:preview-example'");
    const before = await pendingState(engine);
    const preview = await doctor('--fix', '--dry-run');
    expect(await pendingState(engine)).toEqual(before);
    expect(await locks()).toHaveLength(1);
    expect(preview.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ name: 'schema_version', status: 'warn' }),
      expect.objectContaining({ name: 'stale_locks', status: 'warn' }),
    ]) });

    const applied = await doctor('--fix');
    expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
    expect(await locks()).toHaveLength(0);
    expect(applied.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ name: 'stale_locks', status: 'ok', message: expect.stringContaining('Reaped 1') }),
    ]) });
  });
}, 180_000);

describe.skipIf(!hasDatabase())('doctor --remediate --dry-run on Postgres (#11523)', () => {
  test('only approved remediation migrates and materializes the timeline', async () => {
    await withDatabase(async (engine, doctor) => {
      await engine.initSchema();
      await engine.putPage('notes/sample-history', { type: 'note', title: 'Sample history', compiled_truth: 'Body with history.', timeline: '' });
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail)
        SELECT id,'2026-07-01','legacy','A database-only event','' FROM pages WHERE slug='notes/sample-history'`);
      await engine.executeRaw("INSERT INTO links(from_page_id,to_page_id) SELECT id,id FROM pages WHERE slug='notes/sample-history'");
      await engine.setConfig('version', PENDING);
      const before = await pendingState(engine);

      for (const extra of [[], ['--yes', '--include-repairs']]) {
        const preview = await doctor('--remediate', '--dry-run', ...extra);
        expect(preview.exitCode).toBe(0);
        const step = extra.length ? 'repair:timeline' : 'extract.stale';
        expect(preview.json).toMatchObject({ repairs_completed: 0, submitted: expect.arrayContaining([
          expect.objectContaining({ id: step, status: 'dry_run', job_id: null }),
        ]) });
        expect(await pendingState(engine)).toEqual(before);
      }

      const plan = await doctor('--remediation-plan', '--no-embed');
      expect(plan.exitCode).toBe(0);
      const { plan_hash } = plan.json as { plan_hash: string };
      expect(plan_hash).toBeString();
      expect(await pendingState(engine)).toEqual(before);

      const applied = await doctor('--remediate', '--yes', '--include-repairs', '--no-embed', '--expect', plan_hash, '--max-usd', '1');
      expect(applied.exitCode).toBe(0);
      expect(applied.json).toMatchObject({ repairs: expect.arrayContaining([
        expect.objectContaining({ kind: 'timeline', status: 'completed', applied: 1 }),
      ]) });
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await hasPendingMigrations(engine)).toBe(false);
      const [page] = await engine.executeRaw<{ timeline: string }>("SELECT timeline FROM pages WHERE slug='notes/sample-history'");
      expect(page.timeline).toContain('A database-only event');
    });
  }, 180_000);

  test('a dry run leaves an empty database empty, but ordinary doctor creates the schema', async () => {
    await withDatabase(async (engine, doctor) => {
      const schema = async () => (await engine.executeRaw(
        "SELECT to_regclass('public.pages')::text AS pages, to_regclass('public.config')::text AS config"))[0];
      const empty = { pages: null, config: null };
      expect(await schema()).toEqual(empty);
      const preview = await doctor('--remediate', '--dry-run');
      expect(preview.exitCode).not.toBe(0);
      expect(preview.stdout + preview.stderr).not.toMatch(/unknown flag|brain_missing/i);
      expect(await schema()).toEqual(empty);
      await doctor();
      expect(await schema()).toEqual({ pages: 'pages', config: 'config' });
    });
  }, 180_000);
});
