/**
 * gbrain auth uses the brain named with --brain, GBRAIN_BRAIN_ID or the session's directory (GST-7154).
 *
 * 1. Protects: with a host brain and a mounted brain, every `gbrain auth` command that opens a brain opens the named
 *    one and says which on stderr; an unknown or disabled mount is refused; `gbrain connect --register` passes the
 *    named brain on; `gbrain bootstrap` harness, uninstall and verify and `gbrain google` connect, setup and status
 *    refuse one that is not host, and so do `gbrain mcp expose` and `gbrain skills` personal-source, follow-dir and
 *    share. A directory whose own brain can't be used is refused, never sent to host.
 * 2. Fails when: a command opens a brain other than the named one.
 * 3. Existing coverage: brain-flag-routing.serial.test.ts (commands that open their engine through connectEngine),
 *    auth-*.test.ts (each subcommand on one brain).
 * 4. Real seams: `bun src/cli.ts auth` spawned against a temp HOME with two PGLite brains, read back through the engine
 *    and through the token verifier the HTTP server uses.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { box, CLEAN, removeTempDirs, type Box } from './helpers/setup-serves-box.ts';

afterAll(removeTempDirs);

type Row = { id: string; name: string; revoked: boolean };
let b: Box, hostDb: string, teamDb: string, elsewhere: string, project: string;

async function open<T>(path: string, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: path };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await engine.disconnect(); }
}
const keys = (path: string) => open(path, (e) => e.executeRaw<Row>('SELECT id::text AS id, name, revoked_at IS NOT NULL AS revoked FROM access_tokens ORDER BY name, id'));
const clients = (path: string) => open(path, async (e) => (await e.executeRaw<{ name: string }>('SELECT client_name AS name FROM oauth_clients ORDER BY client_name')).map((r) => r.name));
const accepted = (path: string, secret: string) => open(path, async (e) => {
  try { await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e) }).verifyAccessToken(secret); return true; } catch { return false; }
});
const auth = (args: string[], env: Record<string, string> = {}, cwd = elsewhere) => runCli(args, {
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
  expect((await auth(['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
  await open(teamDb, (e) => e.initSchema());
  writeFileSync(join(b.home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
    { id: 'example-team', path: join(b.root, 'team-clone'), engine: 'pglite', database_path: teamDb, enabled: true },
    { id: 'example-off', path: join(b.root, 'off-clone'), engine: 'pglite', database_path: join(b.root, 'off.pglite'), enabled: false },
  ] }), { mode: 0o600 });
}, 300_000);

describe('gbrain auth acts on the named brain', () => {
  test('create, list and revoke by name and by id use the named brain', async () => {
    const own = await auth(['auth', 'create', 'member-alice-example', '--scopes', 'read']);
    expect(own.exitCode, own.stderr).toBe(0);
    expect(own.stderr).toContain('Brain: host');
    const team = await auth(['--brain', 'example-team', 'auth', 'create', 'member-alice-example', '--scopes', 'read']);
    expect(team.exitCode, team.stderr).toBe(0);
    expect(team.stderr).toContain('Brain: example-team');
    expect(team.stdout).toContain('gbrain auth revoke "member-alice-example" --brain example-team');
    const [hostKey] = await keys(hostDb), [teamKey] = await keys(teamDb);
    expect(await accepted(teamDb, secretOf(team.stdout))).toBe(true);

    for (const [args, env, cwd] of [[['--brain', 'example-team', 'auth', 'list', '--json'], {}, elsewhere], [['auth', 'list', '--json'], { GBRAIN_BRAIN_ID: 'example-team' }, elsewhere], [['auth', 'list', '--json'], {}, project]] as const) {
      expect(JSON.parse((await auth([...args], env, cwd)).stdout).map((r: Row) => r.id)).toEqual([teamKey!.id]);
    }
    expect(JSON.parse((await auth(['--brain', 'host', 'auth', 'list', '--json'], {}, project)).stdout).map((r: Row) => r.id)).toEqual([hostKey!.id]);

    const revoked = await auth(['--brain', 'example-team', 'auth', 'revoke', 'member-alice-example']);
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(revoked.stderr).toContain('Brain: example-team');
    expect(await accepted(teamDb, secretOf(team.stdout))).toBe(false);
    expect(await accepted(hostDb, secretOf(own.stdout))).toBe(true);
    expect(await keys(hostDb)).toEqual([hostKey!]);

    const again = await auth(['--brain', 'example-team', 'auth', 'create', 'by-id', '--scopes', 'read']);
    const byId = (await keys(teamDb)).find((k) => k.name === 'by-id')!;
    expect((await auth(['--brain', 'host', 'auth', 'revoke', '--id', byId.id])).exitCode).toBe(1);
    expect(await accepted(teamDb, secretOf(again.stdout))).toBe(true);
    expect((await auth(['--brain', 'example-team', 'auth', 'revoke', '--id', byId.id])).exitCode).toBe(0);
    expect(await accepted(teamDb, secretOf(again.stdout))).toBe(false);
  }, 600_000);

  test('register-client, clients, rescope, permissions, set-min-trust and revoke-client act on that brain', async () => {
    const at = (...args: string[]) => auth(['--brain', 'example-team', 'auth', ...args]);
    const before = await keys(hostDb);
    const made = await at('register-client', 'example-client', '--grant-types', 'client_credentials', '--scopes', 'read');
    expect(made.exitCode, made.stderr).toBe(0);
    const id = made.stdout.match(/Client ID:\s+(\S+)/)![1]!;
    expect(made.stdout).toContain(`gbrain auth revoke-client "${id}" --brain example-team`);
    expect([await clients(hostDb), await clients(teamDb)]).toEqual([[], ['example-client']]);
    expect(JSON.parse((await at('clients', '--json')).stdout).clients.map((c: { client_id: string }) => c.client_id)).toEqual([id]);
    expect((await at('rescope', '--client', id, '--operations', 'search')).exitCode).toBe(0);
    expect((await at('create', 'scoped', '--scopes', 'read')).exitCode).toBe(0);
    for (const args of [['rescope', '--token', 'scoped', '--takes-holders', 'world'], ['permissions', 'scoped', 'set-takes-holders', 'world'], ['set-min-trust', 'scoped', 'user_confirmed']]) {
      const r = await at(...args);
      expect(r.exitCode, args.join(' ') + r.stderr).toBe(0);
      expect(r.stderr).toContain('Brain: example-team');
    }
    expect((await at('revoke-client', id)).exitCode).toBe(0);
    expect([await clients(hostDb), await clients(teamDb)]).toEqual([[], []]);
    expect(await keys(hostDb)).toEqual(before);
  }, 600_000);

  test('an unknown or disabled brain refuses and changes neither brain', async () => {
    const before = [await keys(hostDb), await keys(teamDb)];
    for (const brain of ['example-missing', 'example-off']) {
      for (const args of [['create', 'stray', '--scopes', 'read'], ['revoke', 'member-alice-example'], ['list']]) {
        const r = await auth(['--brain', brain, 'auth', ...args]);
        expect(r.exitCode, args.join(' ')).not.toBe(0);
        expect(r.stderr).toContain(brain);
        expect(r.stdout).not.toContain('revoked');
      }
    }
    expect([await keys(hostDb), await keys(teamDb)]).toEqual(before);
  }, 600_000);

  test("a directory whose own brain can't be used refuses unless --brain names one", async () => {
    const before = [await keys(hostDb), await keys(teamDb)];
    const off = join(b.root, 'off-clone'), odd = join(b.root, 'odd'), pin = join(odd, '.gbrain-mount');
    mkdirSync(off);
    mkdirSync(odd);
    const commands = [['auth', 'create', 'stray', '--scopes', 'read'], ['auth', 'local-writer', 'list'], ['access', 'member', 'add', 'stray'], ['google', 'setup', '--account', 'alice@example.com', '--services', 'gmail'], ['google', 'attachments', 'backfill', '--source', 'example-mail'], ['guests', 'init', '--source', 'example-guests', '--yes']];
    const refuses = async (cwd: string, why: string, list = commands) => {
      for (const args of list) {
        const r = await auth(args, {}, cwd);
        expect(r.exitCode, `${why}: ${args.join(' ')}`).not.toBe(0);
        expect(r.stdout + r.stderr, args.join(' ')).toContain('No brain was chosen, and nothing was changed');
        expect(r.stdout + r.stderr, args.join(' ')).toContain(why);
      }
    };
    await refuses(off, 'brain example-off, which is disabled');
    writeFileSync(pin, 'Not A Brain\n');
    await refuses(odd, "doesn't hold a brain id");
    writeFileSync(pin, 'example-team\n');
    chmodSync(pin, 0o666);
    await refuses(odd, 'can be changed by anyone', commands.slice(0, 1));
    rmSync(pin);
    symlinkSync(join(project, '.gbrain-mount'), pin);
    await refuses(odd, 'is a link', [...commands.slice(0, 1), ['library', 'grant', 'example-library', 'member:alice-example'], ['library', 'revoke', 'example-library', 'member:alice-example']]);
    const env = join(b.root, 'env');
    mkdirSync(env);
    writeFileSync(join(env, '.env'), 'GBRAIN_BRAIN_ID=${EXAMPLE_BRAIN:-example-team}\n');
    await refuses(env, 'sets GBRAIN_BRAIN_ID to a value gbrain did not use', commands.slice(0, 4));
    expect((await auth(['auth', 'list'], { GBRAIN_BRAIN_ID: 'example-team' }, env)).stderr).toContain('Brain: example-team');
    expect((await auth(['--brain', 'host', 'auth', 'list'], {}, env)).stderr).toContain('Brain: host');
    const blank = await auth(['auth', 'create', 'stray', '--scopes', 'read'], { GBRAIN_BRAIN_ID: '' }, env);
    expect(blank.exitCode).not.toBe(0);
    expect(blank.stdout + blank.stderr).toContain('No brain was chosen, and nothing was changed');
    writeFileSync(join(env, '.env'), 'GBRAIN_BRAIN_ID=\n');
    expect((await auth(['auth', 'list'], {}, env)).stderr).toContain('Brain: host');
    writeFileSync(join(env, '.env'), 'GBRAIN_BRAIN_ID=example-team\n');
    expect((await auth(['auth', 'list'], {}, env)).stderr).toContain('Brain: example-team');
    const atHome = join(b.home, '.gbrain-mount');
    writeFileSync(atHome, 'example-team\n');
    const unsafe = await auth(['google', 'attachments', 'backfill', '--source', 'example-mail'], {}, b.home);
    rmSync(atHome);
    expect(unsafe.exitCode).toBe(2);
    expect(unsafe.stderr).toContain('unsafe .gbrain-mount file');
    expect([await keys(hostDb), await keys(teamDb)]).toEqual(before);
    expect((await auth(['--brain', 'host', 'auth', 'list'], {}, odd)).exitCode).toBe(0);
  }, 600_000);

  test("a directory this user can't look into refuses only when another brain is mounted", async () => {
    const { unusableFolderBrain } = await import('../src/core/brain-resolver.ts');
    const loop = join(b.root, 'loop'), closed = join(b.root, 'closed'), inside = join(closed, 'work');
    symlinkSync(loop, loop);
    mkdirSync(inside, { recursive: true });
    const team = { id: 'example-team', path: join(b.root, 'team-clone'), engine: 'pglite' as const, database_path: teamDb, enabled: true };
    chmodSync(closed, 0o000);
    try {
      for (const dir of process.getuid?.() === 0 ? [loop] : [loop, inside]) {
        expect(unusableFolderBrain(dir, () => [])).toBeNull();
        expect(unusableFolderBrain(dir, () => [team])).toContain("can't be read");
        expect(unusableFolderBrain(dir, () => { throw new Error('unreadable mounts file'); })).toContain("can't be read");
      }
    } finally { chmodSync(closed, 0o700); }
  });

  test('a brain id wins over another brain with that alias', async () => {
    const mounts = join(b.root, 'aliased-mounts.json');
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [
      { id: 'example-other', alias: 'example-team', path: join(b.root, 'other-clone'), engine: 'pglite', database_path: join(b.root, 'other.pglite'), enabled: true },
      { id: 'example-team', path: join(b.root, 'team-clone'), engine: 'pglite', database_path: teamDb, enabled: true },
    ] }), { mode: 0o600 });
    const r = await auth(['--brain', 'example-team', 'auth', 'local-writer', 'register', 'cli', '--dry-run'], { GBRAIN_MOUNTS_PATH: mounts });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(existsSync(join(b.root, 'other.pglite'))).toBe(false);
  }, 600_000);

  test('a computer that uses a brain on another machine changes no local key', async () => {
    const config = join(b.home, '.gbrain', 'config.json'), original = readFileSync(config, 'utf8');
    const before = await keys(hostDb);
    writeFileSync(config, JSON.stringify({ ...JSON.parse(original), remote_mcp: { issuer_url: 'https://brain.example', mcp_url: 'https://brain.example/mcp', oauth_client_id: 'example' } }));
    try {
      for (const args of [['create', 'stray', '--scopes', 'read'], ['revoke', 'member-alice-example']]) {
        const r = await auth(['auth', ...args]);
        expect(r.exitCode, args.join(' ')).toBe(1);
        expect(r.stderr).toContain('uses the brain at https://brain.example/mcp');
      }
    } finally { writeFileSync(config, original); }
    expect(await keys(hostDb)).toEqual(before);
  }, 600_000);

  test('mcp expose and the skills commands that use the brain refuse another one', async () => {
    for (const args of [['mcp', 'expose', '--dry-run', '--no-tailscale', '--no-service'], ['skills', 'personal-source', '--enable', '--yes'], ['skills', 'follow-dir', '--sync'], ['skills', 'share', project, '--to', 'default', '--yes']]) {
      const r = await auth(['--brain', 'example-team', ...args]);
      expect(r.exitCode, args.join(' ')).not.toBe(0);
      expect(r.stdout + r.stderr, args.join(' ')).toContain('this command selects brain example-team. Nothing was changed.');
    }
    const rows = await open(hostDb, (e) => e.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id'));
    expect(rows.map((r) => r.id)).toEqual(['default']);
  }, 600_000);

  test("skills follow-dir with --brain host never asks the brain of the session's directory", async () => {
    const own = box(), at = join(own.root, 'work');
    mkdirSync(at);
    const run = (...args: string[]) => auth(args, { HOME: own.home, GBRAIN_HOME: own.home, GBRAIN_MOUNTS_PATH: join(own.home, '.gbrain', 'mounts.json') }, at);
    expect((await run('init', '--pglite', '--no-embedding', '--json')).exitCode).toBe(0);
    writeFileSync(join(at, '.gbrain-mount'), 'example-missing\n');
    for (const args of [['personal-source', '--enable', '--yes'], ['follow-dir', '--enroll', '--yes'], ['follow-dir', '--sync']]) {
      const r = await run('--brain', 'host', 'skills', ...args);
      expect(r.stdout + r.stderr, args.join(' ')).not.toContain('example-missing');
      expect(r.exitCode, args.join(' ') + r.stdout + r.stderr).toBe(0);
    }
  }, 600_000);

  test('access member disable, local-writer and connect --register act on the named brain, and bootstrap harness, uninstall and verify refuse one', async () => {
    const at = (...args: string[]) => auth(['--brain', 'example-team', ...args]);
    for (const args of [['access', 'member', 'add', 'bob-example'], ['access', 'member', 'disable', 'bob-example']]) {
      const r = await at(...args);
      expect(r.exitCode, args.join(' ') + r.stderr).toBe(0);
    }
    const members = (path: string) => open(path, async (e) => (await e.executeRaw<{ id: string; status: string }>("SELECT id, CASE WHEN disabled_at IS NULL THEN 'enabled' ELSE 'disabled' END AS status FROM access_members WHERE id = 'bob-example'")).map((r) => r.status));
    expect([await members(hostDb), await members(teamDb)]).toEqual([[], ['disabled']]);

    const writers = await at('auth', 'local-writer', 'list');
    expect(writers.exitCode, writers.stderr).toBe(0);
    expect(writers.stderr).toContain('Brain: example-team');

    const connected = await at('connect', 'https://brain.example/mcp', '--agent', 'perplexity', '--oauth', '--register', '--name', 'example-agent');
    expect(connected.exitCode, connected.stderr).toBe(0);
    expect(connected.stderr).toContain('Brain: example-team');
    expect([await clients(hostDb), await clients(teamDb)]).toEqual([[], ['example-agent']]);

    const before = [await keys(hostDb), await keys(teamDb)];
    for (const args of [['--yes'], ['--remove', '--yes'], ['--status']]) {
      const r = await at('bootstrap', 'harness', '--harness', 'claude-code', ...args);
      expect(r.exitCode, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('this command selects brain example-team. Nothing was changed.');
    }
    for (const args of [['uninstall', '--delete-brain', '--yes'], ['verify']]) {
      const r = await at('bootstrap', ...args, '--workspace', project);
      expect(r.exitCode, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('this command selects brain example-team. Nothing was changed.');
    }
    expect([await keys(hostDb), await keys(teamDb)]).toEqual(before);
  }, 600_000);

  test('a revoke that leaves the credential active on that brain fails', async () => {
    const at = (...args: string[]) => auth(['--brain', 'example-team', 'auth', ...args]);
    expect((await at('create', 'kept-example', '--scopes', 'read')).exitCode).toBe(0);
    const id = (await at('register-client', 'kept-client', '--grant-types', 'client_credentials', '--scopes', 'read')).stdout.match(/Client ID:\s+(\S+)/)![1]!;
    const sql = (text: string) => open(teamDb, (e) => e.executeRaw(text));
    await sql(`CREATE FUNCTION keep_example() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF TG_OP = ''DELETE'' THEN INSERT INTO oauth_clients SELECT OLD.*; RETURN NULL; END IF; RETURN OLD; END'`);
    await sql('CREATE TRIGGER keep_token BEFORE UPDATE ON access_tokens FOR EACH ROW EXECUTE FUNCTION keep_example()');
    await sql('CREATE TRIGGER keep_client AFTER DELETE ON oauth_clients FOR EACH ROW EXECUTE FUNCTION keep_example()');
    try {
      const key = (await keys(teamDb)).find((k) => k.name === 'kept-example')!;
      for (const args of [['revoke', 'kept-example'], ['revoke', '--id', key.id], ['revoke-client', id]]) {
        const r = await at(...args);
        expect(r.exitCode, args.join(' ') + r.stdout).toBe(1);
        expect(r.stderr).toContain('is still active on brain example-team');
        expect(r.stdout).not.toContain('revoked');
      }
    } finally {
      await sql('DROP TRIGGER keep_token ON access_tokens');
      await sql('DROP TRIGGER keep_client ON oauth_clients');
    }
    expect((await at('local-writer', 'register', 'cli')).exitCode).toBe(0);
    const writer = JSON.parse((await at('local-writer', 'list')).stdout) as Record<string, { id: string }[]>;
    const writerId = Object.values(writer).find(Array.isArray)![0]!.id;
    await sql('CREATE TRIGGER keep_writer BEFORE UPDATE ON persistence_local_writers FOR EACH ROW EXECUTE FUNCTION keep_example()');
    const kept = await at('local-writer', 'revoke', writerId);
    await sql('DROP TRIGGER keep_writer ON persistence_local_writers');
    expect(kept.exitCode, kept.stdout).toBe(1);
    expect(JSON.parse(kept.stdout)).toEqual({ id: writerId, revoked: false });
    expect(kept.stderr).toContain('was not revoked on brain example-team');
    expect((await at('local-writer', 'revoke', writerId)).exitCode).toBe(0);
    for (const args of [['revoke', 'kept-example'], ['revoke-client', id]]) expect((await at(...args)).exitCode).toBe(0);
  }, 600_000);

  test('google connect, setup and status work on host only and refuse another brain', async () => {
    const credentials = join(b.home, '.gbrain', 'credentials.json');
    const sources = (path: string) => open(path, async (e) => (await e.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id')).map((r) => r.id));
    for (const [args, env, cwd] of [[['--brain', 'example-team'], {}, elsewhere], [[], { GBRAIN_BRAIN_ID: 'example-team' }, elsewhere], [[], {}, project]] as const) {
      for (const sub of [['connect', '--import', '-'], ['setup', '--account', 'alice@example.com', '--services', 'gmail'], ['status']]) {
        const r = await auth([...args, 'google', ...sub], env, cwd);
        expect(r.exitCode, sub.join(' ')).toBe(2);
        expect(r.stderr).toContain('this command selects brain example-team. Nothing was changed.');
      }
    }
    expect(existsSync(credentials)).toBe(false);
    expect([await sources(hostDb), await sources(teamDb)]).toEqual([['default'], ['default']]);
    const next = JSON.parse((await auth(['--brain', 'host', 'google', 'connect', '--json'], {}, project)).stdout);
    expect(next.next_action.command).toBe('gbrain google connect --client-json <path> --brain host');
    const own = await auth(['--brain', 'host', 'google', 'status'], {}, project);
    expect(own.stdout + own.stderr).toContain('No Google accounts connected');
  }, 600_000);
});
