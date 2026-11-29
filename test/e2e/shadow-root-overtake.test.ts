/**
 * Overtake opens the hold (ruling EMBER-lane12:0108-PST, fix-check p13 finding 5): a sampled write outside a transaction holds its own statements until its
 * preimage is read. On a one-connection pool, a statement another caller sends through the same engine while that hold is closed used to reach the
 * connection first, so the older value was saved. Now any other statement through the engine opens the hold at once: the held statements go first, in
 * order, and the sample is not compared (`hold_overtaken`).
 * 1. Protects: with sampling on, a sampled setPageEmbeddingSignature followed by an unawaited statement from another caller saves what sampling off saves,
 *    on every statement path of the engine: executeRaw, a tagged sql UPDATE, sql.unsafe, sql.begin, a reserved connection's executeRaw and a transaction.
 *    Two sampled root writes save in call order too: the second, called while the first one's hold is closed, is not held and overtakes that hold. A wrapped
 *    caller that is not sampled overtakes the hold as well, and so does a statement that reaches the same postgres.js pool past the wrapped engine (the pool
 *    gate, ruling EMBER-lane12:0511-PST): an engine the shadow does not wrap on the module pool, the connection manager's read() handle, a transaction or a
 *    reserved connection taken from it.
 * 2. Regression it catches: the root hold reordering a saved write behind a statement from another caller (red at c644fe07be for every path: the five
 *    one-connection paths saved 'one', the reserved path booked no hold_overtaken); and a second sampled write's own hold sending before the first one's opened
 *    (outside-voice p14 finding 2, red at 44d14d068a: sampling off saved 0.75, sampling on 0.25); a bare engine on the module pool saving before a sampled
 *    write called first (outside-voice p16 finding 1, red at 235ac42e35: 0.75 off, 0.25 on; at 55e559e08e the write is never held, booked shared_pool); a
 *    wrapped unsampled caller saving first (red on master fc6e317c7d); the connection manager's read() handle saving first (outside-voice p17 finding 1, red
 *    at 235ac42e35: 'two' off, 'one' on).
 * 3. Existing coverage: test/e2e/shadow-statement-hold.test.ts covers holds inside a transaction; none drives a root hold on a one-connection pool.
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler at rate 1 on a real Postgres clone whose pool has one connection (three for the
 *    reserved-connection path: a reserved connection needs two ordinary ones, so a one-connection pool refuses it with sampling off too; on two connections
 *    the order of the two UPDATEs is a race with sampling off, so that path asserts the hold_overtaken booking only).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { writeGeneration } from '../../src/shadow/attach.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import type { WriteEvent } from '../../src/shadow/write-compare.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { until } from '../helpers/shadow-write-compare-scenarios.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const ACME = 'companies/acme-example';
type Sql = ((strings: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>) & {
  unsafe: (t: string, p?: unknown[]) => Promise<unknown>;
  begin: (fn: (tx: Sql) => Promise<unknown>) => Promise<unknown>;
};
const sqlOf = (e: BrainEngine): Sql => (e as unknown as { sql: Sql }).sql;
const SET_TWO = `UPDATE pages SET embedding_signature = 'two' WHERE slug = '${ACME}' AND source_id = 'default'`;

/**
 * The statement another caller sends right after the sampled write, unawaited: each statement path of the engine. A path that opens a transaction or reserves
 * a connection asks for the connection at its call, before the sampled write's statement (a few microtasks from sent) reaches the driver, so with sampling off
 * it saves 'one'; those paths start a few event-loop turns later (OPENS_CONNECTION), when sampling off has sent the write and a closed hold is still reading
 * its preimage over the network.
 */
