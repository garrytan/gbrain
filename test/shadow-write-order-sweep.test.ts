/**
 * The order of a sampled PGLite write against a later write of the same page, swept over the gap between the two calls.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: as shipped (PGLite write sampling off, PGLITE_SAMPLING_OFF in src/shadow/write-capture.ts), a PGLite brain at write rate 1 ends every
 *    two-caller schedule as it ends with sampling off. A wrapped `putPage` is started, `gap` later another caller updates the same page's title through
 *    the wrapped `executeRaw`, and both calls are awaited: whichever title survives at rate 0 survives at rate 1.
 * 2. Regression it catches: the sampler's hold switched back on for PGLite (the wrapper building a hold facade, or the sampler holding a pilot write
 *    until its preimage is read). The hold's deferred transaction start lets the later statement reach the driver first at some gaps, and the earlier
 *    title overwrites the later one on the primary: a lost update that no comparison can undo.
 * 3. Existing coverage: test/shadow-write-order-switch.test.ts checks that a stub PGLite write is booked pglite_sampling_off and reads nothing first;
 *    it runs no real PGLite schedule. test/e2e/shadow-write-order.test.ts is the Postgres arm.
 * 4. No production seam for the shipped test: the real PGLiteEngine, wrapShadowEngine and createWriteSampler; the schedule is timing alone. The
 *    skipped OV3 pin uses the test-only switch samplePgliteWritesForTests.
 *
 * One schedule is not fully deterministic even with sampling off (PGLite's own transaction admission settles a microtask or two apart now and
 * then). So each gap is run REPEATS times per mode, interleaved, and the test compares the title each mode ends with most often.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, samplePgliteWritesForTests } from '../src/shadow/write-capture.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title}.`, timeline: '' }) as never;
const REPEATS = 15;

let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); }, 120_000);
afterAll(async () => { await primary.disconnect(); });

interface Gap { name: string; wait: () => Promise<void> }
const microtasks = (n: number): Gap => ({ name: `${n} microtasks`, wait: async () => { for (let i = 0; i < n; i++) await Promise.resolve(); } });
const GAPS: Gap[] = [
  ...Array.from({ length: 21 }, (_, n) => microtasks(n)),
  { name: 'setImmediate', wait: () => new Promise<void>((resolve) => setImmediate(resolve)) },
];

/** The primary behind the write sampler at `rate`; a rate of 0 is the same wrapper with sampling off. */
function wrapped(rate: number) {
  const sampler = createWriteSampler({ rate, send: () => true, active: () => true });
  const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
  return { sampler, engine: wrapShadowEngine(primary, sink, { sampleRate: 0, writes: sampler }) as unknown as BrainEngine };
}

/** putPage('Earlier'), `gap`, then another caller's UPDATE to 'Later', both awaited: the title the page ends with. */
async function race(rate: number, slug: string, gap: Gap): Promise<string | null> {
  const { engine, sampler } = wrapped(rate);
  await primary.putPage(slug, page('Seed'));
  const saved = engine.putPage(slug, page('Earlier'));
  await gap.wait();
  const raised = engine.executeRaw(`UPDATE pages SET title = 'Later' WHERE slug = $1`, [slug]);
  await Promise.all([saved, raised]);
  await sampler.settle(5_000);
  return (await primary.getPage(slug))?.title ?? null;
}

const mostOften = (counts: Record<string, number>): string => Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];

/** Every gap, REPEATS runs per mode interleaved: the gaps whose most frequent ending differs between rate 0 and rate 1, and the endings seen at rate 0. */
async function sweep(tag: string) {
  const ending: Array<{ gap: string; off: Record<string, number>; on: Record<string, number> }> = [];
  let n = 0;
  for (const gap of GAPS) {
    const off: Record<string, number> = {}; const on: Record<string, number> = {};
    for (let i = 0; i < REPEATS; i++) {
      const a = String(await race(0, `people/${tag}-off-${n}`, gap)); off[a] = (off[a] ?? 0) + 1;
      const b = String(await race(1, `people/${tag}-on-${n}`, gap)); on[b] = (on[b] ?? 0) + 1;
      n++;
    }
    ending.push({ gap: gap.name, off, on });
  }
  return { lost: ending.filter((e) => mostOften(e.on) !== mostOften(e.off)), offEndings: new Set(ending.map((e) => mostOften(e.off))) };
}

describe('a sampled putPage and a later raw update of the same page end as with sampling off, at every gap between them', () => {
  test(`as shipped (PGLite write sampling off): gaps of 0 to 20 microtasks and a setImmediate, ${REPEATS} runs each`, async () => {
    samplePgliteWritesForTests(false);
    const { lost, offEndings } = await sweep('shipped');
    // The title each mode ends with most often, per gap: equal everywhere (rate 1 never loses the later title where rate 0 keeps it).
    expect(lost).toEqual([]);
    // Both titles occur across the sweep, so the sweep reaches schedules on both sides of the transaction's start.
    expect(offEndings).toEqual(new Set(['Earlier', 'Later']));
  }, 180_000);

  // Known limit, pinned (ruling EMBER-W1-sampler-r2:2252-PST): with the sampler's hold on, the order depends on PGLite's state (idle, cold, checkpointing
  // or warm) and some gaps lose the later title. Skipped because the losing gaps move with machine load, so it neither passes nor fails reliably.
  test.skip('OV3: with PGLite write sampling on, a later write of the same page can be overwritten at some gaps (fixed by order-safe capture (pgcapture))', async () => {
    samplePgliteWritesForTests(true);
    try {
      const { lost } = await sweep('ov3');
      expect(lost).toEqual([]);
    } finally { samplePgliteWritesForTests(false); }
  }, 180_000);
});
