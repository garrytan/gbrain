import { describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { rememberAddress, rememberedAddress } from '../src/core/postgres-engine/remembered-address.ts';
import { withEnv } from './helpers/with-env.ts';

const first = { PGHOST: 'first.example.com', PGPORT: '6001', PGDATABASE: 'first' };
const later = { PGHOST: 'later.example.com', PGPORT: '6002', PGDATABASE: 'later' };

async function reconnected(url: string, before: Record<string, string> = first) {
  const config = await withEnv({ PGUSER: 'example', ...before }, async () => rememberAddress({ database_url: url }, postgres(url)));
  return withEnv({ PGUSER: 'example', ...later }, async () => {
    const { host, port, database, path } = postgres(url, rememberedAddress(config) as never).options as unknown as Record<string, unknown>;
    return { host, port, database, path };
  });
}

describe('rememberAddress', () => {
  test.each([
    ['postgresql:///', ['first.example.com'], [6001], 'first'],
    ['postgresql:///notes', ['first.example.com'], [6001], 'notes'],
    ['postgresql://example@db.example.com/', ['db.example.com'], [6001], 'first'],
    ['postgresql://example@db.example.com:5433/', ['db.example.com'], [5433], 'first'],
    ['postgresql://example@a.example.com,b.example.com:5433/notes', ['a.example.com', 'b.example.com'], [6001, 5433], 'notes'],
  ] as const)('%s keeps what it leaves out', async (url, host, port, database) => {
    expect(await reconnected(url)).toEqual({ host: [...host], port: [...port], database, path: false });
  });

  test('a socket directory in PGHOST stays', async () => {
    expect((await reconnected('postgresql:///notes', { ...first, PGHOST: '/run/example' })).path).toBe('/run/example/.s.PGSQL.6001');
  });

  test('remembers nothing for a full address and nothing on a first connect', () => {
    const url = 'postgresql://example@db.example.com:5433/notes';
    expect(rememberedAddress(rememberAddress({ database_url: url }, postgres(url)))).toEqual({});
    expect(rememberedAddress({ database_url: url })).toEqual({});
  });
});
