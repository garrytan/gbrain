/**
 * Postgres writes save in call order with shadow mode on (ruling EMBER-lane12:0658-PST): write sampling is off on Postgres (POSTGRES_SAMPLING_OFF), so a
 * pilot write the sampler would have taken runs when it is called, with no hold and no preimage read before it, and is counted uncomparable.
 * 1. Protects: on five paths, a write through the shadow-wrapped engine followed at once, unawaited, by a later write from another caller keeps the later value
 *    on a one-connection pool, with the write sample rate at 0 and at 1; at pool sizes 1, 4 and 10, a write at rate 1 books `postgres_sampling_off` and
 *    nothing else (no sample, so nothing was held or read before it).
 * 2. Regression it catches: the sampler held a sampled write's statements until its preimage was read, and a later write on a path the hold did not see saved
 *    first (outside-voice p18 findings 1 and 2; on master since 95bcae66d68b9e1ee239c99498e385fdb3eb580c, #10350). Red on master fc6e317c7d: on one
 *    connection at rate 1, 'put then read().unsafe', 'put then unwrapped putPage' and 'put then read().begin' kept the first value, and every rate-1 write
 *    booked a sample.
 * 3. Existing coverage: test/e2e/shadow-root-overtake.test.ts and test/e2e/shadow-statement-hold.test.ts drive the hold itself, with Postgres sampling turned
 *    back on for the test (samplePostgresWritesForTests); none checks the shipped default.
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler on a real Postgres clone at each pool size; the later write goes through the engine's
 *    own pool (connectionManager.read()) or the unwrapped engine, as another caller in the same process would send it. On 4 or 10 connections the saved
 *    value is not asserted: the two writes run on two connections and commit in either order with shadow mode off too (measured with no wrapper at all: up to
 *    4 of 5 runs kept the first value), so only the one-connection pool has a call order to keep.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler, samplePostgresWritesForTests } from '../../src/shadow/write-capture.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/order-example';
const SECOND_SIG = `UPDATE pages SET embedding_signature = 'second' WHERE slug = '${SLUG}'`;
const SECOND_TITLE = `UPDATE pages SET title = 'second' WHERE slug = '${SLUG}'`;
const page = (title: string) => ({ type: 'note', title, compiled_truth: title, timeline: '' }) as never;
const pause = (): Promise<void> => new Promise((r) => setImmediate(r));
type Raw = { reserve(): Promise<{ unsafe(q: string): Promise<unknown>; release(): void }>; unsafe(q: string): Promise<unknown>; begin(run: (t: { unsafe(q: string): Promise<unknown> }) => Promise<unknown>): Promise<unknown> };
const raw = (e: PostgresEngine): Raw => (e as unknown as { connectionManager: { read(): Raw } }).connectionManager.read();

/** The first write (through the shadow) is a signature or a page write; the later one goes out on the named path, not through the shadow. */
const PATHS: Record<string, { sig: boolean; later: (e: PostgresEngine) => Promise<unknown> }> = {
  'setSig then reserve().unsafe': { sig: true, later: async (e) => { const r = await raw(e).reserve(); try { await r.unsafe(SECOND_SIG); } finally { r.release(); } } },
  'put then read().unsafe': { sig: false, later: (e) => raw(e).unsafe(SECOND_TITLE) },
  'put then unwrapped putPage': { sig: false, later: (e) => e.putPage(SLUG, page('second')) },
  'put then read().begin': { sig: false, later: (e) => raw(e).begin((t) => t.unsafe(SECOND_TITLE)) },
  'setSig then read().unsafe': { sig: true, later: (e) => raw(e).unsafe(SECOND_SIG) },
};
const POOLS = [1, 4, 10] as const;

(hasDatabase() ? describe : describe.skip)('Postgres writes keep call order with shadow mode on', () => {
  const clones: Array<{ engine: PostgresEngine; close: () => Promise<void> }> = [];
  const templates: Array<Awaited<ReturnType<typeof persistencePostgresTemplate>>> = [];
  beforeAll(async () => {
    samplePostgresWritesForTests(false); // the shipped default, whatever a file before this one left
    for (const size of POOLS) { const t = await persistencePostgresTemplate(process.env.DATABASE_URL!, size); templates.push(t); clones.push(await t.clone()); }
  }, 180_000);
  afterAll(async () => { for (const c of clones) await c.close(); for (const t of templates) await t.dispose(); });

  async function run(e: PostgresEngine, path: string, rate: 0 | 1): Promise<{ saved: string; events: string[] }> {
    await e.putPage(SLUG, page('initial'));
    await e.setPageEmbeddingSignature(SLUG, { signature: 'initial' });
    const events: string[] = [];
    const sampler = createWriteSampler({ rate, active: () => true, send: (line) => { const ev = JSON.parse(line); events.push(ev.reason ?? 'sample'); return true; } });
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    const { sig, later } = PATHS[path]!;
    const first = sig ? wrapped.setPageEmbeddingSignature(SLUG, { signature: 'first' }) : wrapped.putPage(SLUG, page('first'));
    for (let i = 0; i < 3; i++) await pause();
    await later(e);
    await first;
    await sampler.settle(2_200);
    const [row] = await e.executeRaw<{ title: string; embedding_signature: string }>('SELECT title, embedding_signature FROM pages WHERE slug = $1', [SLUG]);
    return { saved: sig ? row!.embedding_signature : row!.title, events };
  }

  test('one connection keeps the later write on every path, sampled or not; a sampled Postgres write books postgres_sampling_off at every pool size', async () => {
    const got: Record<string, { saved?: string; events: string[] }> = {};
    for (const [i, size] of POOLS.entries()) for (const path of Object.keys(PATHS)) for (const rate of [0, 1] as const) {
      const { saved, events } = await run(clones[i]!.engine, path, rate);
      got[`pool ${size} rate ${rate} ${path}`] = size === 1 ? { saved, events } : { events };
    }
    const want = Object.fromEntries(Object.keys(got).map((k) => [k, { ...(k.startsWith('pool 1 ') ? { saved: 'second' } : {}), events: k.includes(' rate 1 ') ? ['postgres_sampling_off'] : [] }]));
    expect(got).toEqual(want);
  }, 240_000);
});
