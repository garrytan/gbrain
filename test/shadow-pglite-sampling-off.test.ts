/**
 * PGLite write sampling ships off (PGLITE_SAMPLING_OFF in src/shadow/write-capture.ts, owner ruling of 2026-11-29): the schedules that broke
 * PGLite with the sampler's hold on, run on a real file-backed PGLite brain behind the shipped wrapper at write rate 1.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: with the shipped switch off, (a) a page save and an overlapping 101-row link batch with a dated (`works_at`) row both settle and the brain
 *    still disconnects (finding OV2: with the hold on they could wait on each other forever); (b) a link save another caller makes while a backfill
 *    batch's BEGIN is open on PGLite's one connection leaves that batch's update in place (finding OV1: the sampler's preimage transaction on the same
 *    connection failed and its ROLLBACK discarded the batch's update). Each write a sampler built over PGLite draws is still counted, uncomparable, as `pglite_sampling_off` (a shipped PGLite brain builds none).
 * 2. Regression it catches: the hold switched back on for PGLite (the wrapper's hold facade, or a preimage read before a pilot write), or a sampled
 *    PGLite write that still opens a transaction of its own.
 * 3. Existing coverage: test/shadow-write-order-switch.test.ts checks the booking and the absence of a preimage read on an engine stub; no other test runs
 *    these two schedules on PGLite with the shipped setting.
 * 4. No production seam for the shipped tests: the real PGLiteEngine, ShadowFollower, wrapShadowEngine and createWriteSampler. The pins below use the
 *    test-only switch samplePgliteWritesForTests.
 *
 * OV1 with sampling on is a plain test: PGLite now holds its only connection for a whole reserved callback (master's reserved-connection lane,
 * 960c255a4e), so the link save waits for the batch to end instead of opening a preimage transaction inside it. Before that lane the same test
 * rolled the batch update back on every run.
 * Pinned until order-safe capture (pgcapture) replaces the hold: OV2 (skipped: the hold that hung, round-1 fix #1, is
 * reverted on this branch, and the hold kept here did not hang in the round-2 repro, so the pin cannot fail reliably) and OV3 in
 * test/shadow-write-order-sweep.test.ts (skipped: timing). Known limits that need the switch on, so no shipped brain reaches them:
 * - OV4: a caller that changes the page array it passed to removeLinksByPagesAndSource before that call settles makes the read-back read other pages;
 *   worst case a false pass for that one sample. No src caller does it (the one caller, extract.ts, passes a fresh array inside a transaction).
 * - OV5: a write through the wrapped engine's public `db` handle after a sampled putPage is outside the moved check; worst case
 *   `unexplained_difference` (a false fail, never a false pass). No src writer uses that handle.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { writeGeneration } from '../src/shadow/attach.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, PGLITE_SAMPLING_OFF, samplePgliteWritesForTests } from '../src/shadow/write-capture.ts';
import type { WriteEvent } from '../src/shadow/write-compare.ts';

const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title}.`, timeline: '' }) as never;
const sleep = (ms: number) => new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms));
const dirs: string[] = [];
// Each test opens fresh brains. Every engine is made here and kept, so afterAll disconnects any a timed-out test left open (a hang must not leak).
const engines: PGLiteEngine[] = [];
let newEngine!: () => PGLiteEngine;
beforeAll(() => { newEngine = () => { const e = new PGLiteEngine(); engines.push(e); return e; }; });
afterAll(async () => {
  samplePgliteWritesForTests(false);
  for (const e of engines) await Promise.race([e.disconnect().catch(() => undefined), sleep(3_000)]);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh file-backed PGLite brain behind the shipped wrapper at write rate 1, with a follower (attach.ts wires the sampler's generation to it). */
async function brain() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-pglite-off-')); dirs.push(dir);
  const primary = newEngine();
  await primary.connect({ engine: 'pglite', database_path: join(dir, 'brain.pglite') });
  await primary.initSchema();
  const inbox: WriteEvent[] = [];
  const follower = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads in this rig'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child in this rig'); } });
  const sampler = createWriteSampler({ rate: 1, generation: writeGeneration(follower), send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
  const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler, follow: { sink: follower } }) as unknown as PGLiteEngine;
  return { primary, wrapped, sampler, follower, inbox };
}
const bookings = (inbox: WriteEvent[]) => inbox.map((e) => `${e.op}:${e.outcome ?? 'sample'}:${e.reason ?? ''}`);

