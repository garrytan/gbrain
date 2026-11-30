/**
 * Postgres repros for the copy-at-call class at the driver level (postgres.js typed values and buffers): a driver statement that shadow mode
 * holds behind a follow pre-read must save exactly what the same statement saves with shadow off. Each test runs one scenario with shadow off
 * and with shadow on and asserts the saved value is the same. No test reads a copy helper or its internals, so any copy design can run them.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "the saved value with sampling on equals sampling off" for held driver statements. (2) Fails
 * when a held statement saves a value the caller changed after the call (S4 sql.json/sql.array, fix-check #4 decorated buffer, #5 a frozen
 * parameter beside others), or when shadow mode's handling changes what the driver serializes (#2 a JSON value behind a proxy). (3) PGLite
 * cases live in test/shadow-copy-repros.test.ts. (4) Needs DATABASE_URL; skips without it. Each statement runs once before the measured runs,
 * so shadow off has its statement described and sends it at once (fix-check #8: a cold Describe could otherwise keep the caller's values).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const d = hasDatabase() ? describe : describe.skip;
const SLUG = 'people/copy-repro';
/** Long enough for shadow off to have sent the statement; shadow on still holds it behind the held pre-read. */
const SENT_MS = 50;

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let restore: Array<() => void> = [];

/** Holds every follow pre-read (shadow on only) until `release`; patches the primary itself, as test/helpers/follow-producer.ts does. */
function holdPreReads(primary: BrainEngine) {
  let release!: () => void; const go = new Promise<void>((r) => { release = r; });
  const real = primary.executeRaw;
  (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
    if (typeof sql === 'string' && sql.includes('shadow-follow pre-read')) await go;
    return (real as Function).call(this, sql, ...rest);
  };
  restore.push(() => { (primary as unknown as { executeRaw: unknown }).executeRaw = real; });
  return release;
}
const shadowOn = (primary: BrainEngine): BrainEngine => wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;

type Sql = any; // the transaction's postgres.js handle
/**
 * One driver statement, made by `make(sql)` with the caller's objects, inside a transaction right after a followed write (whose pre-read holds
 * it with shadow on); `after` changes the objects once shadow off has sent it. Returns the saved config value.
 */
function driverScenario<T>(key: string, make: (sql: Sql) => { query: { execute(): unknown }; given: T }, after: (given: T) => void = () => {}) {
  const run = async (e: BrainEngine, held: boolean) => {
    const release = held ? holdPreReads(engine) : () => {};
    try {
      await e.transaction(async (tx) => {
        const pruned = tx.pruneFrontmatterTags(SLUG, ['kept']);
        const { query, given } = make((tx as unknown as { sql: Sql }).sql);
        const sent = query.execute() as Promise<unknown>;
        await new Promise((r) => setTimeout(r, SENT_MS));
        after(given);
        release();
        await Promise.all([pruned, sent]);
      });
    } finally { release(); }
    const value = (await engine.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [key]))[0]?.value;
    await engine.executeRaw('DELETE FROM config WHERE key = $1', [key]);
    return value;
  };
  return async () => {
    await engine.putPage(SLUG, { type: 'person', title: 'Copy Repro', compiled_truth: 'Copy Repro body.', timeline: '' } as never);
    await run(engine, false); // warm: the statement is described before the measured runs
    const off = await run(engine, false);
    const on = await run(shadowOn(engine), true);
    return { off, on };
  };
}

d('copy-at-call on Postgres: a held driver statement saves what shadow off saves', () => {
  beforeAll(async () => { template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { for (const r of restore.splice(0).reverse()) r(); await close(); });

  test('S4: sql.json() and sql.array() values changed after the call are saved as they were at the call', async () => {
    const { off, on } = await driverScenario('cr.s4', (sql) => {
      const value = { v: 'json-original' }; const list = ['list-original'];
      return { given: { value, list }, query: sql`INSERT INTO config (key, value) VALUES ('cr.s4', ${sql.json(value)}::text || ${sql.array(list)}::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value` };
    }, ({ value, list }) => { value.v = 'json-mutated'; list[0] = 'list-mutated'; })();
    console.log(`S4 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toBe(off);
  }, 60_000);

  test('fix-check #2: a sql.json() value behind a proxy is saved as the driver serializes it (through its getters)', async () => {
    const { off, on } = await driverScenario('cr.f2', (sql) => {
      const value = new Proxy({ score: 1 }, { get: (t, k) => (k === 'score' ? 2 : (t as Record<PropertyKey, unknown>)[k]) });
      return { given: value, query: sql`INSERT INTO config (key, value) VALUES ('cr.f2', ${sql.json(value)}::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value` };
    })();
    console.log(`F2 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toBe(off);
  }, 60_000);

  test('fix-check #4: a Buffer with an own property, reused after the call, is saved with the bytes it had at the call', async () => {
    const { off, on } = await driverScenario('cr.f4', (sql) => {
      const bytes = Buffer.from('A') as Buffer & { batch?: string }; bytes.batch = 'meta'; // inert metadata the bytea serializer ignores
      return { given: bytes, query: sql`INSERT INTO config (key, value) VALUES ('cr.f4', encode(${bytes}::bytea, 'hex')) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value` };
    }, (bytes) => { bytes[0] = 0x42; })();
    console.log(`F4 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toBe(off);
  }, 60_000);

  test('fix-check #5: a frozen sql.json() parameter does not stop the values beside it being saved as they were at the call', async () => {
    const { off, on } = await driverScenario('cr.f5', (sql) => {
      const value = { v: 'frozen-original' }; const list = ['sibling-original'];
      return { given: { value, list }, query: sql`INSERT INTO config (key, value) VALUES ('cr.f5', ${Object.freeze(sql.json(value))}::text || ${sql.array(list)}::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value` };
    }, ({ value, list }) => { value.v = 'frozen-mutated'; list[0] = 'sibling-mutated'; })();
    console.log(`F5 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toBe(off);
  }, 60_000);
});
