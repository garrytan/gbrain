import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { DELETION_INVENTORY_BY_TABLE } from '../../src/core/deletion-inventory.ts';
import { runMigrations } from '../../src/core/migrate.ts';
import { GNOSIS_PRIVATE_ROLLBACK_SQL, GNOSIS_PRIVATE_SCHEMA_SQL, privateTables } from '../../src/core/gnosis/schema.ts';
import { v352 } from '../../src/core/schema-migrations/v352-gnosis-private-store.ts';
import { digest } from '../../src/core/persistence/digest.ts';
import { catalogGoldenView, flattenGoldenView, CATALOG_CONFIGS, withCatalogConfig } from '../helpers/schema-catalog.ts';
import { diffCatalogSnapshots, formatCatalogDiffForFailure, snapshotCatalog, type CatalogSnapshot } from '../helpers/schema-diff.ts';

const GNOSIS_FUNCTIONS = [
  'gnosis_fence_classic',
  'gnosis_refuse_rewrite',
  'gnosis_track_grant',
  'gnosis_track_origin',
  'gnosis_track_policy',
  'gnosis_track_readers',
] as const;

const PRE_GNOSIS_VERSION = String(v352.version - 1);

export async function openColdPglite(): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
}

async function captureRawCatalog(engine: BrainEngine): Promise<CatalogSnapshot> {
  return snapshotCatalog(sql => engine.executeRaw(sql));
}

async function assertCatalogEqual(actual: Map<string, string>, expected: Map<string, string>, label: string): Promise<void> {
  assert.equal(actual.size, expected.size, `${label}: catalog size mismatch (${actual.size} vs ${expected.size})`);
  for (const [name, line] of expected) {
    assert.equal(actual.get(name), line, `${label}: ${name}`);
  }
}

function assertSnapshotEquivalent(actual: CatalogSnapshot, expected: CatalogSnapshot, label: string, compareOrdinals = false): void {
  const diff = diffCatalogSnapshots(expected, actual, { compareOrdinals });
  if (diff.length > 0) {
    throw new Error(`${label} catalog diff:\n${formatCatalogDiffForFailure(diff)}`);
  }
}

export async function catalogCandidate(open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>) {
  const signatures = new Set<string>();
  for (const config of CATALOG_CONFIGS) await withCatalogConfig(config, async () => {
    const { engine, close } = await open();
    try {
      const key = `${engine.kind}-engine-init-${config.name}`;
      const path = join(import.meta.dir, '../fixtures/goldens/catalog', `${key}.json`);
      const golden = flattenGoldenView(JSON.parse(readFileSync(path, 'utf8')).golden);
      const installedSnapshot = await captureRawCatalog(engine);
      const installed = flattenGoldenView(catalogGoldenView(installedSnapshot));
      await assertCatalogEqual(installed, golden, key);

      const columns = await engine.executeRaw<{ t: string; c: string }>(
        `SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema='public'
          AND table_name=ANY($1::text[]) AND udt_name=ANY($2::text[]) ORDER BY 1,2`,
        [[...privateTables], ['text', 'varchar', 'bpchar', 'jsonb', 'json', 'bytea', '_text', '_varchar', 'tsvector', 'vector', 'halfvec']],
      );
      const expectedColumns = privateTables
        .flatMap(table => {
          const entry = DELETION_INVENTORY_BY_TABLE.get(table);
          assert(entry, `Missing deletion inventory entry for ${table}`);
          return entry.columns.map(col => `${table}.${col}`);
        })
        .sort();
      assert.deepEqual(columns.map(x => `${x.t}.${x.c}`).sort(), expectedColumns);

      const relations = await engine.executeRaw<{ name: string; rls: boolean }>(
        `SELECT relname AS name, relrowsecurity AS rls FROM pg_class WHERE relnamespace='public'::regnamespace
          AND relname=ANY($1::text[]) ORDER BY 1`,
        [[...privateTables]],
      );
      assert.equal(relations.length, privateTables.length);
      assert(relations.every(row => row.rls === true), `Expected RLS enabled on all 13 private tables (${engine.kind})`);

      const funcs = await engine.executeRaw<{ name: string; secdef: boolean; config: string[] | null }>(
        `SELECT p.proname AS name, p.prosecdef AS secdef, p.proconfig AS config
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname=ANY($1::text[]) ORDER BY 1`,
        [[...GNOSIS_FUNCTIONS]],
      );
      assert.deepEqual(funcs.map(f => f.name), [...GNOSIS_FUNCTIONS]);
      assert(funcs.every(f => f.secdef === false), 'No gnosis function may be SECURITY DEFINER');
      assert(funcs.every(f => (f.config ?? []).includes('search_path=pg_catalog, public, pg_temp')),
        'Every gnosis function must pin search_path = pg_catalog, public, pg_temp');

      const gnosisObjects = [...installed]
        .filter(([name]) => name.includes('gnosis_') || name.includes('body_change_epoch'))
        .sort(([a], [b]) => a.localeCompare(b));
      assert(gnosisObjects.length > 0);
      signatures.add(digest(gnosisObjects));

      if (config.name === 'default') {
        await verifyMigrationAndRollback(engine, installedSnapshot);
      }
      console.log('CANDIDATE', key, gnosisObjects.length, columns.length, digest(gnosisObjects), digest(Object.fromEntries(installed)));
    } finally {
      await close();
    }
  });
  assert.equal(signatures.size, 1);
}

