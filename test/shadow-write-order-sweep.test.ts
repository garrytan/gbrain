/**
 * The order of a sampled PGLite write against a later write of the same page, swept over the gap between the two calls
 * (src/shadow/statement-hold.ts `ADMIT_DISPATCH_MICROTASKS` cites this file).
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: with write sampling at rate 1 a PGLite brain ends every two-caller schedule as it ends with sampling off. A wrapped `putPage` is
 *    started, `gap` later another caller updates the same page's title through the wrapped `executeRaw`, and both calls are awaited: whichever
 *    title survives with sampling off survives with sampling on. The sampler holds the write's transaction until it has read the page, so a
 *    hold that releases its deferred transaction admission too early lets the later statement reach the driver ahead of the transaction's BEGIN
 *    and the earlier title overwrites the later one on the primary, a lost update that no comparison can undo.
 * 2. Regression it catches: a hold that opens by sending a statement that sampling off would have sent after the transaction (ADMIT_DISPATCH_MICROTASKS
 *    too low or too high, or admission not tracked at all): at 2 to 20 microtasks the later title is lost on every run at rate 1.
 * 3. Existing coverage: test/shadow-root-hold-order.test.ts drives the hold with hand-built holds, and test/e2e/shadow-write-order.test.ts the Postgres
 *    arm; neither runs a real sampled PGLite putPage against a later write at a varied gap.
 * 4. No production seam: the real PGLiteEngine, wrapShadowEngine and createWriteSampler; the schedule is timing alone.
 *
 * One schedule is not fully deterministic even with sampling off (PGLite's own transaction admission settles a microtask or two apart now and
 * then: a few runs in a hundred end with the earlier title at gaps 2 to 20 with no sampler in the process). So each gap is run REPEATS times per mode,
 * interleaved, and the test compares the title each mode ends with most often: the broken hold ends with the earlier title on every run at those gaps.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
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

describe('a sampled putPage and a later raw update of the same page end as with sampling off, at every gap between them', () => {
  test(`gaps of 0 to 20 microtasks and a setImmediate, ${REPEATS} runs each`, async () => {
    const ending: Array<{ gap: string; off: Record<string, number>; on: Record<string, number> }> = [];
    let n = 0;
    for (const gap of GAPS) {
      const off: Record<string, number> = {}; const on: Record<string, number> = {};
      for (let i = 0; i < REPEATS; i++) {
        const a = String(await race(0, `people/off-${n}`, gap)); off[a] = (off[a] ?? 0) + 1;
        const b = String(await race(1, `people/on-${n}`, gap)); on[b] = (on[b] ?? 0) + 1;
        n++;
      }
      ending.push({ gap: gap.name, off, on });
    }
    // The title each mode ends with most often, per gap: equal everywhere (sampling on never loses the later title where sampling off keeps it).
    const lost = ending.filter((e) => mostOften(e.on) !== mostOften(e.off));
    expect(lost).toEqual([]);
    // Both titles occur across the sweep, so the sweep reaches schedules on both sides of the transaction's start.
    expect(new Set(ending.map((e) => mostOften(e.off)))).toEqual(new Set(['Earlier', 'Later']));
  }, 180_000);
});
