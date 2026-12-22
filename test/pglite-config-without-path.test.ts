/**
 * #12401: a config.json with `"engine": "pglite"` and no `database_path` opens the default brain, never a throwaway
 * in-memory one. An unusable path value is refused, a configured path is kept, and engines built directly with no path
 * (tests, embedders) stay in memory.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, toEngineConfig } from '../src/core/config.ts';
import { getPgliteMigrationLockPath } from '../src/core/pglite-lock.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterAll(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }); });
function homeWith(config: Record<string, unknown>): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-no-path-')));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  return home;
}
const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';
const load = (home: string, env: Record<string, string | undefined> = {}) =>
  withEnv({ HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, ...env }, async () => loadConfig());

describe('#12401 a PGLite config without a database_path', () => {
  test('put, get and stats all use the default brain on disk', async () => {
    const home = homeWith({ engine: 'pglite', embedding_disabled: true });
    const cli = (args: string[], stdin?: string) => runCli(args, { home, cwd: home, timeoutMs: 120_000, stdin });
    const put = await cli(['put', 'people/alice-example', '--content-origin', 'user_said'], PAGE);
    expect(put.exitCode, put.stderr).toBe(0);
    const get = await cli(['get', 'people/alice-example']);
    expect(get.exitCode, get.stderr).toBe(0);
    expect(get.stdout).toContain('synthetic project');
    expect((await cli(['stats'])).stdout).toMatch(/Pages:\s+1\b/);
    expect(existsSync(join(home, '.gbrain', 'brain.pglite', 'PG_VERSION'))).toBe(true);
    // The commands that read config.json themselves find the same brain.
    const archive = join(home, 'backup.tar');
    const backup = await cli(['backup', 'create', '--output', archive]);
    expect(backup.exitCode, backup.stdout + backup.stderr).toBe(0);
    expect(existsSync(archive)).toBe(true);
    const fast = await cli(['doctor', '--fast', '--json']);
    expect(fast.stdout).not.toContain('No database configured');
    const embeddings = await cli(['embeddings', 'enable', '--embedding-model', 'openai:text-embedding-3-large', '--json']);
    expect(embeddings.stdout + embeddings.stderr).not.toContain('No PGLite brain exists');
  }, 300_000);

  test('with a Postgres URL in the environment, backup and embeddings do not act on the local default brain', async () => {
    const home = homeWith({ engine: 'pglite', embedding_disabled: true });
    const configFile = join(home, '.gbrain', 'config.json'), archive = join(home, 'backup.tar');
    const put = await runCli(['put', 'people/alice-example', '--content-origin', 'user_said'], { home, cwd: home, timeoutMs: 120_000, stdin: PAGE });
    expect(put.exitCode, put.stderr).toBe(0);
    const before = readFileSync(configFile, 'utf8');
    const env = { GBRAIN_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:9/synthetic' };
    const backup = await runCli(['backup', 'create', '--output', archive], { home, cwd: home, timeoutMs: 120_000, env });
    expect(backup.exitCode).not.toBe(0);
    expect(backup.stdout + backup.stderr).toContain('pg_dump');
    expect(existsSync(archive)).toBe(false);
    const enable = await runCli(['embeddings', 'enable', '--embedding-model', 'openai:text-embedding-3-large', '--json'], { home, cwd: home, timeoutMs: 120_000, env });
    expect(enable.exitCode).not.toBe(0);
    expect(enable.stdout + enable.stderr).toContain('No PGLite brain exists');
    expect(readFileSync(configFile, 'utf8')).toBe(before);
  }, 300_000);

  test('a path of only spaces never names the folder above the working directory', () => {
    expect(getPgliteMigrationLockPath('   ')).toBe(`${join(realpathSync(process.cwd()), '   ')}.gbrain-migrations.lock`);
  });

  test('loadConfig names the default path for the engine open', async () => {
    const home = homeWith({ engine: 'pglite' });
    const config = await load(home);
    expect(config).toMatchObject({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
    expect(toEngineConfig(config!).database_path).toBe(join(home, '.gbrain', 'brain.pglite'));
  });

  test('controls: a set path is kept, an unusable one is still refused, and only a local PGLite config is defaulted', async () => {
    expect((await load(homeWith({ engine: 'pglite', database_path: '/synthetic/work.pglite' })))?.database_path).toBe('/synthetic/work.pglite');
    for (const database_path of ['', '   ', null]) {
      const config = await load(homeWith({ engine: 'pglite', database_path }));
      expect(() => toEngineConfig(config!)).toThrow('database_path must be a non-empty local directory path');
    }
    const url = 'postgresql://127.0.0.1:9/synthetic';
    expect(await load(homeWith({ engine: 'pglite' }), { GBRAIN_DATABASE_URL: url })).toMatchObject({ engine: 'postgres', database_url: url });
    expect((await load(homeWith({ engine: 'pglite' }), { GBRAIN_DATABASE_URL: url }))?.database_path).toBeUndefined();
    expect((await load(homeWith({ engine: 'postgres', database_url: url })))?.database_path).toBeUndefined();
    expect((await load(homeWith({ engine: 'pglite', remote_mcp: { mcp_url: 'https://brain.example/mcp' } })))?.database_path).toBeUndefined();
    expect((await load(homeWith({ engine: 'synthetic-engine' })))?.database_path).toBeUndefined();
    const mixed = await load(homeWith({ engine: 'pglite', database_url: url }));
    expect(() => toEngineConfig(mixed!)).toThrow('PGLite configuration requires database_path');
  });
});