/** OV2's schedule: putPage, `gap`, then a 101-row link batch whose first row is dated. Resolves to the outcome of each call, or 'timeout' after `ms`. */
async function saveAndLinkBatch(gap: number | 'setImmediate', ms: number) {
  const b = await brain();
  const from = 'people/link-a'; const to = 'companies/link-b'; const target = 'people/saved';
  await b.primary.putPage(from, page('A')); await b.primary.putPage(to, page('B')); await b.primary.putPage(target, page('Seed'));
  const links = Array.from({ length: 101 }, (_, i) => ({ from_slug: from, to_slug: to, link_type: i === 0 ? 'works_at' : `ref_${i}`, link_source: 'markdown', context: `c${i}` }));
  const saved = b.wrapped.putPage(target, page('Saved'));
  if (gap === 'setImmediate') await new Promise<void>((r) => setImmediate(r)); else for (let i = 0; i < gap; i++) await Promise.resolve();
  const batch = b.wrapped.addLinksBatch(links as never);
  const settled = await Promise.race([Promise.all([saved, batch]).then(() => 'settled' as const, (e: unknown) => `failed: ${String(e)}`), sleep(ms)]);
  await b.follower.settle(); await b.sampler.settle(3_000);
  const title = settled === 'settled' ? (await b.primary.getPage(target))?.title : undefined;
  const linkRows = settled === 'settled' ? (await b.primary.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links`))[0]?.n : undefined;
  const disconnect = await Promise.race([b.primary.disconnect().then(() => 'done' as const), sleep(3_000)]);
  return { settled, title, linkRows, disconnect, booked: bookings(b.inbox) };
}

/** OV1's schedule: a backfill-style batch (BEGIN; UPDATE; ... COMMIT on withReservedConnection, as backfill-base.ts does on PGLite) is open when another caller saves a link. */
async function linkInsideOpenBatch(runs: number) {
  const b = await brain();
  const out: Array<{ title: string | undefined; commitError: string | null; linkSaved: boolean }> = [];
  for (let i = 0; i < runs; i++) {
    const a = `people/ov1-${i}`; const c = `companies/ov1-${i}`;
    await b.primary.putPage(a, page('Old Title')); await b.primary.putPage(c, page('C'));
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let updated!: () => void; const didUpdate = new Promise<void>((r) => { updated = r; });
    let commitError: string | null = null;
    const batch = b.wrapped.withReservedConnection(async (conn) => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', [a, 'New Title']);
      updated(); await gate;
      await conn.executeRaw('COMMIT');
    }).catch((e: unknown) => { commitError = String(e); });
    await didUpdate;
    // The link save is sent while the batch's BEGIN is open, and the batch ends once the save settles or after 1 s. Where PGLite holds its only
    // connection for the whole reserved callback, the save waits for the batch to end, so awaiting it alone before the release would wait forever.
    const link = b.wrapped.addLink(a, c, 'ctx', 'member_of').catch(() => undefined);
    await Promise.race([link, new Promise((r) => setTimeout(r, 1_000))]);
    release(); await batch; await link; await b.follower.settle(); await b.sampler.settle(5_000);
    out.push({ title: (await b.primary.getPage(a))?.title, commitError, linkSaved: (await b.primary.getLinks(a)).some((l) => l.to_slug === c) });
  }
  const booked = bookings(b.inbox);
  await b.primary.disconnect();
  return { out, booked };
}

describe('as shipped, PGLite write sampling is off: the schedules that broke with the hold on settle and lose nothing', () => {
  for (const gap of [0, 5, 'setImmediate'] as const) {
    test(`OV2 schedule, gap ${gap}: a page save and a 101-row link batch with a dated row both settle, and the brain disconnects`, async () => {
      samplePgliteWritesForTests(false);
      const r = await saveAndLinkBatch(gap, 10_000);
      expect(r.settled).toBe('settled');
      expect(r.title).toBe('Saved');
      expect(r.linkRows).toBe(101);
      expect(r.disconnect).toBe('done');
      expect(r.booked.length).toBeGreaterThan(0);
      expect(r.booked.filter((x) => !x.endsWith(`:uncomparable:${PGLITE_SAMPLING_OFF}`))).toEqual([]);
    }, 60_000);
  }

  test('OV1 schedule: a link saved while a backfill batch is open leaves the batch update in place, 10 of 10 runs', async () => {
    samplePgliteWritesForTests(false);
    const { out, booked } = await linkInsideOpenBatch(10);
    expect(out.map((o) => o.title)).toEqual(Array(10).fill('New Title'));
    expect(out.filter((o) => o.commitError)).toEqual([]);
    expect(out.filter((o) => o.linkSaved)).toHaveLength(10);
    expect(booked).toEqual(Array(10).fill(`addLink:uncomparable:${PGLITE_SAMPLING_OFF}`));
  }, 120_000);
});

describe('PGLite write sampling on (test-only switch): the reserved connection keeps a backfill batch whole', () => {
  // A pin until master's reserved-connection lane (960c255a4e): with it, the link save waits for the batch, so its preimage read never rolls the batch back.
  test('OV1: with PGLite write sampling on, a link saved while a backfill batch is open leaves the batch update in place, 3 of 3 runs', async () => {
    samplePgliteWritesForTests(true);
    try {
      const { out } = await linkInsideOpenBatch(3);
      expect(out.map((o) => o.title)).toEqual(Array(3).fill('New Title'));
      expect(out.filter((o) => o.commitError)).toEqual([]);
      expect(out.filter((o) => o.linkSaved)).toHaveLength(3);
    } finally { samplePgliteWritesForTests(false); }
  }, 120_000);
});

describe('pinned: the hold breaks these schedules on PGLite; each is fixed by order-safe capture (pgcapture)', () => {

  test.skip('OV2: with PGLite write sampling on, a page save and a dated link batch can wait on each other forever (fixed by order-safe capture (pgcapture))', async () => {
    samplePgliteWritesForTests(true);
    try {
      for (const gap of [0, 5, 'setImmediate'] as const) expect((await saveAndLinkBatch(gap, 10_000)).settled).toBe('settled');
    } finally { samplePgliteWritesForTests(false); }
  }, 120_000);
});
