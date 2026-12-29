/**
 * `gbrain auth` acts on the brain the command selects: --brain, GBRAIN_BRAIN_ID or the folder's own brain. Before, it
 * always opened the host brain, so `--brain team auth revoke` said "revoked" while the team's key kept working, and
 * `--brain team auth create` gave out a key to the host brain. Spawned against a temp HOME with two PGLite brains and
 * read back through the token verifier the HTTP server uses.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { box, CLEAN, removeTempDirs, type Box } from './helpers/setup-serves-box.ts';

afterAll(removeTempDirs);

let b: Box, hostDb: string, teamDb: string, elsewhere: string, project: string;

async function open<T>(path: string, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: path };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await engine.disconnect(); }
}
const keys = (path: string) => open(path, async (e) => (await e.executeRaw<{ name: string; revoked: boolean }>('SELECT name, revoked_at IS NOT NULL AS revoked FROM access_tokens ORDER BY name, id')).map((r) => `${r.name}${r.revoked ? ' revoked' : ''}`));
const clients = (path: string) => open(path, async (e) => (await e.executeRaw<{ name: string }>('SELECT client_name AS name FROM oauth_clients ORDER BY client_name')).map((r) => r.name));
const accepted = (path: string, secret: string) => open(path, async (e) => {
  try { await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e) }).verifyAccessToken(secret); return true; } catch { return false; }
});
const run = (args: string[], env: Record<string, string> = {}, cwd = elsewhere) => runCli(args, {
  cwd, timeoutMs: 120_000,
  env: { ...CLEAN, HOME: b.home, GBRAIN_HOME: b.home, GBRAIN_BRAIN_ID: undefined, GBRAIN_MOUNTS_PATH: join(b.home, '.gbrain', 'mounts.json'), PATH: `${join(b.root, 'bin')}:${process.env.PATH}`, ...env },
});
const secretOf = (stdout: string) => stdout.match(/^ {2}(gbrain_\S+)$/m)![1]!;

beforeAll(async () => {
  b = box();
  hostDb = join(b.home, '.gbrain', 'brain.pglite');
  teamDb = join(b.root, 'team.pglite');
  elsewhere = join(b.root, 'elsewhere');
  project = join(b.root, 'project');
  mkdirSync(elsewhere);
  mkdirSync(project);
  writeFileSync(join(project, '.gbrain-mount'), 'example-team\n');
  expect((await run(['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
  await open(teamDb, (e) => e.initSchema());
  writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
    { id: 'example-team', path: join(b.root, 'team-clone'), engine: 'pglite', database_path: teamDb, enabled: true },
    { id: 'example-off', path: join(b.root, 'off-clone'), engine: 'pglite', database_path: join(b.root, 'off.pglite'), enabled: false },
  ] }), { mode: 0o600 });
}, 300_000);

describe('gbrain auth acts on the selected brain', () => {
  test('a key made or revoked on a mounted brain is that brain\'s key', async () => {
    const own = await run(['auth', 'create', 'alice-example', '--scopes', 'read']);
    expect(own.exitCode, own.stderr).toBe(0);
    const team = await run(['--brain', 'example-team', 'auth', 'create', 'alice-example', '--scopes', 'read']);
    expect(team.exitCode, team.stderr).toBe(0);
    expect(team.stderr).toContain('Brain: example-team');
    expect(team.stdout).toContain('gbrain auth revoke "alice-example" --brain example-team');
    expect([await accepted(teamDb, secretOf(team.stdout)), await accepted(hostDb, secretOf(team.stdout))]).toEqual([true, false]);

    const revoked = await run(['--brain', 'example-team', 'auth', 'revoke', 'alice-example']);
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect([await accepted(teamDb, secretOf(team.stdout)), await accepted(hostDb, secretOf(own.stdout))]).toEqual([false, true]);
    expect([await keys(hostDb), await keys(teamDb)]).toEqual([['alice-example'], ['alice-example revoked']]);
  }, 600_000);

  test('GBRAIN_BRAIN_ID and a folder pin select the brain too, and --brain host wins over the folder', async () => {
    const names = async (args: string[], env?: Record<string, string>, cwd?: string) => JSON.parse((await run([...args, 'auth', 'list', '--json'], env, cwd)).stdout).map((r: { status?: string; revoked_at?: string | null; name: string }) => r.name);
    expect((await run(['auth', 'create', 'team-only', '--scopes', 'read'], { GBRAIN_BRAIN_ID: 'example-team' })).exitCode).toBe(0);
    expect(await names([], { GBRAIN_BRAIN_ID: 'example-team' })).toContain('team-only');
    expect(await names([], {}, project)).toContain('team-only');
    expect(await names(['--brain', 'host'], {}, project)).toEqual(['alice-example']);
  }, 600_000);

  test('clients, and connect --register, use that brain', async () => {
    const made = await run(['--brain', 'example-team', 'auth', 'register-client', 'example-client', '--grant-types', 'client_credentials', '--scopes', 'read']);
    expect(made.exitCode, made.stderr).toBe(0);
    const id = made.stdout.match(/Client ID:\s+(\S+)/)![1]!;
    expect((await run(['--brain', 'host', 'auth', 'revoke-client', id])).exitCode).toBe(1);
    expect((await run(['--brain', 'example-team', 'auth', 'revoke-client', id])).exitCode).toBe(0);
    const connected = await run(['--brain', 'example-team', 'connect', 'https://brain.example/mcp', '--agent', 'perplexity', '--oauth', '--register', '--name', 'example-agent']);
    expect(connected.exitCode, connected.stderr).toBe(0);
    expect([await clients(hostDb), await clients(teamDb)]).toEqual([[], ['example-agent']]);
  }, 600_000);

  test('an unknown or disabled brain, a computer that uses a remote brain, and the commands that only know the host change no key', async () => {
    const before = [await keys(hostDb), await keys(teamDb)];
    for (const brain of ['example-missing', 'example-off']) {
      for (const args of [['create', 'stray', '--scopes', 'read'], ['revoke', 'alice-example']]) {
        const r = await run(['--brain', brain, 'auth', ...args]);
        expect(r.exitCode, args.join(' ')).not.toBe(0);
        expect(r.stderr).toContain(brain);
      }
    }
    for (const args of [['mcp', 'expose', '--dry-run', '--no-tailscale', '--no-service'], ['bootstrap', 'harness', '--harness', 'claude-code', '--yes']]) {
      const r = await run(['--brain', 'example-team', ...args]);
      expect(r.exitCode, args.join(' ')).not.toBe(0);
      expect(r.stderr, args.join(' ')).toContain('this command names brain example-team. Nothing was changed.');
    }
    const config = join(b.home, '.gbrain', 'config.json'), original = readFileSync(config, 'utf8');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(original), remote_mcp: { issuer_url: 'https://brain.example', mcp_url: 'https://brain.example/mcp', oauth_client_id: 'example' } }));
    try {
      const r = await run(['auth', 'create', 'stray', '--scopes', 'read']);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('uses the brain at https://brain.example/mcp');
    } finally { writeFileSync(config, original); }
    expect([await keys(hostDb), await keys(teamDb)]).toEqual(before);
  }, 600_000);
});