async function verifyMigrationAndRollback(engine: BrainEngine, expectedInstalled: CatalogSnapshot) {
  // 1. Clean downgrade rollback back to pre-gnosis baseline.
  await engine.transaction(async tx => {
    await tx.runMigration(v352.version, GNOSIS_PRIVATE_ROLLBACK_SQL);
    await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [PRE_GNOSIS_VERSION]);
  });
  const presentAfterRollback = await engine.executeRaw<{ name: string }>(
    `SELECT relname AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])`,
    [[...privateTables]],
  );
  assert.equal(presentAfterRollback.length, 0);
  const colAfterRollback = await engine.executeRaw(
    `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='pages' AND column_name='body_change_epoch'`,
  );
  assert.equal(colAfterRollback.length, 0);
  const funcsAfterRollback = await engine.executeRaw(
    `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=ANY($1::text[])`,
    [[...GNOSIS_FUNCTIONS]],
  );
  assert.equal(funcsAfterRollback.length, 0);
  const baselineBefore = await captureRawCatalog(engine);

  // 2. Transactional mid-migration failure rolls back atomically with zero residual objects.
  await assert.rejects(engine.transaction(async tx => {
    await tx.runMigration(v352.version, GNOSIS_PRIVATE_SCHEMA_SQL);
    await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [String(v352.version)]);
    throw new Error('simulated_migration_abort');
  }), /simulated_migration_abort/);
  assert.equal(await engine.getConfig('version'), PRE_GNOSIS_VERSION);
  assertSnapshotEquivalent(await captureRawCatalog(engine), baselineBefore, `${engine.kind}-tx-rollback`, true);

  // 3. Clean forward migration via runMigrations reaches exact fresh-install catalog (ignoring dropped attnum hole).
  await runMigrations(engine);
  assert.equal(await engine.getConfig('version'), String(v352.version));
  const afterForward = await captureRawCatalog(engine);
  assertSnapshotEquivalent(afterForward, expectedInstalled, `${engine.kind}-forward-migrate`, false);

  // 4. Idempotent re-application leaves the catalog identical (including ordinals).
  await engine.runMigration(v352.version, GNOSIS_PRIVATE_SCHEMA_SQL);
  assertSnapshotEquivalent(await captureRawCatalog(engine), afterForward, `${engine.kind}-idempotent-rerun`, true);

  // 5. Second downgrade + re-apply cycle with an enabled gnosis_profile confirms sources.config cleanup & full reversibility.
  await engine.executeRaw(`INSERT INTO sources(id,name) VALUES('gnosis-rb-probe','gnosis-rb-probe') ON CONFLICT (id) DO NOTHING`);
  const [rbSrc] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id='gnosis-rb-probe'`);
  await engine.executeRaw(
    `INSERT INTO gnosis_profiles(incarnation,actor,binding_hash,enabled,capacity,budget) VALUES($1,'probe-cli',$2,true,5,50)`,
    [rbSrc.incarnation, digest(['database_only'])],
  );
  await engine.executeRaw(
    `UPDATE sources SET config=jsonb_set(COALESCE(config,'{}'::jsonb),'{gnosis_profile}','"local-v1"'::jsonb) WHERE id='gnosis-rb-probe'`,
  );
  await engine.transaction(async tx => {
    await tx.runMigration(v352.version, GNOSIS_PRIVATE_ROLLBACK_SQL);
    await tx.executeRaw(`UPDATE config SET value=$1 WHERE key='version'`, [PRE_GNOSIS_VERSION]);
  });
  const [afterRbSrc] = await engine.executeRaw<{ marker: string | null }>(
    `SELECT config->>'gnosis_profile' AS marker FROM sources WHERE id='gnosis-rb-probe'`,
  );
  assert.equal(afterRbSrc?.marker ?? null, null, `${engine.kind}: rollback must clear sources.config->>'gnosis_profile'`);
  await engine.executeRaw(`DELETE FROM sources WHERE id='gnosis-rb-probe'`);
  assertSnapshotEquivalent(await captureRawCatalog(engine), baselineBefore, `${engine.kind}-second-rollback`, true);
  await runMigrations(engine);
  assertSnapshotEquivalent(await captureRawCatalog(engine), expectedInstalled, `${engine.kind}-reapply`, false);
}
