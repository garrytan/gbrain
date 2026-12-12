/**
 * v0.14.0's schema phase on every engine: PGLite always, Postgres with DATABASE_URL, Rust when the addon is built.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the schema phase reads the minion_jobs.max_stalled default and raises it only when it is below 3. A
 *    fresh SQL brain already has 5, so the phase skips. A Rust brain has no SQL catalog: its jobs keyspace gives a job
 *    without max_stalled the value 5 (rust/crates/gbrain-store/src/jobs.rs), so the phase must skip there too, by the
 *    store's typed catalog, and the SQL arms must keep their exact result.
 * 2. Fails when: the phase on a Rust brain reads information_schema through executeRaw (a typed raw_sql refusal, so
 *    the phase fails and apply-migrations stops at v0.14.0), or the PGLite or Postgres result changes.
 * 3. Existing coverage: test/migrations-v0_14_0.test.ts runs the orchestrator with no brain configured, so the schema
 *    phase always skips there; no test runs the phase on a brain of each engine.
 * 4. Seams: the real orchestrator in one child process per arm, on a temp GBRAIN_HOME whose config names the engine.
 *    The Rust arm needs the addon `bun run rust:build` writes; it skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 *    makes a missing addon an error). Two Rust cases change only the answer of the real engine's listCatalogRelations
 *    (`C1_CATALOG` in the child): a keyspace catalog without the jobs keyspace must fail the phase with its own detail,
 *    never skip it (the fixture drops only the keyspace whose records are jobs; the jobs family's dream synthesis
 *    completions keyspace stays, so a check by family alone would skip); a catalog that answers `sql` on an engine without raw_sql reaches the information_schema read, so
 *    the phase fails with the typed raw_sql refusal, never skips. No engine answers the second shape today (only the
 *    Rust engine lacks raw_sql, and its listCatalogRelations always answers `keyspaces`); the case pins that the
 *    phase stays fail-closed if one ever does.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ROOT = resolve(import.meta.dir, '..');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}
const BACKENDS = testBackends();

type Arm = 'pglite' | 'postgres' | 'rust';

/** Open the configured brain once (initSchema included), then run v0.14.0 and print its schema phase. */
const DRIVER = `
import { readFileSync } from 'node:fs';
const { createEngine } = await import(${JSON.stringify(join(ROOT, 'src/core/engine-factory.ts'))});
const { toEngineConfig } = await import(${JSON.stringify(join(ROOT, 'src/core/config.ts'))});
const cfg = JSON.parse(readFileSync(process.env.GBRAIN_HOME + '/.gbrain/config.json', 'utf8'));
const engine = await createEngine(toEngineConfig(cfg));
await engine.connect(toEngineConfig(cfg));
await engine.initSchema();
await engine.disconnect();
const mode = process.env.C1_CATALOG;
if (mode) {
  const { RustEngine } = await import(${JSON.stringify(join(ROOT, 'src/core/rust-engine.ts'))});
  const real = RustEngine.prototype.listCatalogRelations;
  RustEngine.prototype.listCatalogRelations = async function (...args) {
    const catalog = await real.apply(this, args);
    if (mode === 'no-jobs') {
      // Drop only the jobs records. The jobs family keeps its other keyspace (dream synthesis completions), so a phase
      // that checks the family alone would still find a "jobs keyspace" and skip.
      const keyspaces = catalog.keyspaces.filter(k => k.records !== 'jobs');
      if (catalog.keyspaces.length - keyspaces.length !== 1 || !keyspaces.some(k => k.family === 'jobs')) {
        throw new Error('C1_CATALOG no-jobs: expected one jobs record keyspace and another keyspace of the jobs family');
      }
      return { ...catalog, keyspaces };
    }
    if (mode === 'sql') return { store: 'sql', relations: [] };
    throw new Error('unknown C1_CATALOG ' + mode);
  };
}
const { v0_14_0 } = await import(${JSON.stringify(join(ROOT, 'src/commands/migrations/v0_14_0.ts'))});
const result = await v0_14_0.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true });
console.log('RESULT ' + JSON.stringify({ status: result.status, schema: result.phases.find(p => p.name === 'schema') }));
process.exit(0);
`;

async function runArm(arm: Arm, catalog?: 'no-jobs' | 'sql'): Promise<{ status?: string; schema?: unknown; failure?: string }> {
  const home = mkdtempSync(join(tmpdir(), `gbrain-v0_14_0-${arm}-`));
  // The Postgres arm runs on a database of its own: the migration's schema phase writes to the brain it opens, and the
  // shared test database belongs to every other file.
  const pg = arm === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  try {
    if (pg) await pg.engine.disconnect();
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const config = pg ? { engine: 'postgres', database_url: pg.databaseUrl }
      : { engine: arm, database_path: join(home, arm === 'rust' ? 'brain.rust' : 'brain.pglite') };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
    const env: Record<string, string> = {
      HOME: home, GBRAIN_HOME: home, TMPDIR: home, PATH: process.env.PATH ?? '/usr/bin:/bin', TZ: 'UTC',
      GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_SKIP_REFERENCE_SWEEP: '1',
    };
    if (arm === 'rust') env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
    if (catalog) env.C1_CATALOG = catalog;
    if (arm === 'postgres') env.GBRAIN_TEST_ALLOW_DATABASE_URL = '1';
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', DRIVER], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const line = stdout.split('\n').find(l => l.startsWith('RESULT '));
    return line ? JSON.parse(line.slice('RESULT '.length)) : { failure: `exit ${code}: ${(stderr + stdout).slice(0, 2000)}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
    await pg?.close();
  }
}

describe('v0.14.0 schema phase on each engine', () => {
  test('a fresh PGLite brain skips: the default is already 5', async () => {
    expect(await runArm('pglite')).toEqual({ status: 'complete', schema: { name: 'schema', status: 'skipped', detail: 'max_stalled default already 5' } });
  }, 120_000);

  test.skipIf(!BACKENDS.includes('postgres'))('a Postgres brain skips: the default is already 5', async () => {
    expect(await runArm('postgres')).toEqual({ status: 'complete', schema: { name: 'schema', status: 'skipped', detail: 'max_stalled default already 5' } });
  }, 120_000);

  test.skipIf(!HAVE_ADDON)('a Rust brain skips by its typed catalog: the jobs keyspace defaults to 5, with no raw_sql refusal', async () => {
    expect(await runArm('rust')).toEqual({
      status: 'complete',
      schema: { name: 'schema', status: 'skipped', detail: 'max_stalled default already 5 (the store\'s jobs keyspace)' },
    });
  }, 120_000);

  test.skipIf(!HAVE_ADDON)('a Rust brain whose catalog lists no jobs keyspace fails the phase, never skips it', async () => {
    const out = await runArm('rust', 'no-jobs');
    expect(out.schema).toEqual({ name: 'schema', status: 'failed', detail: 'the store\'s catalog lists no jobs keyspace' });
    expect(out.status).not.toBe('complete');
  }, 120_000);

  test.skipIf(!HAVE_ADDON)('an engine without raw_sql whose catalog is not a keyspace store fails the phase on the raw_sql refusal', async () => {
    const out = await runArm('rust', 'sql') as { status?: string; schema?: { name?: string; status?: string; detail?: string } };
    expect({ name: out.schema?.name, status: out.schema?.status }).toEqual({ name: 'schema', status: 'failed' });
    expect(out.schema?.detail ?? '').toContain('raw_sql');
    expect(out.status).not.toBe('complete');
  }, 120_000);
});
