import { describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { assertSameAddress, rememberAddress, rememberedAddress } from '../src/core/postgres-engine/remembered-address.ts';
import { withEnv } from './helpers/with-env.ts';

const first = { PGHOST: 'first.example.com', PGPORT: '6001', PGDATABASE: 'first', PGUSER: 'first-user' };
const later = { PGHOST: 'later.example.com,other.example.com', PGPORT: '6002', PGDATABASE: 'later', PGUSER: 'later-user', PGUSERNAME: 'later-user' };

async function reconnected(url: string, before: Record<string, string> = first) {
  const config = await withEnv(before, async () => rememberAddress({ database_url: url }, postgres(url)));
  return withEnv(later, async () => {
    const { host, port, database, path, user } = postgres(url, rememberedAddress(config) as never).options as unknown as Record<string, unknown>;
    return { host, port, database, path, user };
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
    expect((await reconnected('postgresql:///notes', { ...first, PGHOST: '/run/example' })).path).toBe('/run/example/.s.PGSQL.6001');
  });

  test('refuses a shared pool that leads elsewhere, but no first connect', async () => {
    const url = 'postgresql:///';
    const config = await withEnv(first, async () => rememberAddress({ database_url: url }, postgres(url)));
    expect(await withEnv(first, async () => assertSameAddress(config, postgres(url)))).toBeFunction();
    for (const [name, value] of Object.entries(later)) {
      await expect(withEnv({ ...first, [name]: value }, async () => assertSameAddress(config, postgres(url)))).rejects.toThrow('Database connection address mismatch');
    }
    expect(rememberedAddress({ database_url: url })).toEqual({});
  });

  test('refuses a shared pool for a first connect that would lead elsewhere now', async () => {
    const url = 'postgresql:///';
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
