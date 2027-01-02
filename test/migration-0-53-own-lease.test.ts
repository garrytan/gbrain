/**
 * A first `gbrain init` cut off after it registered the content folder leaves a setup at stage `owner`, which migration
 * 0.53.0 finishes. On Postgres it never could: turning managed writes on waits until no lock row is left, and one was the
 * lease of the `apply-migrations` running it. Every upgrade failed at 0.53.0, and the message did not say what to do.
 *
 * Protects: the run's own lease does not stand in its way, the lease of anyone else still does, and the failure then names
 * the way out. A brain that already gave up on 0.53.0 for this reason tries again by itself. The real CLI runs here on PGLite and Postgres.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { contentSetupKey, setupSharedBrainContent } from '../src/core/shared-skills/setup.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { encodedPostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const LEASE = 'gbrain-apply-migrations';
const addLock = (engine: BrainEngine, id: string) => engine.executeRaw(`INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, acquisition_token)
  VALUES ($1, 4242, 'another-host', now(), now() + interval '1 hour', gen_random_uuid())`, [id]);

/** A brain whose first init stopped between registering its content folder and turning managed writes on. */
async function cutOffInit(kind: TestBackend) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-own-lease-')));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.gbrain'));
  let config: Record<string, unknown> = { engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite'), embedding_disabled: true };
  if (kind === 'postgres') {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    const empty = await encodedPostgres(process.env.DATABASE_URL!, 'UTF8');
    cleanups.push(empty.close);
    const [{ name }] = await empty.engine.executeRaw<{ name: string }>('SELECT current_database() AS name') as [{ name: string }];
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    config = { engine: 'postgres', database_url: url.toString(), embedding_disabled: true };
  }
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  const open = <T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> =>
    withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined }, async () => {
      const engine = await createEngine(config as never);
      try { await engine.connect(config as never); return await run(engine); } finally { await engine.disconnect(); }
    });
  const stage = () => open(async (engine) => {
    const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
    return JSON.parse((await engine.getConfig(contentSetupKey('default', source!.incarnation)))!).stage as string;
  });
  await open(async (engine) => {
    await engine.initSchema();
    await addLock(engine, 'cuts-the-init-off');
    const ctx = { engine, config, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    await expect(setupSharedBrainContent(ctx, { sourceId: 'default', root: join(home, 'content'), fresh: true })).rejects.toMatchObject({ code: 'writer_not_quiesced' });
    await engine.executeRaw("DELETE FROM gbrain_cycle_locks WHERE id = 'cuts-the-init-off'");
  });
  expect(await stage()).toBe('owner');
  const upgrade = async () => {
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_IN_AGENT_SETUP', 'GBRAIN_SOURCE']) delete env[key];
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'apply-migrations', '--migration', '0.53.0', '--yes', '--non-interactive'],
      { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, output: stdout + stderr };
  };
  /** Three runs in a row that ended partial, as an earlier version recorded them. */
  const wedge = (detail: string) => {
    mkdirSync(join(home, '.gbrain', 'migrations'), { recursive: true });
    const row = JSON.stringify({ version: '0.53.0', status: 'partial', phases: [{ name: 'content-checkpoints', status: 'failed', detail }] });
    writeFileSync(join(home, '.gbrain', 'migrations', 'completed.jsonl'), `${row}\n${row}\n${row}\n`);
  };
  return { open, stage, upgrade, wedge };
}

for (const kind of testBackends()) {
  describe(`0.53.0 finishes a content setup that was cut off (${kind})`, () => {
    test('the upgrade completes: the lease of the run itself is not another writer', async () => {
      const brain = await cutOffInit(kind);
      const { code, output } = await brain.upgrade();
      expect({ code, refused: output.includes('older writers') }).toEqual({ code: 0, refused: false });
      expect(await brain.stage()).toBe('complete');
      const [state] = await brain.open(engine => engine.executeRaw<{ enabled: boolean; skill_bundles_enabled: boolean }>('SELECT enabled, skill_bundles_enabled FROM persistence_brain'));
      expect(state).toEqual({ enabled: true, skill_bundles_enabled: true });
      expect(await brain.open(engine => engine.executeRaw('SELECT id FROM gbrain_cycle_locks WHERE id = $1', [LEASE]))).toEqual([]);
    }, 180_000);

    test('another writer still stops it, and the message says what to do', async () => {
      const brain = await cutOffInit(kind);
      await brain.open(engine => addLock(engine, 'gbrain-sync:default'));
      const { code, output } = await brain.upgrade();
      expect(code).not.toBe(0);
      expect(output).toContain('older writers');
      expect(output).toContain('gbrain sources writer status');
      expect(await brain.stage()).toBe('owner');
    }, 180_000);

    test('a brain that already gave up after three refused runs tries again by itself on Postgres, one with another failure does not', async () => {
      const brain = await cutOffInit(kind);
      brain.wedge('The disk is full.');
      expect((await brain.upgrade()).code).not.toBe(0);
      expect(await brain.stage()).toBe('owner');
      brain.wedge('Managed activation requires all older writers and maintenance jobs to be stopped.');
      expect((await brain.upgrade()).code === 0).toBe(kind === 'postgres');
      expect(await brain.stage()).toBe(kind === 'postgres' ? 'complete' : 'owner');
    }, 180_000);

    test('the migration lease of another process stops an activation', async () => {
      const brain = await cutOffInit(kind);
      await brain.open(async (engine) => {
        await addLock(engine, LEASE);
        await expect(activateSharedSkillPersistence(engine, { confirmQuiesced: true })).rejects.toMatchObject({ code: 'writer_not_quiesced' });
      });
    }, 180_000);
  });
}
