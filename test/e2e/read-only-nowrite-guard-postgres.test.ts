/**
 * Isolated Postgres 16 E2E proof for the shared read-only / preview / dry-run
 * no-write guard:
 * - Proves Postgres enforces SET TRANSACTION READ ONLY inside createReadOnlyEngine.transaction().
 * - Proves behind-schema CLI preview/dry-run commands (sync --dry-run, repair,
 *   embed --stale --dry-run, projections drain --dry-run, put --dry-run,
 *   call dry_run=true) never apply migrations or mutate rows on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import { hasPendingMigrations, LATEST_VERSION } from '../../src/core/migrate.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { createReadOnlyEngine, ReadOnlyEngineViolationError } from '../../src/core/read-only-engine.ts';
import { makeDoctorHome, runGbrain } from '../helpers/doctor-json-golden.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { withEnv } from '../helpers/with-env.ts';
import { assertSafeE2eDatabaseUrl, hasDatabase } from './helpers.ts';

const PENDING = String(LATEST_VERSION - 1);

async function withIsolatedPg(
  fn: (engine: PostgresEngine, invoke: (...args: string[]) => ReturnType<typeof runGbrain>) => Promise<void>,
) {
  const adminUrl = process.env.DATABASE_URL!;
  assertSafeE2eDatabaseUrl(adminUrl);
  const dbName = `gbrain_test_nowrite_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(adminUrl, { max: 1, prepare: false });
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  const database_url = url.toString();
  const h = makeDoctorHome('nowrite-pg');
  try {
    mkdirSync(join(h.home, '.gbrain'), { recursive: true });
    writeFileSync(
      join(h.home, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'postgres', database_url, embedding_disabled: true, ...LEGACY_EMBEDDING_CONFIG }),
      { mode: 0o600 },
    );
    const env = {
      DATABASE_URL: database_url,
      GBRAIN_DATABASE_URL: database_url,
      GBRAIN_DIRECT_DATABASE_URL: undefined,
      GBRAIN_NON_INTERACTIVE: '1',
      GBRAIN_BRAIN_ID: 'host',
    };
    const invoke = (...args: string[]) => runGbrain(h, args, env);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    try {
      await withEnv({ ...env, HOME: h.home, GBRAIN_HOME: h.home }, async () => {
        const engine = new PostgresEngine();
        try {
          await engine.connect({ database_url, poolSize: 2 });
          await fn(engine, invoke);
        } finally {
          await engine.disconnect();
        }
      });
    } finally {
      await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    }
  } finally {
    h.cleanup();
    await admin.end();
  }
}

describe.skipIf(!hasDatabase())('shared read-only / preview / dry-run no-write guard on Postgres', () => {
  test('createReadOnlyEngine enforces Postgres READ ONLY transactions and blocks all mutations', async () => {
    await withIsolatedPg(async (engine) => {
      await engine.initSchema();
      await engine.putPage('notes/pg-seed', { type: 'note', title: 'PG Seed', compiled_truth: 'Body', timeline: '' });

      const guarded = createReadOnlyEngine(engine, 'pg:e2e');
      // Verify PostgreSQL itself sets transaction_read_only = on inside guarded.transaction()
      const txRo = await guarded.transaction(async tx => {
        const rows = await tx.executeRaw<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro");
        return rows[0]?.ro;
      });
      expect(txRo).toBe('on');

      await expect(
        guarded.transaction(async tx => {
          await tx.setConfig('version', '1');
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      // Nested readProjectionSnapshot inside an enclosing read-only tx (after SELECT 1) must not trigger PG 25001,
      // and dry-run settleEmbeddingEffect must not run declarePersistenceProtocol or FOR UPDATE/FOR SHARE.
      const { readProjectionSnapshot } = await import('../../src/core/page-state/projections.ts');
      const { settleEmbeddingEffect } = await import('../../src/core/persistence/embedding-settlement.ts');
      const seeded = await engine.getPage('notes/pg-seed');
      expect(seeded?.slug).toBe('notes/pg-seed');
      await guarded.transaction(async tx => {
        await tx.executeRaw('SELECT 1');
        const snap = await readProjectionSnapshot(tx, 'notes/pg-seed', seeded!.source_id, { allowUnsealed: true });
        expect(snap?.snapshot.page.slug).toBe('notes/pg-seed');
        await tx.executeRaw('SET LOCAL cursor_tuple_fraction = 1');
        await tx.executeRaw("DECLARE sync_pass_pages NO SCROLL CURSOR FOR SELECT slug FROM pages WHERE slug = $1", ['notes/pg-seed']);
        const fetched = await tx.executeRaw<{ slug: string }>('FETCH 10 FROM sync_pass_pages');
        expect(fetched.map(r => r.slug)).toEqual(['notes/pg-seed']);
        await tx.executeRaw('CLOSE sync_pass_pages');
      });
      const settled = await settleEmbeddingEffect(guarded, { effect_id: '999999', state: 'failed', attempts: 1 }, { dryRun: true, config: null, hostId: 'host-example' });
      expect(settled).toEqual({ outcome: 'changed_since_preview' });
    });
  }, 120_000);

  test('behind-schema preview and dry-run CLI commands leave Postgres schema and rows untouched', async () => {
    await withIsolatedPg(async (engine, invoke) => {
      await engine.initSchema();
      await engine.putPage('notes/pg-seed', { type: 'note', title: 'PG Seed', compiled_truth: 'Body', timeline: '' });
      await engine.setConfig('version', PENDING);
      expect(await hasPendingMigrations(engine)).toBe(true);

      const snapshot = async () => ({
        version: await engine.getConfig('version'),
        pages: await engine.executeRaw('SELECT id, slug, source_id, compiled_truth FROM pages ORDER BY id'),
        config: await engine.executeRaw('SELECT key, value FROM config ORDER BY key'),
      });
      const before = await snapshot();

      for (const item of [
        { args: ['sync', '--dry-run', '--json'], allowedExits: [0, 1] },
        { args: ['repair', '--dry-run', '--json'], allowedExits: [0] },
        { args: ['embed', '--stale', '--dry-run', '--json'], allowedExits: [0] },
        { args: ['projections', 'drain', '--dry-run', '--json'], allowedExits: [0] },
        { args: ['put', 'notes/pg-should-not-write', '--content', '# No\n\nBody', '--dry-run', '--json'], allowedExits: [0] },
        { args: ['call', 'put_page', JSON.stringify({ slug: 'notes/pg-call-no-write', content: '# No\n\nBody', dry_run: true })], allowedExits: [0] },
        { args: ['call', 'correct', JSON.stringify({ rule: 'Always keep dry runs read-only.', scope: 'me', dry_run: true })], allowedExits: [0] },
        { args: ['call', 'rate_answer', JSON.stringify({ answer_id: 'ans_01J00000000000000000000000', rating: 5, dry_run: true })], allowedExits: [2] },
      ]) {
        const res = await invoke(...item.args);
        expect({ args: item.args, ok: item.allowedExits.includes(res.exitCode), exitCode: res.exitCode, stderr: res.stderr.slice(0, 300) }).toEqual({
          args: item.args,
          ok: true,
          exitCode: res.exitCode,
          stderr: res.stderr.slice(0, 300),
        });
        expect({ args: item.args, combined: res.stdout + res.stderr }).toEqual({
          args: item.args,
          combined: expect.not.stringContaining('Read-only engine refused'),
        });
        expect({ args: item.args, state: await snapshot() }).toEqual({ args: item.args, state: before });
      }
    });
  }, 240_000);
});
