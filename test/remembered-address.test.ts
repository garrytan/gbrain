import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { loadGbrainEnvFile } from '../src/core/gbrain-env-file.ts';
import { __forgetLateVariablesForTests, atKeptAddress, keepAddress } from '../src/core/pg-address.ts';
import { withPgTls } from '../src/core/pg-tls.ts';
import { assertSameAddress, rememberAddress, rememberedAddress } from '../src/core/postgres-engine/remembered-address.ts';
import { withEnv } from './helpers/with-env.ts';

const first = { PGHOST: 'first.example.com', PGPORT: '6001', PGDATABASE: 'first', PGUSER: 'first-user' };
const later = { PGHOST: 'later.example.com,other.example.com', PGPORT: '6002', PGDATABASE: 'later', PGUSER: 'later-user', PGUSERNAME: 'later-user' };

async function reconnected(url: string, before: Record<string, string> = first) {
  const config = await withEnv(before, async () => { keepAddress(url, postgres(url)); return rememberAddress({ database_url: url }, postgres(url)); });
  return withEnv(later, async () => {
    const [engine, beside] = [rememberedAddress(config), withPgTls(url, atKeptAddress(url, {}))].map(opts => {
      const { host, port, database, path, user } = postgres(url, opts as never).options as unknown as Record<string, unknown>;
      return { host, port, database, path, user };
    });
    expect(beside).toEqual(engine!);
    const anyone = () => withPgTls(url, {});
    const moved = (postgres(url).options as unknown as Record<string, unknown>);
    if (JSON.stringify([moved.host, moved.port, moved.database, moved.path, moved.user]) === JSON.stringify([engine!.host, engine!.port, engine!.database, engine!.path, engine!.user])) expect(anyone).not.toThrow();
    else expect(anyone).toThrow("the brain's address first connected to");
    return engine!;
  });
}

describe('rememberAddress', () => {
  test.each([
    ['postgresql:///', ['first.example.com'], [6001], 'first', 'first-user'],
    ['postgresql:///notes', ['first.example.com'], [6001], 'notes', 'first-user'],
    ['postgresql:/notes?application_name=https://example.com', ['first.example.com'], [6001], 'notes', 'first-user'],
    ['postgresql://db.example.com:6543/postgres', ['db.example.com'], [6543], 'postgres', 'first-user'],
    ['postgresql://example@db.example.com/', ['db.example.com'], [6001], 'first', 'example'],
    ['postgresql://example@db.example.com:5433/', ['db.example.com'], [5433], 'first', 'example'],
    ['postgresql://example@a.example.com,b.example.com:5433/notes', ['a.example.com', 'b.example.com'], [6001, 5433], 'notes', 'example'],
    ['postgresql://example@db.example.com:5433/notes', ['db.example.com'], [5433], 'notes', 'example'],
  ] as const)('%s keeps where it connected first', async (url, host, port, database, user) => {
    expect(await reconnected(url)).toEqual({ host: [...host], port: [...port], database, path: false, user });
  });

  test('a socket directory in PGHOST stays', async () => {
    expect((await reconnected('postgresql:///socket-notes', { ...first, PGHOST: '/run/example' })).path).toBe('/run/example/.s.PGSQL.6001');
  });

  test('refuses a shared pool that leads elsewhere, but no first connect', async () => {
    const url = 'postgresql:///?application_name=shared';
    const config = await withEnv(first, async () => rememberAddress({ database_url: url }, postgres(url)));
    expect(await withEnv(first, async () => assertSameAddress(config, postgres(url)))).toBeFunction();
    for (const [name, value] of Object.entries(later)) {
      await expect(withEnv({ ...first, [name]: value }, async () => assertSameAddress(config, postgres(url)))).rejects.toThrow('Database connection address mismatch');
    }
    expect(rememberedAddress({ database_url: url })).toEqual({});
  });

  test('refuses a shared pool for a first connect that would lead elsewhere now', async () => {
    const url = 'postgresql:///?application_name=unconnected';
    const shared = await withEnv(first, async () => postgres(url));
    expect(await withEnv(first, async () => assertSameAddress({ database_url: url }, shared))).toBe(shared);
    await expect(withEnv(later, async () => assertSameAddress({ database_url: url }, shared))).rejects.toThrow('Database connection address mismatch');
  });

  test('a database or user in the query counts', () => {
    const url = 'postgresql://example@db.example.com:5433/notes';
    const config = rememberAddress({ database_url: url }, postgres(url));
    for (const query of ['database=other', 'user=other', 'database=', 'user=']) {
      expect(() => assertSameAddress(config, postgres(`${url}?${query}`))).toThrow('Database connection address mismatch');
    }
    expect(rememberedAddress(rememberAddress({ database_url: `${url}?database=other` }, postgres(`${url}?database=other`)))).toMatchObject({ database: 'other', user: 'example' });
  });

  test('startup options that pick a server, a schema or a role count', () => {
    const url = 'postgresql://example@db.example.com:5433/notes';
    const config = rememberAddress({ database_url: url }, postgres(url));
    for (const query of ['options=endpoint%3Dother', 'search_path=other', 'SEARCH_PATH=other', 'role=other', 'Role=other']) {
      expect(() => assertSameAddress(config, postgres(`${url}?${query}`))).toThrow('Database connection address mismatch');
    }
    const other = postgres(`${url}?application_name=other`);
    expect(assertSameAddress(config, other)).toBe(other);
  });

  test('an engine that joined without an address is held to where it connected first', () => {
    const [first, second] = ['one', 'two'].map(name => postgres(`postgresql://example@db.example.com:5433/${name}`));
    const joined = rememberAddress({}, first!);
    expect(assertSameAddress(joined, first!)).toBe(first!);
    expect(() => assertSameAddress(joined, second!)).toThrow('Database connection address mismatch');
    expect(assertSameAddress({}, second!)).toBe(second!);
  });
});

