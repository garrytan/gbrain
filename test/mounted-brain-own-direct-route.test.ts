/**
 * A mounted Postgres brain never uses GBRAIN_DIRECT_DATABASE_URL, the host brain's direct address (#13330).
 *
 * Protects: with that address set correctly for the host brain, in the environment or in `~/.gbrain/env`, a mounted brain
 * serves, runs its direct-route statements on its own database, imports and syncs into it with parallel workers, and gets
 * a healthy doctor and probe, however its engine is opened. The host brain still refuses an address that reaches another database (#13130).
 * Fails when: an engine opened for a mount reads the variable, its import workers write to the host brain, or doctor compares the mount with the host's address.
 * Seams: none; two throwaway databases on the DATABASE_URL server stand for the two brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { BrainRegistry, type MountEntry } from '../src/core/brain-registry.ts';
import { loadConfig, loadConfigFileOnly, toEngineConfig } from '../src/core/config.ts';
import { connectWithRetry } from '../src/core/db.ts';
import { persistenceConfigForBrain } from '../src/core/persistence/local-client.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { connectWorkersOf } from '../src/core/postgres-engine/worker-database.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = join(import.meta.dir, '..');
const INITIALIZE = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`;

describe.skipIf(!process.env.DATABASE_URL)('a mounted Postgres brain beside a host brain with a direct address', () => {
  let host: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
  let team: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
  let home: string;
  let mount: MountEntry;
  let hostDirect: string;
  let teamDatabase: string;

  beforeAll(async () => {
    host = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    team = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    teamDatabase = new URL(team.databaseUrl).pathname.slice(1);
    const direct = new URL(host.databaseUrl);
    direct.searchParams.set('application_name', 'direct');
    hostDirect = direct.toString();
    home = mkdtempSync(join(tmpdir(), 'gbrain-mounted-direct-'));
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(join(home, 'team'));
    mount = { id: 'team', path: join(home, 'team'), engine: 'postgres', database_url: team.databaseUrl };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: host.databaseUrl }));
    writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [mount] }));
  }, 240_000);
  afterAll(async () => {
    await team?.close();
    await host?.close();
    if (home) rmSync(home, { recursive: true, force: true });
  }, 60_000);

  const cliEnv = (direct: string) => ({ ...process.env, GBRAIN_HOME: home, GBRAIN_MOUNTS_PATH: join(home, '.gbrain', 'mounts.json'),
    DATABASE_URL: '', GBRAIN_DATABASE_URL: '', GBRAIN_DIRECT_DATABASE_URL: direct, GBRAIN_BRAIN_ID: '', GBRAIN_SKIP_STARTUP_HOOKS: '1' });
  const gbrain = (args: string[], direct: string) =>
    spawnSync('bun', ['run', join(REPO, 'src', 'cli.ts'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 60_000, env: cliEnv(direct) });
  const connection = (run: ReturnType<typeof gbrain>) =>
    (JSON.parse(run.stdout) as { checks: Array<{ name: string; status: string; details?: { code?: string } }> }).checks.find((c) => c.name === 'connection')!;

  /** Starts a stdio serve and returns its stderr and whether it answered `initialize` before it ended or was stopped. */
  async function serve(args: string[], direct: string): Promise<{ answered: boolean; stderr: string }> {
    const proc = Bun.spawn(['bun', 'run', join(REPO, 'src', 'cli.ts'), ...args, 'serve'], { cwd: REPO, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: cliEnv(direct) });
    const stderr = new Response(proc.stderr).text();
    const stop = setTimeout(() => proc.kill('SIGTERM'), 45_000);
    let stdout = '';
    try {
      proc.stdin.write(INITIALIZE);
      await proc.stdin.flush();
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        stdout += decoder.decode(chunk, { stream: true });
        if (stdout.includes('"id":1')) break;
      }
    } finally {
      clearTimeout(stop);
      proc.kill('SIGTERM');
      await proc.exited;
    }
    return { answered: stdout.includes('"id":1'), stderr: await stderr };
  }

  test('gbrain --brain team serve starts; the host brain still refuses another brain\'s address', async () => {
    const mounted = await serve(['--brain', 'team'], hostDirect);
    expect(mounted.stderr).not.toContain('direct_database_mismatch');
    expect(mounted.answered).toBe(true);

    const refused = await serve([], team.databaseUrl);
    expect(refused.answered).toBe(false);
    expect(refused.stderr).toContain('connects to a different database than database_url');
  }, 120_000);

  test('doctor and engine status --probe find the mount healthy, with the address in the environment or in ~/.gbrain/env', () => {
    const doctor = ['doctor', '--only', 'connection', '--json'];
    expect(connection(gbrain(['--brain', 'team', ...doctor], hostDirect)).status).toBe('ok');
    const probed = gbrain(['--brain', 'team', 'engine', 'status', '--probe', '--json'], hostDirect);
    expect(JSON.parse(probed.stdout).probe).toMatchObject({ ok: true });
    expect(probed.status).toBe(0);

    const envFile = join(home, '.gbrain', 'env');
    try {
      writeFileSync(envFile, `export GBRAIN_DIRECT_DATABASE_URL="${hostDirect}"\n`);
      expect(connection(gbrain(['--brain', 'team', ...doctor], '')).status).toBe('ok');
      writeFileSync(envFile, `export GBRAIN_DIRECT_DATABASE_URL="${team.databaseUrl}"\n`);
      expect(connection(gbrain(doctor, ''))).toMatchObject({ status: 'fail', details: { code: 'direct_database_mismatch' } });
    } finally { rmSync(envFile, { force: true }); }
  }, 240_000);

  test('direct-route statements of a mount run on its own database, from the registry and from an administration command', async () => {
    const where = 'SELECT current_database()::text AS db';
    await withEnv({ GBRAIN_HOME: home, GBRAIN_DIRECT_DATABASE_URL: hostDirect }, async () => {
      const registry = new BrainRegistry([mount]);
      try {
        const engine = (await registry.getBrain('team')).engine as PostgresEngine;
        expect(await engine.executeRawDirect(where)).toEqual([{ db: teamDatabase }]);
        expect(await engine.transactionDirect((tx) => tx.executeRaw(where))).toEqual([{ db: teamDatabase }]);

        const worker = new PostgresEngine();
        try {
          await connectWorkersOf(engine, connectWithRetry)(worker, { database_url: team.databaseUrl, poolSize: 1 });
          expect(await worker.executeRawDirect(where)).toEqual([{ db: teamDatabase }]);
        } finally { await worker.disconnect(); }
      } finally { await registry.disconnectAll(); }

      for (const pool of [{ poolSize: 1 }, {}]) {
        const engine = new PostgresEngine();
        try {
          await engine.connect({ ...toEngineConfig(persistenceConfigForBrain(null, 'team', [mount])!), ...pool });
          const ddl = await engine.connectionManager!.ddl();
          expect(Array.from(await ddl`SELECT current_database()::text AS db`)).toEqual([{ db: teamDatabase }]);
        } finally { await engine.disconnect(); }
      }

      const hostEngine = new PostgresEngine();
      try {
        await hostEngine.connect({ database_url: host.databaseUrl, poolSize: 1 });
        expect(hostEngine.connectionManager!.resolveDirectUrl()).toBe(hostDirect);
      } finally { await hostEngine.disconnect(); }
    });

    const copied = join(home, 'copied');
    mkdirSync(join(copied, '.gbrain'), { recursive: true });
    writeFileSync(join(copied, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: host.databaseUrl, mounted: true }));
    await withEnv({ GBRAIN_HOME: copied, GBRAIN_DIRECT_DATABASE_URL: hostDirect, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(loadConfigFileOnly()).not.toHaveProperty('mounted');
      const fileEngine = new PostgresEngine();
      try {
        await fileEngine.connect({ ...toEngineConfig(loadConfig()!), poolSize: 1 });
        expect(fileEngine.connectionManager!.resolveDirectUrl()).toBe(hostDirect);
      } finally { await fileEngine.disconnect(); }
    });
  }, 60_000);

  test('parallel sync and import of a mount write to its own database and never to the host brain', async () => {
    const repo = join(home, 'team-notes');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { cwd: repo, stdio: 'pipe' });
    const notes = (dir: string, name: string) => {
      mkdirSync(dir, { recursive: true });
      return [1, 2, 3, 4].map((n) => {
        writeFileSync(join(dir, `${name}-${n}.md`), `---\ntype: note\ntitle: ${name} ${n}\n---\n\nExample note ${name} ${n}.\n`);
        return `${name}-${n}`;
      });
    };
    const commit = () => { git('add', '-A'); git('commit', '-qm', 'notes'); };
    const slugs = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug')).map((row) => row.slug);

    await withEnv({ GBRAIN_HOME: home, GBRAIN_DIRECT_DATABASE_URL: hostDirect, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const registry = new BrainRegistry([mount]);
      const hostEngine = new PostgresEngine();
      try {
        await hostEngine.connect({ database_url: host.databaseUrl, poolSize: 1 });
        const { engine } = await registry.getBrain('team');
        const hostBefore = await slugs(hostEngine);
        const expected = await slugs(engine);
        const reaches = async (written: string[]) => {
          expected.push(...written);
          expect(await slugs(hostEngine)).toEqual(hostBefore);
          expect(await slugs(engine)).toEqual([...expected].sort());
        };

        const first = notes(repo, 'first');
        git('init', '-q');
        commit();
        expect((await performSync(engine, { repoPath: repo, noPull: true, noEmbed: true })).status).toBe('first_sync');
        await reaches(first);

        const later = notes(repo, 'later');
        commit();
        expect((await performSync(engine, { repoPath: repo, noPull: true, noEmbed: true, concurrency: 2 })).added).toBe(4);
        await reaches(later);

        const imported = notes(join(home, 'team-files'), 'imported');
        expect((await runImport(engine, [join(home, 'team-files'), '--no-embed', '--workers', '2'])).imported).toBe(4);
        await reaches(imported);
      } finally {
        await hostEngine.disconnect();
        await registry.disconnectAll();
      }
    });
  }, 180_000);
});