/** Paths that run on a three-connection pool (a reserved connection is refused on a one-connection pool with sampling off too). */
const MULTI_CONNECTION: ReadonlySet<string> = new Set(['reserved executeRaw', 'connection manager read().reserve']);
const OPENS_CONNECTION: ReadonlySet<string> = new Set(['sql.begin', 'reserved executeRaw', 'transaction', 'connection manager read().begin', 'connection manager read().reserve']);
const turns = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const paths: Record<string, (e: BrainEngine) => Promise<unknown>> = {
  executeRaw: (e) => e.executeRaw(SET_TWO),
  'tagged sql': (e) => sqlOf(e)`UPDATE pages SET embedding_signature = ${'two'} WHERE slug = ${ACME} AND source_id = 'default'`,
  'sql.unsafe': (e) => sqlOf(e).unsafe(SET_TWO),
  'sql.begin': (e) => sqlOf(e).begin((tx) => tx.unsafe(SET_TWO)),
  'reserved executeRaw': (e) => e.withReservedConnection((conn) => conn.executeRaw(SET_TWO)),
  transaction: (e) => e.transaction((tx) => tx.executeRaw(SET_TWO)),
  // Past the wrapped engine, to the same pool (outside-voice p17 finding 1): the connection manager's handle is the engine's own pool, never wrapped.
  'connection manager read()': (e) => managerPool(e).unsafe(SET_TWO),
  'connection manager read().begin': (e) => managerPool(e).begin((tx) => tx.unsafe(SET_TWO)),
  'connection manager read().reserve': async (e) => { const r = await (managerPool(e) as unknown as { reserve: () => Promise<Sql & { release: () => void }> }).reserve(); try { return await r.unsafe(SET_TWO); } finally { r.release(); } },
};
const managerPool = (e: BrainEngine): Sql => (e as unknown as { connectionManager: { read: () => Sql } }).connectionManager.read();