describe('keepAddress', () => {
  test('an address that never connected keeps nothing', async () => {
    const url = 'postgresql:///?application_name=never-connected';
    await withEnv(first, async () => postgres(url, withPgTls(url, {}) as never));
    expect((await withEnv(later, async () => postgres(url, withPgTls(url, {}) as never))).options.database).toBe('later');
  });

  test('a new password belongs to the same address, and is the one used', async () => {
    const at = (password: string) => `postgresql://example:${password}@db.example.com/?application_name=password`;
    await withEnv(first, async () => keepAddress(at('old'), postgres(at('old'))));
    const { database, pass } = (await withEnv(later, async () => postgres(at('new'), withPgTls(at('new'), atKeptAddress(at('new'), {})) as never))).options as unknown as Record<string, unknown>;
    expect([database, pass]).toEqual(['first', 'new']);
    const bare = 'postgresql:///?application_name=password';
    await withEnv({ ...first, PGPASSWORD: 'old' }, async () => keepAddress(bare, postgres(bare)));
    const again = (await withEnv({ ...later, PGPASSWORD: 'new' }, async () => postgres(bare, withPgTls(bare, atKeptAddress(bare, {})) as never))).options as unknown as Record<string, unknown>;
    expect([again.database, again.user, again.pass]).toEqual(['first', 'first-user', 'new']);
  });

  test('an address without a host and one that names a host stay apart', async () => {
    const [bare, named] = ['postgres:/apart', 'postgresql://postgres:/apart'];
    await withEnv(first, async () => keepAddress(bare, postgres(bare)));
    const at = (url: string) => withEnv(later, async () => (postgres(url, withPgTls(url, atKeptAddress(url, {})) as never)).options.host);
    expect(await at(named)).toEqual(['postgres']);
    expect(await at(bare)).toEqual(['first.example.com']);
  });

  test('the TLS default follows the host that connected first', async () => {
    const url = 'postgresql:///?application_name=tls';
    await withEnv({ ...first, PGHOST: 'db.example.com' }, async () => keepAddress(url, postgres(url)));
    expect(await withEnv({ ...later, PGHOST: 'localhost' }, async () => (withPgTls(url, atKeptAddress(url, {})) as { ssl?: unknown }).ssl)).toBe('require');
  });

  test('an address that leads elsewhere after a program changed a variable is refused, and named without a password', async () => {
    const url = 'postgresql://example:secret@db.example.com/?application_name=changed';
    await withEnv({ ...first, PGPASSWORD: 'secret' }, async () => keepAddress(url, postgres(url)));
    const open = (env: Record<string, string | undefined>) => withEnv(env, async () => (postgres(url, withPgTls(url, {}) as never)).options.database);
    expect(await open({ ...first, PGUSER: 'later-user', PGHOST: 'later.example.com' })).toBe('first');
    for (const env of [{ ...first, PGDATABASE: 'later' }, { ...first, PGDATABASE: undefined }, { ...first, PGPORT: '6002' }]) {
      const error = await open(env).then(() => null, error => error as Error & { reason?: string });
      expect(error?.reason).toBe('database_url_mismatch');
      expect(error?.message).toContain('db.example.com:6001/first as example');
      expect(error?.message).not.toContain('secret');
    }
  });

  describe("gbrain's .env file", () => {
    const envFile = async (lines: string[], run: (load: () => void) => void) => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-env-file-'));
      writeFileSync(join(dir, '.env'), lines.join('\n'));
      __forgetLateVariablesForTests();
      try { await withEnv({ ...first, PGDATABASE: undefined, PGUSER: undefined }, async () => run(() => loadGbrainEnvFile(() => dir))); }
      finally { __forgetLateVariablesForTests(); rmSync(dir, { recursive: true, force: true }); }
    };
    const leadsTo = (url: string) => { const { database, user } = postgres(url, withPgTls(url, {}) as never).options; return [database, user]; };
    const refused = "the brain's address first connected to";

    test('sets the variables as before until a connection reads them', () => envFile(['PGDATABASE=from-file'], load => {
      load();
      expect(process.env.PGDATABASE).toBe('from-file');
    }));

    test('moves no open brain when it adds a variable later, and still counts for a new one', () => envFile(['PGDATABASE=from-file'], load => {
      const [url, other] = ['a', 'b'].map(name => `postgresql://example@db.example.com/?application_name=late-${name}`) as [string, string];
      expect(leadsTo(url)).toEqual(['example', 'example']);
      keepAddress(url, postgres(url));
      load();
      expect(process.env.PGDATABASE).toBeUndefined();
      expect(leadsTo(url)).toEqual(['example', 'example']);
      expect(leadsTo(other)).toEqual(['from-file', 'example']);
      keepAddress(other, postgres(other, withPgTls(other, {}) as never));
      expect(leadsTo(other)).toEqual(['from-file', 'example']);
      expect(process.env.PGDATABASE).toBeUndefined();
      process.env.PGDATABASE = 'later';
      for (const address of [url, other]) expect(() => leadsTo(address)).toThrow(refused);
    }));

    test('hides no program that picks the same database as the file', () => envFile(['PGDATABASE=from-file'], load => {
      const url = 'postgresql://example@db.example.com/?application_name=same-value';
      leadsTo(url);
      keepAddress(url, postgres(url));
      load();
      delete process.env.PGDATABASE;
      load();
      process.env.PGDATABASE = 'from-file';
      expect(() => leadsTo(url)).toThrow(refused);
    }));

    test("does not override the user a program picks under the variable's other name", async () => {
      for (const [late, own] of [['PGUSERNAME', 'PGUSER'], ['PGUSER', 'PGUSERNAME']] as const) await envFile([`${late}=file-user`], load => {
        const [url, other] = ['a', 'b'].map(name => `postgresql:///?application_name=alias-${late}-${name}`) as [string, string];
        leadsTo(`${url}-first`);
        load();
        expect(leadsTo(url)).toEqual(['file-user', 'file-user']);
        keepAddress(url, postgres(url, withPgTls(url, {}) as never));
        process.env[own] = 'own-user';
        expect(leadsTo(other)).toEqual(['own-user', 'own-user']);
        expect(() => leadsTo(url)).toThrow(refused);
        delete process.env[own];
      });
    });

    test('may name the user before the first connection and the database after it', () => {
      const url = 'postgresql:///?application_name=two-steps';
      return envFile(['PGUSER=file-user'], load => {
        load();
        leadsTo(url);
        keepAddress(url, postgres(url));
        const dir = mkdtempSync(join(tmpdir(), 'gbrain-env-file-'));
        writeFileSync(join(dir, '.env'), 'PGUSER=file-user\nPGDATABASE=from-file\n');
        try { loadGbrainEnvFile(() => dir); } finally { rmSync(dir, { recursive: true, force: true }); }
        expect(leadsTo(url)).toEqual(['file-user', 'file-user']);
      });
    });
  });

  test('refuses a second first connection that led elsewhere', async () => {
    const url = 'postgresql:///?application_name=race';
    const [one, two] = [await withEnv(first, async () => postgres(url)), await withEnv(later, async () => postgres(url))];
    keepAddress(url, one);
    expect(() => keepAddress(url, two)).toThrow('Database connection address mismatch');
    expect(() => keepAddress(url, one)).not.toThrow();
  });

  test('options that name a place themselves stay', async () => {
    const url = 'postgresql:///?application_name=named';
    await withEnv(first, async () => keepAddress(url, postgres(url)));
    const named = { host: 'settings.example.com', port: 5432, user: 'example', database: 'settings' };
    expect(atKeptAddress(url, named)).toBe(named);
  });
});
