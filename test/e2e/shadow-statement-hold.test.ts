/**
 * The statement hold of write comparisons (src/shadow/statement-hold.ts, ruling EMBER-lane12:1850-PST A) on a real Postgres primary: a sampled write runs at
 * its call and reads its arguments then, as with sampling off; only the driver statements wait, in call order, until the preimage read ends or its limit passes.
 * 1. Protects: with sampling on, a saved write equals what sampling off saves, with no caller action: the arguments a write reads late (sourceId, inline) are the
 *    caller's own, a getter, Proxy, column builder, callable or typed-array view is never read or copied by the shadow, statements keep their order, a held
 *    statement's error keeps the caller's savepoint and rollback, a hold opens at the preimage limit, and sampling off (rate 0) saves byte-identical rows.
 * 2. Regression it catches: the 13 findings of fix-check p12 on the copy-at-the-hold-point design (each fails at abb625fd70d6 except the two named-residual
 *    pins, which hold there too), and a hold that waits past its preimage limit.
 * 3. Existing coverage: test/e2e/shadow-write-compare.test.ts pins p11-1/3/4/5 and the r3/r4 residual; none drives a late-read option, a column builder, a
 *    Proxy, a subarray, a detached view, a callable options object, statement order across a hold or a held statement's error.
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler at rate 1 on a real Postgres clone; a second session's table lock blocks the preimage read.
 * Under ruling EMBER-lane12:0055-PST C, write sampling is off inside transactions: a write there is booked in_transaction at its call, with no preimage read,
 * so nothing in a transaction is held. The in-transaction tests below now pin that (a statement behind a sampled write is never held, and sampling on saves
 * what sampling off saves); the hold itself remains only at the root (p12-4 here, test/e2e/shadow-root-overtake.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writeGeneration } from '../../src/shadow/attach.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { samplePostgresWritesForTests, createWriteSampler } from '../../src/shadow/write-capture.ts';
import type { WriteEvent } from '../../src/shadow/write-compare.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { page, until } from '../helpers/shadow-write-compare-scenarios.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';
// These cases test the Postgres write comparison itself, which ships off (POSTGRES_SAMPLING_OFF); the switch is put back after this file.
beforeAll(() => samplePostgresWritesForTests(true));
afterAll(() => samplePostgresWritesForTests(false));

const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
type Sql = ((strings: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>) & { unsafe: (t: string, p?: unknown[]) => Promise<unknown> } & ((...a: unknown[]) => unknown);
const sqlOf = (tx: BrainEngine): Sql => (tx as unknown as { sql: Sql }).sql;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function untilAsync(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('timed out waiting'); await tick(25); }
}

(hasDatabase() ? describe : describe.skip)('the statement hold on Postgres', () => {
  let tpl: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  beforeAll(async () => { tpl = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await tpl.dispose(); });

  /** The production wiring on `target`: the follower's write counter as `generation`; the sampler at `rate` (rate 0 keeps the follower and the wrapper). */
  function prod(target: BrainEngine, rate: 0 | 1 = 1, preimageTimeoutMs?: number) {
    const follower = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate, generation: writeGeneration(follower), send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, ...(preimageTimeoutMs ? { preimageTimeoutMs } : {}) });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    return { inbox, wrapped: wrapShadowEngine(target, sink, { sampleRate: 0, follow: { sink: follower }, writes: sampler }) as BrainEngine };
  }
  const ofOp = (inbox: WriteEvent[], op: string) => inbox.filter((e) => e.op === op);
  /** A fresh clone holding the seed fixture and a second registered source: each run of a sampling-on/off pair starts from the same rows. */
  const fresh = async () => {
    const c = await tpl.clone();
    const e = c.engine as unknown as BrainEngine;
    await fillSeedFixture(e, 'member_of');
    await e.setConfig('search.contextual_retrieval', 'none');
    await e.executeRaw("INSERT INTO sources(id, name) VALUES ('src-b', 'src-b') ON CONFLICT DO NOTHING");
    return { e, close: c.close as () => Promise<void> };
  };
  const weightsOf = async (e: BrainEngine) => Object.fromEntries((await e.executeRaw<{ slug: string; w: string | null }>(
    'SELECT slug, emotional_weight::text AS w FROM pages WHERE slug = ANY($1::text[]) ORDER BY slug', [[ALICE, ACME]])).map((r) => [r.slug, r.w]));
  const fmOf = async (e: BrainEngine, slug = ALICE) => {
    const fm = (await e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1 AND source_id = $2', [slug, 'default']))[0]!.fm;
    return (typeof fm === 'string' ? JSON.parse(fm) : fm) as Record<string, unknown>;
  };
  /** Every page and link row as data (no ids, no times): what sampling must never change. */
  const stateOf = async (e: BrainEngine) => {
    const pages = await e.executeRaw<{ r: unknown }>(`SELECT to_jsonb(p) - 'id' - 'search_vector' - 'created_at' - 'updated_at' AS r FROM pages p ORDER BY source_id, slug`);
    const links = await e.executeRaw<{ r: unknown }>(`SELECT to_jsonb(l) - 'id' - 'from_page_id' - 'to_page_id' - 'origin_page_id' - 'created_at' || jsonb_build_object('f', f.slug, 't', t.slug) AS r
      FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id ORDER BY f.slug, t.slug, l.link_type, l.context`);
    const strip = (r: unknown) => { const o = (typeof r === 'string' ? JSON.parse(r) : r) as Record<string, unknown>; for (const k of Object.keys(o)) if (/_at$|uuid|revision/.test(k)) delete o[k]; return o; };
    return { pages: pages.map((x) => strip(x.r)), links: links.map((x) => strip(x.r)) };
  };
  /** A sampled write in the transaction: on master it closed the transaction's hold; now it is booked in_transaction at its call and holds nothing. */
  const closeGate = (tx: BrainEngine) => tx.setPageEmbeddingSignature(ACME, { sourceId: 'default', signature: 'gate:1' } as never);
  /** Another session's ACCESS EXCLUSIVE lock on links (sampling on only): the preimage read waits on it until `release`. */
  const lockLinks = async (e: BrainEngine, on: boolean) => {
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let locked!: () => void; const isLocked = new Promise<void>((r) => { locked = r; });
    const locker = on ? e.transaction(async (lk: BrainEngine) => { await lk.executeRaw('LOCK TABLE links IN ACCESS EXCLUSIVE MODE'); locked(); await released; }) : (locked(), Promise.resolve());
    await isLocked;
    const reading = async () => !on || Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE NOT l.granted AND c.relname = 'links' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`))[0]!.n) >= 1;
    return { locker, release, reading };
  };
  /**
   * Runs `body` in a transaction behind a sampled write while another session locks links (sampling on). On master the write's preimage read waited on the
   * lock and held `body`'s statements; now no read is sent (none waits on the lock) and `body` runs at once. The lock is released after `body`'s sync part plus a turn.
   */
  const held = async (e: BrainEngine, wrapped: BrainEngine, on: boolean, body: (tx: BrainEngine) => Promise<unknown> | unknown) => {
    const lock = await lockLinks(e, on);
    try {
      await wrapped.transaction(async (tx: BrainEngine) => {
        const gate = closeGate(tx);
        await tick(50);
        if (on) expect(await lock.reading()).toBe(false); // no sampler read waits on the lock (master: the preimage read did)
        const call = Promise.resolve().then(() => body(tx));
        call.catch(() => undefined); // its caller sees the outcome in Promise.all below
        await tick(20);
        lock.release();
        await Promise.all([gate, call]);
      });
    } finally { lock.release(); await lock.locker; }
  };
  const refuse = (e: BrainEngine) => e.executeRaw(`ALTER TABLE pages ADD CONSTRAINT hold_refused_title CHECK (title <> 'refused title')`);
  /** A putPage the CHECK constraint refuses, caught by its caller, then an update: it survives only if the putPage ran in its own savepoint. */
  const refusedThenUpdate = async (tx: BrainEngine, opts: unknown, after?: () => void) => {
    let caught = '';
    const call = tx.putPage(ALICE, { type: 'person', title: 'refused title', compiled_truth: 'body', timeline: '' } as never, opts as never);
    after?.();
    try { await call; } catch (error) { caught = String((error as Error)?.message).slice(0, 40); }
    await tx.executeRaw('UPDATE pages SET emotional_weight = 0.5 WHERE slug = $1', [ACME]);
    return caught;
  };

  // p12-1: putPage reads opts.sourceId again after its awaits (engine-sql/pages.ts), so a change made after the call reaches the upsert with sampling off.
  test('(p12-1) an inline tx.putPage whose sourceId its caller changes after the call writes the page where sampling off writes it, and is booked in_transaction (master: args_changed)', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        await wrapped.transaction(async (tx: BrainEngine) => {
          const opts = { sourceId: 'default', inline: true };
          const call = tx.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'moved body', timeline: '' } as never, opts as never);
          opts.sourceId = 'src-b';
          await call;
        });
        if (rate) await until(() => ofOp(inbox, 'putPage').length >= 1);
        const rows = await f.e.executeRaw<{ s: string; b: string }>('SELECT source_id AS s, compiled_truth AS b FROM pages WHERE slug = $1 ORDER BY 1', [ALICE]);
        return { rows: rows.map((r) => [r.s, r.b === 'moved body']), samples: ofOp(inbox, 'putPage').map((e) => [e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.rows).toEqual([['default', false], ['src-b', true]]);
    expect(on.rows).toEqual(off.rows);
    expect(on.samples).toEqual([['uncomparable', 'in_transaction']]);
  }, 120_000);

  const inlineVariants: Record<string, () => { opts: unknown; after?: () => void }> = {
    'false then true (p12-2)': () => { const opts = { inline: false }; return { opts, after: () => { opts.inline = true; } }; },
    'false then true then frozen (p12-3)': () => { const opts = { inline: false }; return { opts, after: () => { opts.inline = true; Object.freeze(opts); } }; },
    'a getter false then true (p12-7)': () => { let n = 0; return { opts: { get inline() { n += 1; return n > 1; } } }; },
    'a callable options object (p12-13)': () => { const opts = Object.assign(() => {}, { inline: false }); return { opts, after: () => { opts.inline = true; } }; },
  };
  for (const variant of Object.keys(inlineVariants)) test(`a tx.putPage whose opts.inline is ${variant} keeps the savepoint sampling off opens: a caught failure leaves the transaction usable, called first or behind a sampled write`, async () => {
    const run = async (rate: 0 | 1, behind: boolean) => {
      const f = await fresh();
      try {
        await refuse(f.e);
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        let caught = ''; let failed = '';
        try {
          await wrapped.transaction(async (tx: BrainEngine) => {
            const gate = behind ? closeGate(tx) : undefined;
            const v = inlineVariants[variant]!();
            caught = await refusedThenUpdate(tx, v.opts, v.after);
            await gate;
          });
        } catch (error) { failed = String((error as Error)?.message).slice(0, 60); }
        return { caught: caught !== '', failed, weights: await weightsOf(f.e) };
      } finally { await f.close(); }
    };
    for (const behind of [false, true]) {
      const off = await run(0, behind); const on = await run(1, behind);
      expect({ behind, off: [off.caught, off.failed, off.weights[ACME]] }).toEqual({ behind, off: [true, '', '0.5'] });
      expect({ behind, on }).toEqual({ behind, on: off });
    }
  }, 120_000);

  // p12-4 is the named residual of ruling 1850: a held statement's parameter values are serialized when it is sent.
  test('(p12-4) named residual: a sampled removal whose page list its caller changes while the preimage read waits removes the changed list (the statement is serialized when sent)', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        await f.e.addLink(ALICE, ACME, 'alice to acme', 'knows', 'manual');
        await f.e.addLink(ACME, ALICE, 'acme to alice', 'knows', 'manual');
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        const pages = [{ slug: ALICE, source_id: 'default' }];
        const call = wrapped.removeLinksByPagesAndSource(pages, { linkSource: 'manual' });
        if (rate) await untilAsync(lock.reading); else await call;
        pages[0]!.slug = ACME;
        lock.release();
        await call; await lock.locker;
        const left = await f.e.executeRaw<{ f: string }>(`SELECT f.slug AS f FROM links l JOIN pages f ON f.id = l.from_page_id WHERE l.link_source = 'manual' ORDER BY 1`);
        return left.map((r) => r.f);
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual([ACME]);
    expect(on).toEqual([ALICE]); // the residual: the list as it is when the held statement is sent
  }, 120_000);

  test('(p12-5) with the follower on in both runs, a removeLinksByPagesAndSource whose linkSource its caller changes right after the call removes the links sampling off removes', async () => {
    const run = async (rate: 0 | 1, inTx: boolean) => {
      const f = await fresh();
      try {
        await f.e.addLink(ALICE, ACME, 'from a', 'knows', 'src-a');
        await f.e.addLink(ALICE, ACME, 'from b', 'knows', 'src-b');
        const { wrapped } = prod(f.e, rate);
        const write = async (e: BrainEngine) => { const opts = { linkSource: 'src-a' }; const call = e.removeLinksByPagesAndSource([{ slug: ALICE, source_id: 'default' }], opts); opts.linkSource = 'src-b'; return call; };
        const removed = inTx ? await wrapped.transaction(write) : await write(wrapped);
        const left = await f.e.executeRaw<{ s: string }>(`SELECT link_source AS s FROM links WHERE link_source LIKE 'src-%' ORDER BY 1`);
        return { removed, left: left.map((r) => r.s) };
      } finally { await f.close(); }
    };
    for (const inTx of [false, true]) {
      const off = await run(0, inTx); const on = await run(1, inTx);
      expect({ inTx, on }).toEqual({ inTx, on: off });
    }
  }, 120_000);

  test('(p12-6) a tx.sql.unsafe behind a sampled write in a transaction (master: held) whose parameter array has a getter at index 0 reads it as often as sampling off and saves the same value', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        let reads = 0;
        await held(f.e, wrapped, rate === 1, (tx) => {
          const params: unknown[] = [undefined, ALICE];
          Object.defineProperty(params, 0, { enumerable: true, configurable: true, get: () => { reads += 1; return `title ${reads}`; } });
          return sqlOf(tx).unsafe('UPDATE pages SET title = $1::text WHERE slug = $2', params);
        });
        const title = (await f.e.executeRaw<{ t: string }>('SELECT title AS t FROM pages WHERE slug = $1', [ALICE]))[0]!.t;
        return { title, reads };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(on).toEqual(off);
  }, 120_000);

  test('(p12-8) a tagged UPDATE behind a sampled write in a transaction (master: held) with a column builder builds it as often as sampling off and saves the same title, the follower on', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = prod(f.e, rate);
        let reads = 0;
        await held(f.e, wrapped, rate === 1, (tx) => {
          const row = { get title() { reads += 1; return `built ${reads}`; } };
          const sql = sqlOf(tx);
          return sql`UPDATE pages SET ${sql(row as never, 'title')} WHERE slug = ${ALICE}`;
        });
        const title = (await f.e.executeRaw<{ t: string }>('SELECT title AS t FROM pages WHERE slug = $1', [ALICE]))[0]!.t;
        return { title, reads };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(on).toEqual(off);
  }, 120_000);

  class Bytes extends Uint8Array { toJSON() { return { off: this.byteOffset }; } }
  const proto = { toJSON(this: { bytes: Uint8Array }) { return { off: this.bytes.byteOffset }; } };
  const payloads: Record<string, () => unknown> = {
    'subarray via prototype toJSON (p12-9)': () => ({ v: Object.assign(Object.create(proto), { bytes: Uint8Array.of(1, 2, 3).subarray(1, 2) }) }),
    'subarray whose built-in prototype has a toJSON (p12-9)': () => ({ v: Uint8Array.of(1, 2, 3).subarray(1, 2) }),
    'typed-array subclass view (p12-9)': () => ({ v: new Bytes(Uint8Array.of(1, 2, 3).buffer, 1, 1) }),
    'Proxy over a plain object (p12-10)': () => ({ v: new Proxy({ n: 1 }, { get: (t, k) => (k === 'n' ? 2 : Reflect.get(t, k)) }) }),
    'getter that changes a later field (p12-11)': () => { const row = { n: 0 }; return { first: { get x() { row.n = 1; return 'x'; } }, row }; },
  };
  for (const name of Object.keys(payloads)) test(`a JSONB parameter behind a sampled write in a transaction (master: held) is serialized by the driver, never copied by the shadow: ${name} saves what sampling off saves`, async () => {
    const patched = name.includes('built-in prototype');
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      const had = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toJSON');
      if (patched) Object.defineProperty(Uint8Array.prototype, 'toJSON', { configurable: true, writable: true, value(this: Uint8Array) { return { off: this.byteOffset }; } });
      try {
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        await held(f.e, wrapped, rate === 1, (tx) => tx.executeRaw('UPDATE pages SET frontmatter = $2::jsonb WHERE slug = $1', [ALICE, payloads[name]!()] as never));
        return await fmOf(f.e);
      } finally {
        if (patched) { if (had) Object.defineProperty(Uint8Array.prototype, 'toJSON', had); else delete (Uint8Array.prototype as { toJSON?: unknown }).toJSON; }
        await f.close();
      }
    };
    const off = await run(0); const on = await run(1);
    expect(on).toEqual(off);
  }, 120_000);

  test('(p12-12) a JSONB parameter holding a detached Uint8Array behind a sampled write in a transaction is sent as sampling off sends it, no TypeError; a sibling changed after the call is not sent (the master residual is gone: nothing in a transaction is held)', async () => {
    const detached = () => { const u = new Uint8Array(new ArrayBuffer(1)); structuredClone(u.buffer, { transfer: [u.buffer] }); return u; };
    const run = async (rate: 0 | 1, change: boolean) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        let failed = '';
        try {
          await held(f.e, wrapped, rate === 1, async (tx) => {
            const payload = { u: detached(), label: 'as called' };
            const call = tx.executeRaw('UPDATE pages SET frontmatter = $2::jsonb WHERE slug = $1', [ALICE, payload] as never);
            if (change) { await tick(5); payload.label = 'changed while held'; }
            return call;
          });
        } catch (error) { failed = String((error as Error)?.message).slice(0, 60); }
        return { failed, fm: await fmOf(f.e) };
      } finally { await f.close(); }
    };
    const off = await run(0, false); const on = await run(1, false);
    expect(off.failed).toBe('');
    expect(on).toEqual(off);
    const offChanged = await run(0, true); const onChanged = await run(1, true);
    expect(offChanged.fm.label).toBe('as called');
    expect(onChanged.failed).toBe('');
    expect(onChanged.fm.label).toBe('as called'); // master: 'changed while held' (values serialized when the held statement was sent); no hold in a transaction now
  }, 120_000);

  test('statements behind a sampled write in a transaction (master: held) are sent in the order sampling off sends them, across executeRaw, sql.unsafe, a tagged template and a nested transaction', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        const append = `UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('seq', COALESCE(frontmatter->'seq', '[]'::jsonb) || to_jsonb($1::int)) WHERE slug = '${ALICE}'`;
        await held(f.e, wrapped, rate === 1, (tx) => {
          const sql = sqlOf(tx);
          return Promise.all([
            tx.executeRaw(append, [1]),
            sql.unsafe(append, [2]),
            sql`UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('seq', COALESCE(frontmatter->'seq', '[]'::jsonb) || to_jsonb(${3}::int)) WHERE slug = ${ALICE}`,
            tx.transaction(async (inner: BrainEngine) => { await inner.executeRaw(append, [4]); await inner.executeRaw(append, [5]); }),
            tx.executeRaw(append, [6]),
          ]);
        });
        return (await fmOf(f.e)).seq;
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect([...(off as number[])].sort()).toEqual([1, 2, 3, 4, 5, 6]); // the driver's own order (not call order: a nested transaction's begin goes out first)
    expect(on).toEqual(off);
  }, 120_000);

  test('a statement after a sampled write in a transaction is never held: it is sent at once while another session still locks links (master: held up to the preimage limit)', async () => {
    const f = await fresh();
    try {
      const { wrapped, inbox } = prod(f.e, 1, 300);
      const lock = await lockLinks(f.e, true);
      let sentAfter = -1;
      try {
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          await tick(50);
          expect(await lock.reading()).toBe(false); // no preimage read waits on the lock
          const t0 = Date.now();
          await tx.executeRaw('UPDATE pages SET emotional_weight = 0.25 WHERE slug = $1', [ALICE]);
          sentAfter = Date.now() - t0;
          lock.release();
          await gate;
        });
      } finally { lock.release(); await lock.locker; }
      expect(sentAfter).toBeGreaterThanOrEqual(0);
      expect(sentAfter).toBeLessThan(300); // within the 300 ms preimage limit master waited for
      expect((await weightsOf(f.e))[ALICE]).toBe('0.25');
      expect(ofOp(inbox, 'setPageEmbeddingSignature').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction']]);
    } finally { await f.close(); }
  }, 120_000);

  test('a statement behind a sampled write in a transaction (master: held) that fails keeps the caller\'s savepoint and rollback: a caught nested failure leaves the transaction usable, and a thrown error rolls back everything', async () => {
    const run = async (rate: 0 | 1, rollback: boolean) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? prod(f.e) : { wrapped: f.e };
        let caught = ''; let failed = '';
        try {
          await held(f.e, wrapped, rate === 1, async (tx) => {
            try { await tx.transaction(async (inner: BrainEngine) => { await inner.executeRaw('UPDATE pages SET emotional_weight = 0.9 WHERE slug = $1', [ALICE]); await inner.executeRaw('SELECT 1/0'); }); } catch (error) { caught = String((error as Error)?.message).slice(0, 30); }
            await tx.executeRaw('UPDATE pages SET emotional_weight = 0.5 WHERE slug = $1', [ACME]);
            if (rollback) throw new Error('caller rolls back');
          });
        } catch (error) { failed = String((error as Error)?.message).slice(0, 30); }
        return { caught: caught !== '', failed, weights: await weightsOf(f.e) };
      } finally { await f.close(); }
    };
    for (const rollback of [false, true]) {
      const off = await run(0, rollback); const on = await run(1, rollback);
      expect({ rollback, caught: off.caught, failed: off.failed }).toEqual({ rollback, caught: true, failed: rollback ? 'caller rolls back' : '' });
      expect({ rollback, on }).toEqual({ rollback, on: off });
    }
  }, 120_000);

  test('with sampling off (rate 0) the wrapped engine saves byte-identical rows to the bare engine', async () => {
    const work = async (e: BrainEngine) => {
      await e.putPage('people/dora-example', page('Dora Example') as never);
      await e.addLink(ALICE, 'people/dora-example', 'knows dora', 'knows', 'manual');
      await e.transaction(async (tx: BrainEngine) => {
        await tx.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'edited in a transaction', timeline: '' } as never);
        await tx.setEmotionalWeightBatch([{ slug: ACME, source_id: 'default', weight: 0.4 }]);
        await sqlOf(tx).unsafe('UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', [ACME, { k: 'v' }]);
      });
      await e.removeLinksByPagesAndSource([{ slug: ACME, source_id: 'default' }], { linkSource: 'manual' });
    };
    const bare = await fresh(); const wrappedRun = await fresh();
    try {
      await work(bare.e);
      await work(prod(wrappedRun.e, 0).wrapped);
      expect(await stateOf(wrappedRun.e)).toEqual(await stateOf(bare.e));
    } finally { await bare.close(); await wrappedRun.close(); }
  }, 120_000);
});
