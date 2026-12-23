/** Parallel import and sync write through the brain they were given, beside this computer's own PostgreSQL brain. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { runImport } from '../../src/commands/import.ts';
import { performSync } from '../../src/commands/sync.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import * as db from '../../src/core/db.ts';
import { loadGbrainEnvFile } from '../../src/core/gbrain-env-file.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { runCli } from '../helpers/cli-spawn.ts';
import { withEnv } from '../helpers/with-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('parallel import and sync beside another PostgreSQL brain', () => {
  let admin: ReturnType<typeof postgres>;
  let own: PostgresEngine;
  let ownUrl: string;
  let teamUrl: string;
  let root: string;
  const databases: string[] = [];
  const open = async (url: string) => {
    const engine = new PostgresEngine();
    await engine.connect({ database_url: url, poolSize: 2 });
    return engine;
  };
  const createDatabase = async () => {
    const name = `gbrain_test_parallel_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    databases.push(name);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    const engine = await open(url.toString());
    expect((await engine.executeRaw<{ name: string }>('SELECT current_database() AS name'))[0]!.name).toBe(name);
    await engine.initSchema();
    return { url: url.toString(), engine };
  };
  const databaseOf = async (engine: BrainEngine) => (await engine.executeRaw<{ name: string }>('SELECT current_database() AS name'))[0]?.name;
  const slugs = async (engine: BrainEngine) =>
    (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug')).map(row => row.slug);
  const notes = (dir: string, name: string, count: number) => {
    mkdirSync(dir, { recursive: true });
    return Array.from({ length: count }, (_, i) => {
      const slug = `${name}-${String(i).padStart(3, '0')}`;
      writeFileSync(join(dir, `${slug}.md`), `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\nExample note ${slug}.\n`);
      return slug;
    });
  };
  const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  const commit = (repo: string) => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'notes'); };
  const asOwnComputer = <T>(run: () => Promise<T>) =>
    withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_DIRECT_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, run);

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
    ({ url: ownUrl, engine: own } = await createDatabase());
    const team = await createDatabase();
    teamUrl = team.url;
    await team.engine.disconnect();
  }, 180_000);
  afterAll(async () => {
    await own?.disconnect();
    for (const name of databases) await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.end();
  }, 60_000);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'parallel-import-engine-'));
    mkdirSync(join(root, '.gbrain'));
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: ownUrl, embedding_disabled: true }), { mode: 0o600 });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  for (const kind of ['postgres', 'pglite'] as const) {
    describe(`${kind} brain`, () => {
      let team: BrainEngine;
      beforeEach(async () => {
        if (kind === 'postgres') team = await open(teamUrl);
        else {
          team = new PGLiteEngine();
          await team.connect({});
          await team.initSchema();
        }
        for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
        await team.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
      }, 60_000);
      afterEach(async () => { await team.disconnect(); });

      test('import --workers', () => asOwnComputer(async () => {
        const expected = notes(join(root, 'notes'), 'imported', 8);
        const result = await runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '4']);
        expect(result.imported).toBe(8);
        expect(await slugs(own)).toEqual([]);
        expect(await slugs(team)).toEqual(expected);
      }), 120_000);

      test('first sync, then a sync of more than 100 files', () => asOwnComputer(async () => {
        const repo = join(root, 'repo');
        const first = notes(repo, 'first', 3);
        git(repo, 'init', '-q');
        commit(repo);
        expect((await performSync(team, { repoPath: repo, noPull: true, noEmbed: true })).status).toBe('first_sync');
        expect(await slugs(own)).toEqual([]);
        expect(await slugs(team)).toEqual(first);
        const second = notes(repo, 'second', 101);
        commit(repo);
        expect((await performSync(team, { repoPath: repo, noPull: true, noEmbed: true })).added).toBe(101);
        expect(await slugs(own)).toEqual([]);
        expect(await slugs(team)).toEqual([...first, ...second]);
      }), 180_000);
    });
  }

  for (const [name, address, reaches] of [
    ['an engine that does not say where it is connected imports one file at a time', undefined, true],
    ['an engine whose address cannot be reached fails and writes nowhere', 'postgresql://postgres@127.0.0.1:1/gbrain_test', false],
  ] as const) {
    test(name, () => asOwnComputer(async () => {
      const connected = await open(teamUrl);
      try {
        for (const engine of [own, connected]) await engine.executeRaw('DELETE FROM pages');
        await connected.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
        const team = new Proxy(connected, {
          get(target, key) {
            if (key === 'connectedDatabaseUrl') return address;
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const imported = notes(join(root, 'notes'), 'imported', 4);
        const repo = join(root, 'repo');
        const synced = notes(repo, 'synced', 4);
        git(repo, 'init', '-q');
        commit(repo);
        const runs = [
          () => runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '2']),
          () => performSync(team, { repoPath: repo, noPull: true, noEmbed: true, concurrency: 2 }),
        ];
        for (const run of runs) {
          if (reaches) await run();
          else await expect(run()).rejects.toThrow();
        }
        expect(await slugs(own)).toEqual([]);
        expect(await slugs(connected)).toEqual(reaches ? [...imported, ...synced] : []);
      } finally {
        await connected.disconnect();
      }
    }), 180_000);
  }

  test('an engine stays on its brain after the caller reuses its settings for another one', () => asOwnComputer(async () => {
    const settings = { database_url: teamUrl, poolSize: 2 };
    const team = new PostgresEngine();
    await team.connect(settings);
    try {
      for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
      settings.database_url = ownUrl;
      const expected = notes(join(root, 'notes'), 'imported', 4);
      await runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '2']);
      await team.reconnect();
      expect(await slugs(own)).toEqual([]);
      expect(await slugs(team)).toEqual(expected);
    } finally {
      await team.disconnect();
    }
  }), 120_000);

  test('a brain whose address names no database never gets workers on the one PGDATABASE names later', () => asOwnComputer(async () => {
    const address = new URL(teamUrl);
    const teamName = address.pathname.slice(1);
    address.pathname = '/';
    const team = new PostgresEngine();
    await withEnv({ PGDATABASE: teamName }, () => team.connect({ database_url: address.toString(), poolSize: 2 }));
    try {
      for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
      await team.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
      const imported = notes(join(root, 'notes'), 'imported', 4);
      const repo = join(root, 'repo');
      const synced = notes(repo, 'synced', 4);
      git(repo, 'init', '-q');
      commit(repo);
      await withEnv({ PGDATABASE: new URL(ownUrl).pathname.slice(1), PGHOST: '127.0.0.1,localhost', PGPORT: '1' }, async () => {
        await runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '2']);
        await performSync(team, { repoPath: repo, noPull: true, noEmbed: true, concurrency: 2 });
      });
      expect(await slugs(own)).toEqual([]);
      expect(await slugs(team)).toEqual([...imported, ...synced]);
      const stray = new PostgresEngine();
      await expect(stray.connect({ database_url: ownUrl, poolSize: 1, workerOf: team })).rejects.toThrow('could not confirm that it reached the same database');
    } finally {
      await team.disconnect();
    }
  }), 180_000);

  for (const [name, poolSize] of [['a named brain', 2], ['the main connection', undefined]] as const) {
    test(`${name} reconnects to the database it reached first, not the one the PG variables name now`, () => asOwnComputer(async () => {
      const address = new URL(teamUrl);
      const teamName = address.pathname.slice(1);
      address.pathname = '/';
      const team = new PostgresEngine();
      await withEnv({ PGDATABASE: teamName }, () => team.connect({ database_url: address.toString(), poolSize }));
      try {
        for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
        await team.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
        const imported = notes(join(root, 'notes'), 'imported', 4);
        const repo = join(root, 'repo');
        const synced = notes(repo, 'synced', 4);
        git(repo, 'init', '-q');
        commit(repo);
        const lose = async () => {
          await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${teamName}`;
          if (!poolSize) await db.disconnect();
          await team.reconnect();
        };
        await withEnv({ PGDATABASE: new URL(ownUrl).pathname.slice(1), PGHOST: '127.0.0.1', PGPORT: '1' }, async () => {
          await lose();
          await runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '1']);
          await lose();
          await performSync(team, { repoPath: repo, noPull: true, noEmbed: true, concurrency: 1 });
        });
        expect(await slugs(own)).toEqual([]);
        expect(await slugs(team)).toEqual([...imported, ...synced]);
      } finally {
        await team.disconnect();
      }
    }), 180_000);
  }

  test('the main connection refuses one that was opened again on another database', () => asOwnComputer(async () => {
    const address = new URL(teamUrl);
    const teamName = address.pathname.slice(1);
    address.pathname = '/';
    const [team, other] = [new PostgresEngine(), new PostgresEngine()];
    try {
      await withEnv({ PGDATABASE: teamName }, () => team.connect({ database_url: address.toString() }));
      await db.disconnect();
      await expect(withEnv({ PGDATABASE: new URL(ownUrl).pathname.slice(1) }, () => other.connect({ database_url: address.toString() }))).rejects.toThrow('Database connection address mismatch');
      await db.connect({ database_url: ownUrl });
      await expect(team.executeRaw('SELECT 1')).rejects.toThrow('Database connection address mismatch');
      await expect(team.reconnect()).rejects.toThrow('Database connection URL mismatch');
      await db.disconnect();
      await withEnv({ PGDATABASE: teamName }, () => other.connect({ database_url: address.toString() }));
      await team.reconnect();
      expect((await team.executeRaw<{ name: string }>('SELECT current_database() AS name'))[0]?.name).toBe(teamName);
    } finally {
      await db.disconnect();
    }
  }), 60_000);

  test('the main connection refuses an engine that PGDATABASE sends elsewhere, and direct transactions stay', () => asOwnComputer(async () => {
    const address = new URL(teamUrl);
    const teamName = address.pathname.slice(1);
    address.pathname = '/';
    const url = address.toString();
    const team = new PostgresEngine();
    try {
      await withEnv({ PGDATABASE: teamName, GBRAIN_DIRECT_DATABASE_URL: url }, () => team.connect({ database_url: url }));
      await withEnv({ PGDATABASE: new URL(ownUrl).pathname.slice(1) }, async () => {
        await expect(new PostgresEngine().connect({ database_url: url })).rejects.toThrow('Database connection address mismatch');
        const reached = await team.transactionDirect(tx => tx.executeRaw<{ name: string }>('SELECT current_database() AS name'));
        expect(reached[0]?.name).toBe(teamName);
      });
    } finally {
      await db.disconnect();
    }
  }), 60_000);

  for (const [name, poolSize] of [['a named brain', 2], ['the main connection', undefined]] as const) {
    test(`${name} closed and opened again: refused while PGDATABASE names another database, the same database after that`, () => asOwnComputer(async () => {
      const teamName = new URL(teamUrl).pathname.slice(1);
      const ownName = new URL(ownUrl).pathname.slice(1);
      await admin.unsafe(`CREATE ROLE ${teamName} LOGIN SUPERUSER PASSWORD 'example'`);
      const address = new URL(teamUrl);
      Object.assign(address, { pathname: '/', username: teamName, password: 'example' });
      const open = { database_url: address.toString(), poolSize };
      const close = async (engine: PostgresEngine) => { await engine.disconnect(); if (!poolSize) await db.disconnect(); };
      const [team, again] = [new PostgresEngine(), new PostgresEngine()];
      try {
        await withEnv({ PGDATABASE: undefined }, async () => {
          await team.connect(open);
          for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
          await close(team);
          await expect(withEnv({ PGDATABASE: ownName }, () => again.connect(open))).rejects.toThrow('Database connection address mismatch');
          writeFileSync(join(root, '.env'), `PGDATABASE=${ownName}\n`);
          loadGbrainEnvFile(() => root);
          expect(process.env.PGDATABASE).toBe(ownName);
          await expect(again.connect(open)).rejects.toThrow('Database connection address mismatch');
          delete process.env.PGDATABASE;
          await again.connect(open);
          try {
            const imported = notes(join(root, 'notes'), 'imported', 4);
            await runImport(again, [join(root, 'notes'), '--no-embed', '--workers', '2']);
            expect(await slugs(own)).toEqual([]);
            expect(await slugs(again)).toEqual(imported);
            expect(await databaseOf(again)).toBe(teamName);
          } finally {
            await close(again);
          }
        });
      } finally {
        await admin.unsafe(`DROP ROLE ${teamName}`);
      }
    }), 180_000);
  }

  test('a direct connection that opens after PGDATABASE changed reaches the database of the main one', () => asOwnComputer(async () => {
    const address = new URL(teamUrl);
    const teamName = address.pathname.slice(1);
    address.pathname = '/';
    const url = address.toString();
    const team = new PostgresEngine();
    await withEnv({ PGDATABASE: teamName, GBRAIN_DIRECT_DATABASE_URL: `${url}?application_name=direct` }, () => team.connect({ database_url: url, poolSize: 2 }));
    try {
      await withEnv({ PGDATABASE: new URL(ownUrl).pathname.slice(1) }, async () => {
        const [row] = await (await team.connectionManager!.ddl())`SELECT current_database() AS name`;
        expect(row?.name).toBe(teamName);
      });
    } finally {
      await team.disconnect();
    }
  }), 60_000);

  test('a first connection that failed keeps nothing', () => asOwnComputer(async () => {
    const address = new URL(teamUrl);
    const teamName = address.pathname.slice(1);
    address.pathname = '/';
    const url = `${address.toString()}?application_name=first_failed`;
    for (const poolSize of [2, undefined]) {
      const engine = new PostgresEngine();
      await expect(withEnv({ PGDATABASE: 'gbrain_test_no_such_database', GBRAIN_DIRECT_DATABASE_URL: `${url}_direct` }, () => engine.connect({ database_url: `${url}${poolSize ?? ''}`, poolSize }))).rejects.toThrow('gbrain_test_no_such_database');
      await withEnv({ PGDATABASE: teamName, GBRAIN_DIRECT_DATABASE_URL: `${url}_direct` }, () => engine.connect({ database_url: `${url}${poolSize ?? ''}`, poolSize }));
      try {
        expect(await databaseOf(engine)).toBe(teamName);
        const [row] = await (await engine.connectionManager!.ddl())`SELECT current_database() AS name`;
        expect(row?.name).toBe(teamName);
      } finally {
        await engine.disconnect();
        await db.disconnect();
      }
    }
  }), 60_000);

  test('the user stays when PGUSER changes, and a new PGPASSWORD is used', () => asOwnComputer(async () => {
    const role = `gbrain_test_role_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD 'before'`);
    const address = new URL(teamUrl);
    Object.assign(address, { username: '', password: '' });
    const team = new PostgresEngine();
    const user = async () => (await team.executeRaw<{ name: string }>('SELECT current_user AS name'))[0]?.name;
    try {
      await withEnv({ PGUSER: role, PGPASSWORD: 'before' }, () => team.connect({ database_url: address.toString(), poolSize: 2 }));
      await admin.unsafe(`ALTER ROLE ${role} PASSWORD 'after'`);
      await withEnv({ PGUSER: 'postgres', PGPASSWORD: 'after' }, () => team.reconnect());
      expect(await user()).toBe(role);
    } finally {
      await team.disconnect();
      await admin.unsafe(`DROP ROLE ${role}`);
    }
  }), 60_000);

  for (const [name, reopen] of [
    ['an address with an empty ?database=', (url: string) => `${url}?database=`],
    ['another schema', (url: string) => `${url}?SEARCH_PATH=other`],
    ['another address', () => ownUrl],
  ] as const) {
    test(`engines refuse the main connection after a program opens it again with ${name}`, () => asOwnComputer(async () => {
      const [team, joined] = [new PostgresEngine(), new PostgresEngine()];
      try {
        await team.connect({ database_url: teamUrl });
        await joined.connect({});
        expect((await joined.executeRaw<{ name: string }>('SELECT current_database() AS name'))[0]?.name).toBe(new URL(teamUrl).pathname.slice(1));
        await db.disconnect();
        await db.connect({ database_url: reopen(teamUrl) });
        for (const engine of [team, joined]) await expect(engine.executeRaw('SELECT 1')).rejects.toThrow('Database connection address mismatch');
      } finally {
        await db.disconnect();
      }
    }), 60_000);
  }

  test('a restricted role never reaches the server PGPORT names later', () => asOwnComputer(async () => {
    const { url, engine: setup } = await createDatabase();
    const role = `gbrain_test_role_${randomUUID().replaceAll('-', '')}`;
    const team = new PostgresEngine();
    let reached = 0;
    const later = createServer(socket => { reached++; socket.destroy(); });
    await new Promise<void>(resolve => { later.listen(0, '127.0.0.1', resolve); });
    try {
      await setup.executeRaw('REVOKE SELECT ON pg_locks FROM PUBLIC');
      await setup.executeRaw('REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
      await admin.unsafe(`CREATE ROLE ${role} LOGIN BYPASSRLS PASSWORD 'example'`);
      for (const what of ['SCHEMA public', 'ALL TABLES IN SCHEMA public', 'ALL SEQUENCES IN SCHEMA public']) await setup.executeRaw(`GRANT ALL ON ${what} TO ${role}`);
      const address = new URL(url);
      const port = address.port || '5432';
      Object.assign(address, { username: role, password: 'example', port: '' });
      await withEnv({ PGPORT: port }, () => team.connect({ database_url: address.toString(), poolSize: 2 }));
      const imported = notes(join(root, 'notes'), 'imported', 4);
      await withEnv({ PGPORT: String((later.address() as AddressInfo).port) }, async () => {
        await expect(runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '2'])).rejects.toThrow('could not confirm that it reached the same database');
        expect(await slugs(team)).toEqual([]);
        await team.reconnect();
        await runImport(team, [join(root, 'notes'), '--no-embed', '--workers', '1']);
      });
      expect(await slugs(team)).toEqual(imported);
      expect(reached).toBe(0);
    } finally {
      await team.disconnect();
      await new Promise(resolve => { later.close(resolve); });
      await setup.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
      await setup.disconnect();
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
    }
  }), 180_000);

  test('a direct connection that nothing proves is refused', () => asOwnComputer(async () => {
    const [named, other] = [await createDatabase(), await createDatabase()];
    const role = `gbrain_test_role_${randomUUID().replaceAll('-', '')}`;
    const withRole = (url: string) => Object.assign(new URL(url), { username: role, password: 'example' }).toString();
    try {
      await admin.unsafe(`CREATE ROLE ${role} LOGIN BYPASSRLS PASSWORD 'example'`);
      for (const { engine } of [named, other]) {
        for (const what of ['SCHEMA public', 'ALL TABLES IN SCHEMA public', 'ALL SEQUENCES IN SCHEMA public']) await engine.executeRaw(`GRANT ALL ON ${what} TO ${role}`);
      }
      for (const what of ['current_database()', 'pg_control_system()']) await other.engine.executeRaw(`REVOKE EXECUTE ON FUNCTION ${what} FROM PUBLIC`);
      await named.engine.executeRaw('REVOKE SELECT ON pg_locks FROM PUBLIC');
      for (const [query, derived] of [['', false], ['?application_name=CONNECT_TIMEOUT', false], ['', true]] as const) await withEnv({ GBRAIN_DIRECT_DATABASE_URL: withRole(other.url) + query }, async () => {
        const team = new PostgresEngine();
        await team.connect({ database_url: withRole(named.url), poolSize: 2 });
        if (derived) Object.assign(team.connectionManager!, { _isSupabase: true, _directUrlAutoDerived: true });
        const refusal = await team.transactionDirect(tx => tx.executeRaw("INSERT INTO config (key, value) VALUES ('example.direct', 'yes')")).then(() => null, (err: unknown) => err);
        await team.disconnect();
        for (const { engine } of [named, other]) expect(await engine.getConfig('example.direct')).toBeNull();
        expect(refusal).toMatchObject({ code: 'direct_database_mismatch', message: expect.stringContaining('could not be shown to reach the same database') });
      });
    } finally {
      for (const { engine } of [named, other]) {
        await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
        await engine.disconnect();
      }
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
    }
  }), 180_000);

  test('gbrain import and gbrain sync with --brain, a folder pin and GBRAIN_BRAIN_ID', async () => {
    const team = await open(teamUrl);
    try {
      for (const engine of [own, team]) await engine.executeRaw('DELETE FROM pages');
      await team.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
      mkdirSync(join(root, 'team-clone'));
      mkdirSync(join(root, 'pinned'));
      writeFileSync(join(root, 'pinned', '.gbrain-mount'), 'example-team\n');
      writeFileSync(join(root, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
        { id: 'example-team', path: join(root, 'team-clone'), engine: 'postgres', database_url: teamUrl, enabled: true },
      ] }), { mode: 0o600 });
      const gbrain = async (args: string[], cwd = root, brain?: string) => {
        const run = await runCli(args, { cwd, timeoutMs: 120_000, env: { HOME: root, GBRAIN_HOME: root, GBRAIN_BRAIN_ID: brain, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_DIRECT_DATABASE_URL: undefined, GBRAIN_MOUNTS_PATH: undefined } });
        expect(run.exitCode, run.stderr).toBe(0);
      };
      const named = notes(join(root, 'named'), 'a-named', 3);
      await gbrain(['--brain', 'example-team', 'import', join(root, 'named'), '--no-embed', '--workers', '2']);
      const pinned = notes(join(root, 'by-folder'), 'b-pinned', 3);
      await gbrain(['import', join(root, 'by-folder'), '--no-embed', '--workers', '2'], join(root, 'pinned'));
      const repo = join(root, 'repo');
      const synced = notes(repo, 'c-synced', 3);
      git(repo, 'init', '-q');
      commit(repo);
      await gbrain(['sync', '--repo', repo, '--no-pull', '--no-embed'], root, 'example-team');
      expect(await slugs(own)).toEqual([]);
      expect(await slugs(team)).toEqual([...named, ...pinned, ...synced]);
    } finally {
      await team.disconnect();
    }
  }, 300_000);
});
