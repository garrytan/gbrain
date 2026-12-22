/**
 * The Postgres half of the datastore-targeting fixes: on a live Postgres host brain, a plain `gbrain init` re-run keeps
 * the brain and its pages (#12346), `config set` with a mount selected leaves its URL alone (#12788), and neither a
 * leftover missing PGLite path (#12353) nor a PGLite config without a path (#12401) redirects a Postgres run.
 *
 * Uses a scratch database created from DATABASE_URL. Run: DATABASE_URL=... bun test test/e2e/datastore-targeting-postgres.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { runCli } from '../helpers/cli-spawn.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeE2E = DATABASE_URL ? describe : describe.skip;
const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';

describeE2E('datastore targeting on a Postgres host brain', () => {
  let admin: ReturnType<typeof postgres> | undefined;
  let scratch = '', url = '', home = '';
  const configFile = () => join(home, '.gbrain', 'config.json');
  const readConfig = () => JSON.parse(readFileSync(configFile(), 'utf8')) as Record<string, unknown>;
  const cli = (args: string[], opts: { stdin?: string; cwd?: string; env?: Record<string, string> } = {}) =>
    runCli(args, { home, cwd: opts.cwd ?? home, timeoutMs: 240_000, stdin: opts.stdin, env: opts.env });
  const expectAlice = async (env?: Record<string, string>) => {
    const get = await cli(['get', 'people/alice-example'], { env });
    expect(get.exitCode, get.stderr).toBe(0);
    expect(get.stdout).toContain('synthetic project');
  };

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    scratch = `gbrain_test_datastore_targeting_${randomUUID().replaceAll('-', '')}`;
    admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
    await admin.unsafe(`CREATE DATABASE ${scratch}`);
    const target = new URL(DATABASE_URL!);
    target.pathname = `/${scratch}`;
    url = target.toString();
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-datastore-pg-')));
    const init = await cli(['init', '--url', url, '--no-embedding']);
    expect(init.exitCode, init.stderr).toBe(0);
    const put = await cli(['put', 'people/alice-example', '--content-origin', 'user_said'], { stdin: PAGE });
    expect(put.exitCode, put.stderr).toBe(0);
  }, 300_000);

  afterAll(async () => {
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
      await admin.end();
    }
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('#12346 a plain init re-run keeps the Postgres brain and its pages', async () => {
    const again = await cli(['init', '--no-embedding', '--json']);
    expect(again.exitCode, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ status: 'success', engine: 'postgres' });
    expect(readConfig()).toMatchObject({ engine: 'postgres', database_url: url });
    expect(readConfig().database_path).toBeUndefined();
    expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(false);
    await expectAlice();
  }, 300_000);

  test('#12788 config set with a mount selected keeps the host URL', async () => {
    const folder = join(home, 'team-brain');
    mkdirSync(folder);
    writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: folder, engine: 'pglite', database_path: join(home, 'team.pglite'), enabled: true }] }));
    const before = readFileSync(configFile(), 'utf8');
    try {
      const byFlag = await cli(['--brain', 'team', 'config', 'set', 'database_path', join(home, 'team.pglite')]);
      const byFolder = await cli(['config', 'set', 'database_url', 'postgresql://127.0.0.1:9/team_db'], { cwd: folder });
      for (const r of [byFlag, byFolder]) {
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain('belongs to the host brain');
      }
      expect(readFileSync(configFile(), 'utf8')).toBe(before);
      await expectAlice();
    } finally { rmSync(join(home, '.gbrain', 'mounts.json')); }
  }, 300_000);

  test('#12353, #12401 a PGLite file config never redirects a run whose environment names Postgres', async () => {
    const before = readFileSync(configFile(), 'utf8');
    const missing = join(home, 'unmounted', 'brain.pglite');
    try {
      for (const config of [{ engine: 'pglite', database_path: missing }, { engine: 'pglite' }]) {
        writeFileSync(configFile(), JSON.stringify({ ...config, embedding_disabled: true }));
        await expectAlice({ GBRAIN_DATABASE_URL: url });
      }
      expect(existsSync(join(home, 'unmounted'))).toBe(false);
      expect(existsSync(join(home, '.gbrain', 'brain.pglite'))).toBe(false);
    } finally { writeFileSync(configFile(), before); }
  }, 300_000);

  test('#12353 a brain `gbrain migrate --to pglite` just built on a drive is refused, not rebuilt, once that drive is unmounted', async () => {
    const h = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-datastore-migrate-')));
    const database = `gbrain_test_datastore_migrate_${randomUUID().replaceAll('-', '')}`, target = new URL(url);
    target.pathname = `/${database}`;
    await admin!.unsafe(`CREATE DATABASE ${database}`);
    try {
      const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 240_000 });
      const mountPoint = join(h, 'drive'), path = join(mountPoint, 'brain.pglite');
      for (const args of [['init', '--url', target.toString(), '--no-embedding', '--db-only'], ['migrate', '--to', 'pglite', '--path', path]]) {
        const r = await run(args);
        expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      }
      expect(JSON.parse(readFileSync(join(h, '.gbrain', 'config.json'), 'utf8')).database_path).toBe(path);
      renameSync(mountPoint, join(h, 'unmounted'));
      mkdirSync(mountPoint);
      const gone = await run(['stats']);
      expect(gone.stdout + gone.stderr).toContain('brain_missing');
      expect(readdirSync(mountPoint)).toEqual([]);
    } finally {
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      rmSync(h, { recursive: true, force: true });
    }
  }, 600_000);
});
