/**
 * `getConfigValues(keys, { forShare: true })` is the locking keyed config read remember's publication re-check uses
 * (persistence/memory-prepare.ts). It replaced a raw `... FOR SHARE` statement, which the Rust engine cannot run.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: on PGLite and Postgres the locking read still sends `FOR SHARE` through the engine's own executeRaw,
 *    so inside `transaction()` it holds a row lock on the config rows until the transaction ends; a plain read sends
 *    the statement it always sent.
 * 2. Fails when: the option is dropped (no lock: a concurrent embedding-config change is no longer held off while a
 *    fact publishes), the statement text drifts, or the locking read leaves the transaction's connection (with or
 *    without a read deadline).
 * 3. Existing coverage: test/engine-parity/typed-config-reads.test.ts compares the rows on every arm but cannot see a
 *    lock; nothing pinned the locking statement.
 * 4. Seams: the Postgres pin runs on the recording fake (no database); the lock proof uses a real Postgres with
 *    DATABASE_URL, in a scratch database it drops.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';

const PLAIN = 'SELECT key, value FROM config WHERE key = ANY($1::text[]) ORDER BY key COLLATE "C"';
const LOCKING = `${PLAIN} FOR SHARE`;
const KEYS = ['embedding_dimensions', 'embedding_model'];

describe('the statement Postgres sends', () => {
  test('the plain statement, and FOR SHARE only when asked', async () => {
    const fake = makeFakeSql();
    const engine = new PostgresEngine();
    (engine as unknown as { _sql: unknown })._sql = fake.sql;
    await engine.getConfigValues(KEYS);
    await engine.getConfigValues(KEYS, { forShare: true });
    await engine.getConfigValues(KEYS, { forShare: false });
    expect(fake.statements().map(s => ({ text: s.text.replace(/\s+/g, ' ').trim(), params: s.params }))).toEqual([
      { text: PLAIN, params: [KEYS] },
      { text: LOCKING, params: [KEYS] },
      { text: PLAIN, params: [KEYS] },
    ]);
  });
});

describe('the statement PGLite sends', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('embedding_model', 'ollama:example');
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  test('sends FOR SHARE through the transaction engine\'s own executeRaw', async () => {
    const sent: string[] = [];
    const rows = await engine.transaction(async (tx: BrainEngine) => {
      const own = tx.executeRaw.bind(tx);
      (tx as { executeRaw: BrainEngine['executeRaw'] }).executeRaw = ((sql: string, params?: unknown[], opts?: unknown) => {
        sent.push(sql);
        return own(sql, params, opts as never);
      }) as BrainEngine['executeRaw'];
      return tx.getConfigValues(KEYS, { forShare: true });
    });
    expect(sent).toEqual([LOCKING]);
    expect(rows.filter(r => r.key === 'embedding_model')).toEqual([{ key: 'embedding_model', value: 'ollama:example' }]);
  });
});

describe.skipIf(!process.env.DATABASE_URL)('Postgres: the locking read holds the config rows until the transaction ends', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  let other: ReturnType<typeof postgres>;

  beforeAll(async () => {
    const fixture = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = fixture.engine;
    close = fixture.close;
    other = postgres(fixture.databaseUrl, { max: 1, prepare: false, connect_timeout: 10 });
    await engine.setConfig('embedding_model', 'ollama:example');
  }, 120_000);

  afterAll(async () => {
    await other?.end();
    await close?.();
  });

  /** A config change from another connection while `read` holds its transaction open: `blocked` or `committed`. */
  async function writeDuring(read: (tx: BrainEngine) => Promise<unknown>): Promise<'blocked' | 'committed'> {
    let outcome: 'blocked' | 'committed' | undefined;
    await engine.transaction(async tx => {
      await read(tx);
      outcome = await other.begin(async sql => {
        await sql.unsafe("SET LOCAL lock_timeout = '300ms'");
        await sql.unsafe("UPDATE config SET value = 'ollama:changed' WHERE key = 'embedding_model'");
        return 'committed' as const;
      }).catch((e: { code?: string }) => {
        if (e.code === '55P03') return 'blocked' as const;
        throw e;
      });
      // The change, if it committed, is undone so every case starts from the same value.
      if (outcome === 'committed') await other.unsafe("UPDATE config SET value = 'ollama:example' WHERE key = 'embedding_model'");
    });
    return outcome!;
  }

  test('forShare blocks a concurrent config write', async () => {
    expect(await writeDuring(tx => tx.getConfigValues(KEYS, { forShare: true }))).toBe('blocked');
  }, 60_000);

  test('forShare blocks it under a read deadline too, so the lock stays on the transaction', async () => {
    expect(await writeDuring(tx => withReadDeadline(Date.now() + 30_000, () => tx.getConfigValues(KEYS, { forShare: true })))).toBe('blocked');
  }, 60_000);

  test('a plain read does not', async () => {
    expect(await writeDuring(tx => tx.getConfigValues(KEYS))).toBe('committed');
  }, 60_000);

  test('the write goes through once the transaction ends', async () => {
    await engine.transaction(tx => tx.getConfigValues(KEYS, { forShare: true }));
    await other.unsafe("UPDATE config SET value = 'ollama:after' WHERE key = 'embedding_model'");
    expect(await engine.getConfigValues(['embedding_model'])).toEqual([{ key: 'embedding_model', value: 'ollama:after' }]);
  }, 60_000);
});
