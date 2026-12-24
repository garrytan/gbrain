/** GST-7154: gbrain auth on a mounted PostgreSQL brain, spawned beside a PGLite host brain. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { runCli } from '../helpers/cli-spawn.ts';
import { box, CLEAN, openBrainFile, removeTempDirs, type Box } from '../helpers/setup-serves-box.ts';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';

const describeDb = hasDatabase() ? describe : describe.skip;

describeDb('gbrain auth on a mounted PostgreSQL brain', () => {
  let b: Box;
  const auth = (...args: string[]) => authWith({}, ...args);
  const authWith = (env: Record<string, string>, ...args: string[]) => authIn(b.root, env, ...args);
  const authIn = (cwd: string, env: Record<string, string>, ...args: string[]) => runCli(args, { cwd, timeoutMs: 120_000,
    env: { ...CLEAN, HOME: b.home, GBRAIN_HOME: b.home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_MOUNTS_PATH: join(b.home, '.gbrain', 'mounts.json'), ...env } });
  const accepted = async (engine: BrainEngine, secret: string) => {
    try { await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine) }).verifyAccessToken(secret); return true; } catch { return false; }
  };
  const acceptedOnHost = async (secret: string) => {
    const engine = await openBrainFile(b.home);
    try { return await accepted(engine, secret); } finally { await engine.disconnect(); }
  };
  const secretOf = (stdout: string) => stdout.match(/^ {2}(gbrain_\S+)$/m)![1]!;

  beforeAll(async () => {
    await setupDB();
    b = box();
    expect((await auth('init', '--pglite', '--no-embedding', '--json')).exitCode).toBe(0);
    mkdirSync(join(b.root, 'team-clone'));
    writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
      { id: 'example-team', path: join(b.root, 'team-clone'), engine: 'postgres', database_url: process.env.DATABASE_URL, enabled: true },
    ] }), { mode: 0o600 });
  }, 300_000);
  afterAll(async () => { removeTempDirs(); await teardownDB(); }, 60_000);

  test("an address in the environment that replaces this computer's own database is named", async () => {
    const url = process.env.DATABASE_URL!;
    for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL']) {
      for (const args of [['auth', 'list'], ['auth', 'local-writer', 'list'], ['connect', 'https://brain.example/mcp', '--agent', 'perplexity', '--oauth', '--register', '--name', 'example-agent']]) {
        const r = await authWith({ [name]: url }, '--brain', 'host', ...args);
        expect(r.exitCode, args.join(' ') + r.stderr).toBe(0);
        expect(r.stderr, args.join(' ')).toContain(`Brain: host (database from ${name})`);
      }
      expect((await authWith({ [name]: url }, '--brain', 'example-team', 'auth', 'list')).stderr).toMatch(/^Brain: example-team$/m);
    }
    expect((await auth('auth', 'list')).stderr).toMatch(/^Brain: host$/m);
  }, 300_000);

  test("a .env file whose brain gbrain didn't use refuses and makes no key", async () => {
    const env = join(b.root, 'env');
    mkdirSync(env);
    writeFileSync(join(env, '.env'), 'GBRAIN_BRAIN_ID=${EXAMPLE_BRAIN:-example-team}\n');
    const r = await authIn(env, {}, 'auth', 'create', 'stray', '--scopes', 'read');
    expect(r.exitCode, r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('No brain was chosen, and nothing was changed');
    expect(await getEngine().executeRaw("SELECT 1 FROM access_tokens WHERE name = 'stray'")).toEqual([]);
    writeFileSync(join(env, '.env'), 'GBRAIN_BRAIN_ID=example-team\n');
    expect((await authIn(env, {}, 'auth', 'list')).stderr).toMatch(/^Brain: example-team$/m);
  }, 300_000);

  test('create and revoke use the named brain', async () => {
    const own = await auth('auth', 'create', 'member-alice-example', '--scopes', 'read');
    const team = await auth('--brain', 'example-team', 'auth', 'create', 'member-alice-example', '--scopes', 'read');
    expect(team.exitCode, team.stderr).toBe(0);
    expect(team.stderr).toContain('Brain: example-team');
    expect([await acceptedOnHost(secretOf(own.stdout)), await accepted(getEngine(), secretOf(team.stdout))]).toEqual([true, true]);
    expect((await auth('--brain', 'example-team', 'auth', 'revoke', 'member-alice-example')).exitCode).toBe(0);
    expect([await acceptedOnHost(secretOf(own.stdout)), await accepted(getEngine(), secretOf(team.stdout))]).toEqual([true, false]);

    const client = await auth('--brain', 'example-team', 'auth', 'register-client', 'example-client', '--grant-types', 'client_credentials', '--scopes', 'read');
    expect(client.exitCode, client.stderr).toBe(0);
    const id = client.stdout.match(/Client ID:\s+(\S+)/)![1]!;
    expect((await auth('--brain', 'host', 'auth', 'revoke-client', id)).exitCode).toBe(1);
    expect((await auth('--brain', 'example-team', 'auth', 'revoke-client', id)).exitCode).toBe(0);
    expect(await getEngine().executeRaw('SELECT 1 FROM oauth_clients WHERE client_id = $1', [id])).toEqual([]);
  }, 300_000);
});