(hasDatabase() ? describe : describe.skip)('overtake opens the root hold (one-connection pool)', () => {
  let tpl: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  let tpl3: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  beforeAll(async () => { tpl = await persistencePostgresTemplate(process.env.DATABASE_URL!, 1); tpl3 = await persistencePostgresTemplate(process.env.DATABASE_URL!, 3); }, 120_000);
  afterAll(async () => { await tpl.dispose(); await tpl3.dispose(); });

  /** The production wiring on `target` at `rate` (rate 0 keeps the follower and the wrapper, and samples nothing). */
  function prod(target: BrainEngine, rate: 0 | 1, random?: () => number) {
    const follower = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate, random, generation: writeGeneration(follower), send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    return { inbox, wrapped: wrapShadowEngine(target, sink, { sampleRate: 0, follow: { sink: follower }, writes: sampler }) as BrainEngine };
  }

  /** A sampled setPageEmbeddingSignature to 'one', then at once, unawaited, the other caller's statement to 'two'; returns the saved signature. */
  async function run(path: string, rate: 0 | 1): Promise<{ saved: string | null; events: WriteEvent[] }> {
    const c = await (MULTI_CONNECTION.has(path) ? tpl3 : tpl).clone();
    const e = c.engine as unknown as BrainEngine;
    try {
      await fillSeedFixture(e, 'member_of');
      const { wrapped, inbox } = prod(e, rate);
      const first = wrapped.setPageEmbeddingSignature(ACME, { sourceId: 'default', signature: 'one' } as never);
      const second = (async () => { if (OPENS_CONNECTION.has(path)) await turns(3); return paths[path]!(wrapped); })();
      await Promise.all([first, second]);
      if (rate) await until(() => inbox.some((x) => x.op === 'setPageEmbeddingSignature'));
      const rows = await e.executeRaw<{ s: string | null }>('SELECT embedding_signature AS s FROM pages WHERE slug = $1 AND source_id = $2', [ACME, 'default']);
      return { saved: rows[0]!.s, events: inbox.filter((x) => x.op === 'setPageEmbeddingSignature') };
    } finally { await c.close(); }
  }

  test('two sampled root writes save in call order, as with sampling off, and neither sample is compared', async () => {
    async function twoWrites(rate: 0 | 1): Promise<{ saved: number; events: string[] }> {
      const c = await tpl.clone();
      const e = c.engine as unknown as BrainEngine;
      try {
        await fillSeedFixture(e, 'member_of');
        const { wrapped, inbox } = prod(e, rate);
        // The second write names 40 more (missing) pages, so its preimage read can end before the first one's.
        const extra = Array.from({ length: 40 }, (_, i) => ({ slug: `missing/p${i}`, source_id: 'default', weight: 0.5 }));
        const first = wrapped.setEmotionalWeightBatch([{ slug: ACME, source_id: 'default', weight: 0.25 }]);
        const second = wrapped.setEmotionalWeightBatch([{ slug: ACME, source_id: 'default', weight: 0.75 }, ...extra]);
        await Promise.all([first, second]);
        if (rate) await until(() => inbox.filter((x) => x.op === 'setEmotionalWeightBatch').length >= 2);
        const rows = await e.executeRaw<{ w: number }>('SELECT emotional_weight AS w FROM pages WHERE slug = $1 AND source_id = $2', [ACME, 'default']);
        return { saved: Number(rows[0]!.w), events: inbox.filter((x) => x.op === 'setEmotionalWeightBatch').map((x) => `${x.outcome}:${(x as { reason?: string }).reason ?? ''}`) };
      } finally { await c.close(); }
    }
    const off = await twoWrites(0);
    const on = await twoWrites(1);
    expect(off.saved).toBe(0.75);
    expect(on.saved).toBe(off.saved);
    expect(on.events).toEqual(['uncomparable:hold_overtaken', 'uncomparable:hold_overtaken']);
  }, 60_000);

  /**
   * Two engines on the module pool (db.ts, one connection): `first` wrapped as the primary, `second` wrapped too (`wrapB`) or a bare borrower of the pool. A
   * sampled write of 0.25 through `first`, then at once 0.75 through `second`, which names 40 more (missing) pages. Both writers are checked to be on the
   * clone before either write (outside-voice p16 finding 4: a module pool made earlier keeps its own database).
   */
  async function twoEngines(rate: 0 | 1, wrapB: boolean): Promise<{ saved: number; events: string[] }> {
    const c = await tpl.clone();
    const e = c.engine as unknown as BrainEngine;
    const was = process.env.GBRAIN_POOL_SIZE;
    const first = new PostgresEngine(); const second = new PostgresEngine();
    try {
      await fillSeedFixture(e, 'member_of');
      const [{ d }] = await e.executeRaw<{ d: string }>('SELECT current_database() AS d');
      if (!d.startsWith('gbrain_test_')) throw new Error('refusing to touch a database that is not a test clone');
      const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${d}`;
      // Both engines use the module pool (one connection): the second one borrows the pool the first one made.
      process.env.GBRAIN_POOL_SIZE = '1';
      await first.connect({ database_url: url.toString() });
      await second.connect({ database_url: url.toString() });
      for (const w of [first, second]) expect((await (w as unknown as BrainEngine).executeRaw<{ d: string }>('SELECT current_database() AS d'))[0]!.d).toBe(d);
      const a = prod(first as unknown as BrainEngine, rate);
      const b = wrapB ? prod(second as unknown as BrainEngine, rate) : { wrapped: second as unknown as BrainEngine, inbox: [] as WriteEvent[] };
      const extra = Array.from({ length: 40 }, (_, i) => ({ slug: `missing/p${i}`, source_id: 'default', weight: 0.5 }));
      const one = a.wrapped.setEmotionalWeightBatch([{ slug: ACME, source_id: 'default', weight: 0.25 }]);
      const two = b.wrapped.setEmotionalWeightBatch([{ slug: ACME, source_id: 'default', weight: 0.75 }, ...extra]);
      await Promise.all([one, two]);
      const sampled = () => [...a.inbox, ...b.inbox].filter((x) => x.op === 'setEmotionalWeightBatch');
      if (rate) await until(() => sampled().length >= (wrapB ? 2 : 1));
      const rows = await e.executeRaw<{ w: number }>('SELECT emotional_weight AS w FROM pages WHERE slug = $1 AND source_id = $2', [ACME, 'default']);
      const events = sampled().map((x) => `${x.outcome}:${(x as { reason?: string }).reason ?? ''}`).sort();
      return { saved: Number(rows[0]!.w), events };
    } finally {
      if (was === undefined) delete process.env.GBRAIN_POOL_SIZE; else process.env.GBRAIN_POOL_SIZE = was;
      await second.disconnect().catch(() => undefined); await first.disconnect().catch(() => undefined); await c.close();
    }
  }

  test('two wrapped engines on the module pool save in call order, as with sampling off, and neither sample is compared (outside-voice p15 finding 2)', async () => {
    // Red at 530a99bcb8 (root holds keyed by the engine object): sampling off saved 0.75, sampling on 0.25. At 55e559e08e neither write is held (shared_pool).
    const off = await twoEngines(0, true);
    const on = await twoEngines(1, true);
    expect(off.saved).toBe(0.75);
    expect(on.saved).toBe(off.saved);
    expect(on.events).toEqual(['uncomparable:hold_overtaken', 'uncomparable:hold_overtaken']);
  }, 60_000);

  test('a bare engine on the module pool saves after a sampled write called before it, as with sampling off (outside-voice p16 finding 1)', async () => {
    // Red at 235ac42e35 (a root hold on the module pool, overtaken only through a wrapped engine): sampling off saved 0.75, sampling on 0.25. At 55e559e08e
    // the write is not held at all (shared_pool). The pool gate holds it and the bare engine's statement overtakes the hold.
    const off = await twoEngines(0, false);
    const on = await twoEngines(1, false);
    expect(off.saved).toBe(0.75);
    expect(on.saved).toBe(off.saved);
    expect(on.events).toEqual(['uncomparable:hold_overtaken']);
  }, 60_000);

  test('a wrapped caller that is not sampled saves after a sampled putPage called before it, as with sampling off (ruling EMBER-lane12:0438-PST)', async () => {
    // Red on master fc6e317c7d (a sampled write outside a transaction awaits its preimage read before its own primary call): sampling off saved 'two',
    // sampling on 'one'.
    async function once(rate: 0 | 1): Promise<{ saved: string; events: string[] }> {
      const c = await tpl.clone();
      const e = c.engine as unknown as BrainEngine;
      try {
        await fillSeedFixture(e, 'member_of');
        const draws = [0, 1]; // the first call is sampled, the second is not (rate 1: sampled when the draw is below 1)
        const { wrapped, inbox } = prod(e, rate, () => draws.shift() ?? 1);
        const page = (text: string) => ({ type: 'company', title: 'Acme Example', compiled_truth: text, timeline: '' }) as never;
        const one = wrapped.putPage(ACME, page('one'));
        const two = wrapped.putPage(ACME, page('two'));
        await Promise.all([one, two]);
        if (rate) await until(() => inbox.some((x) => x.op === 'putPage'));
        const rows = await e.executeRaw<{ t: string }>('SELECT compiled_truth AS t FROM pages WHERE slug = $1 AND source_id = $2', [ACME, 'default']);
        return { saved: rows[0]!.t, events: inbox.filter((x) => x.op === 'putPage').map((x) => `${x.outcome}:${(x as { reason?: string }).reason ?? ''}`) };
      } finally { await c.close(); }
    }
    const off = await once(0);
    const on = await once(1);
    expect(off.saved).toBe('two');
    expect(on.saved).toBe(off.saved);
    expect(on.events).toEqual(['uncomparable:hold_overtaken']);
  }, 60_000);

  test('a transaction and a reserved connection of a pool carry the pool\'s canceller, which the pool gate keys on', async () => {
    const c = await tpl3.clone();
    try {
      const sql = sqlOf(c.engine as unknown as BrainEngine) as unknown as Sql & { reserve: () => Promise<Sql & { release: () => void }> };
      const PROBE = Object.assign(['select 1'], { raw: ['select 1'] }) as unknown as TemplateStringsArray;
      const pool = (sql as unknown as (s: TemplateStringsArray) => { canceller: unknown })(PROBE);
      let inTx: unknown;
      await sql.begin(async (tx) => { const q = (tx as unknown as (s: TemplateStringsArray) => Promise<unknown> & { canceller: unknown })(PROBE); inTx = q.canceller; await q; });
      const r = await sql.reserve();
      let reserved: unknown;
      try { const q = (r as unknown as (s: TemplateStringsArray) => Promise<unknown> & { canceller: unknown })(PROBE); reserved = q.canceller; await q; } finally { r.release(); }
      expect(typeof pool.canceller).toBe('function');
      expect(inTx).toBe(pool.canceller);
      expect(reserved).toBe(pool.canceller);
    } finally { await c.close(); }
  }, 60_000);

  for (const path of Object.keys(paths)) test(`a sampled root write followed by another caller's ${path} saves what sampling off saves, and the sample is hold_overtaken`, async () => {
    const off = await run(path, 0);
    const on = await run(path, 1);
    // A reserved connection is a second connection: with sampling off, which of the two UPDATEs the server runs last is a race, so only the booking is asserted there.
    if (!MULTI_CONNECTION.has(path)) {
      expect(off.saved).toBe('two');
      expect(on.saved).toBe(off.saved);
    }
    expect(on.events.map((x) => `${x.outcome}:${(x as { reason?: string }).reason ?? ''}`)).toEqual(['uncomparable:hold_overtaken']);
  }, 60_000);
});
