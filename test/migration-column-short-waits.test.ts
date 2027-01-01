/**
 * v369 and v370 add columns to `mcp_request_log`, which every call writes to, and a backup (pg_dump) holds a read lock on
 * every table for as long as it runs. PostgreSQL lines up every later write behind an ALTER TABLE that waits.
 *
 * 1. Protects: an upgrade while a backup runs keeps no agent waiting, and adds the columns once the backup is done.
 * 2. Fails when: the migration waits for its lock in one long turn. Before this, each call waited as long as it did.
 */
import postgres from '#postgres';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const url = process.env.DATABASE_URL;
const COLUMNS = ['client_address', 'client_address_kind', 'client_app', 'token_id'];

describe.skipIf(!url)('new columns in the request log while a backup runs (PostgreSQL)', () => {
  let engine: PostgresEngine, close: () => Promise<void>, backup: postgres.Sql, agent: postgres.Sql;
  const columns = async () => (await agent.unsafe('SELECT attname FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = ANY($2::text[]) AND NOT attisdropped ORDER BY attnum', ['mcp_request_log', COLUMNS])).map(row => row.attname);
  const older = async () => {
    await agent.unsafe(`ALTER TABLE mcp_request_log ${COLUMNS.map(name => `DROP COLUMN IF EXISTS ${name}`).join(', ')}`);
    await engine.setConfig('version', '368');
  };
  /** Runs `during` while another session holds what pg_dump holds. */
  const whileBackedUp = async (during: () => Promise<void>) => {
    let end = () => {};
    const done = new Promise<void>(resolve => { end = resolve; });
    let begun = () => {};
    const began = new Promise<void>(resolve => { begun = resolve; });
    const dump = backup.begin(async tx => { await tx.unsafe('LOCK TABLE mcp_request_log IN ACCESS SHARE MODE'); begun(); await done; });
    await began;
    try { await during(); } finally { end(); await dump; }
  };

  beforeAll(async () => {
    const made = await isolatedPersistencePostgres(url!);
    ({ engine, close } = made);
    [backup, agent] = [postgres(made.databaseUrl, { max: 1 }), postgres(made.databaseUrl, { max: 1 })];
  }, 120_000);
  afterAll(async () => { await backup?.end(); await agent?.end(); await close?.(); });

  test('no call waits for the backup, and the columns come when it is done', async () => {
    await older();
    let upgraded = false, upgrade: Promise<unknown> = Promise.resolve();
    await whileBackedUp(async () => {
      upgrade = engine.initSchema().then(() => { upgraded = true; });
      let slowest = 0;
      for (const until = Date.now() + 8_000; Date.now() < until; await Bun.sleep(50)) {
        const began = Date.now();
        await agent.unsafe("INSERT INTO mcp_request_log (token_name, operation) VALUES ('alice-example', 'query')");
        slowest = Math.max(slowest, Date.now() - began);
      }
      expect(slowest).toBeLessThan(4_000);
      expect(upgraded).toBe(false);
    });
    await upgrade;
    expect(await columns()).toEqual(COLUMNS);
    expect(Number(await engine.getConfig('version'))).toBe(LATEST_VERSION);
  }, 120_000);

  test('a backup that takes longer than the lock timeout stops the upgrade with a reason, and the next one goes on', async () => {
    await older();
    await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '1' }, () => whileBackedUp(async () => {
      await expect(engine.initSchema()).rejects.toMatchObject({ code: 'schema_lock_blocked', message: expect.stringContaining('mcp_request_log') });
    }));
    expect(await columns()).toEqual([]);
    await engine.initSchema();
    expect(await columns()).toEqual(COLUMNS);
  }, 120_000);
});
