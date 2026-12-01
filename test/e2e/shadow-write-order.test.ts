/**
 * Postgres writes save in call order with shadow mode on and every write sampled (lane-owner ruling EMBER-pgcapture-plan:2143-PST): a sampled Postgres write
 * runs when it is called, with no hold and no preimage read before it; its pictures come from the write capture (capture-hooks.ts) after it commits.
 * 1. Protects: on five paths, a write through the shadow-wrapped engine followed at once, unawaited, by a later write from another caller keeps the later value
 *    on a one-connection pool, with the write sample rate at 0 and at 1; at pool sizes 1, 4 and 10, a page write at rate 1 is one sent sample (moved when the
 *    capture reader's snapshot sees the later write, compared when it does not; both are right) and a signature write is one `capture_unowned` count; none is `postgres_sampling_off`.
 * 2. Regression it catches: the sampler held a sampled write's statements until its preimage was read, and a later write on a path the hold did not see saved
 *    first (outside-voice p18 findings 1 and 2; on master since 95bcae66d68b9e1ee239c99498e385fdb3eb580c, #10350). Red on master fc6e317c7d: on one
 *    connection at rate 1, 'put then read().unsafe', 'put then unwrapped putPage' and 'put then read().begin' kept the first value, and every rate-1 write
 *    booked a sample.
 * 3. Existing coverage: test/e2e/shadow-pg-capture.test.ts drives the capture's own losses (rollback, budget, generation, a held-open transaction).
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler + installCaptureHooks on a real Postgres clone at each pool size; the later write goes through the engine's
 *    own pool (connectionManager.read()) or the unwrapped engine, as another caller in the same process would send it. On 4 or 10 connections the saved
 *    value is not asserted: the two writes run on two connections and commit in either order with shadow mode off too (measured with no wrapper at all: up to
 *    4 of 5 runs kept the first value), so only the one-connection pool has a call order to keep.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { installCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { closeCaptureReaders } from '../../src/shadow/pg-capture.ts';
import { mkdtempSync, rmSync } from 'node:fs';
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
  const dir = mkdtempSync('/var/tmp/write-order-');
  beforeAll(async () => {
    for (const size of POOLS) { const t = await persistencePostgresTemplate(process.env.DATABASE_URL!, size); templates.push(t); const c = await t.clone(); clones.push(c); await installCaptureHooks(c.engine, dir); }
  }, 180_000);
  afterAll(async () => { await closeCaptureReaders(); for (const c of clones) await c.close(); for (const t of templates) await t.dispose(); rmSync(dir, { recursive: true, force: true }); }, 120_000);

  async function run(e: PostgresEngine, path: string, rate: 0 | 1): Promise<{ saved: string; events: string[] }> {
    await e.putPage(SLUG, page('initial'));
    await e.setPageEmbeddingSignature(SLUG, { signature: 'initial' });
    const events: string[] = [];
    const sampler = createWriteSampler({ rate, active: () => true, send: (line) => { const ev = JSON.parse(line); events.push(ev.reason ?? 'sample'); return true; } });
    await sampler.prepare(e);
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    const { sig, later } = PATHS[path]!;
    const first = sig ? wrapped.setPageEmbeddingSignature(SLUG, { signature: 'first' }) : wrapped.putPage(SLUG, page('first'));
    for (let i = 0; i < 3; i++) await pause();
    await later(e);
    await first;
    await sampler.settle(10_000);
    const [row] = await e.executeRaw<{ title: string; embedding_signature: string }>('SELECT title, embedding_signature FROM pages WHERE slug = $1', [SLUG]);
    return { saved: sig ? row!.embedding_signature : row!.title, events };
  }

  test('one connection keeps the later write on every path, sampled or not; a sampled page write is one sent sample and a signature write is capture_unowned at every pool size', async () => {
    const got: Record<string, { saved?: string; events: string[] }> = {};
    for (const [i, size] of POOLS.entries()) for (const path of Object.keys(PATHS)) for (const rate of [0, 1] as const) {
      const { saved, events } = await run(clones[i]!.engine, path, rate);
      got[`pool ${size} rate ${rate} ${path}`] = size === 1 ? { saved, events } : { events };
    }
    const want = Object.fromEntries(Object.keys(got).map((k) => [k, { ...(k.startsWith('pool 1 ') ? { saved: 'second' } : {}), events: k.includes(' rate 1 ') ? [k.includes('setSig') ? 'capture_unowned' : 'sample'] : [] }]));
    expect(got).toEqual(want);
  }, 240_000);
});
