/**
 * A shipped PGLite brain builds no shadow write sampler (src/shadow/attach.ts; owner ruling of 2026-11-29), so shadow write comparison adds no
 * durable write per save on PGLite, the same as before this branch.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: with write comparison on at write sample rate 1, a burst of page saves on a PGLite brain makes exactly as many durable owed-record writes
 *    (one file fsync and one directory fsync each, `writeOwed`) as the same burst with write comparison off. That count is 0 here.
 * 2. Regression it catches: the sampler built on PGLite again. Every sample it sends is then a known loss (`pglite_sampling_off`, outcome
 *    `uncomparable`), which skips the shared 100 ms owed-record window and takes its own durable write: 37 saves gave 37 extra writes at 36a2164bf2.
 * 3. Existing coverage: test/shadow-owed-window.test.ts checks the window on a supervisor over fake workers; nothing else attaches a real PGLite brain
 *    and counts the durable writes its saves cause.
 * 4. Seams: the supervisor's `writeOwed` seam (it wraps the real, durable `writeOwed` and counts calls) and the in-process fake shadow child of
 *    test/helpers/shadow-stable-harness.ts. The real PGLiteEngine, attachShadowParts, wrapper and supervisor otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { samplePgliteWritesForTests } from '../src/shadow/write-capture.ts';
import { writeOwed, type OwedRecord } from '../src/shadow/write-compare.ts';
import { startRig } from './helpers/shadow-stable-harness.ts';

const SAVES = 37;
const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title}.`, timeline: '' }) as never;
const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

let primary!: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { samplePgliteWritesForTests(false); await primary.disconnect(); });

/** Durable owed-record writes made while `SAVES` page saves run on successive event-loop turns, and through the supervisor's stop. */
async function durableWritesForBurst(recordsWriteComparisons: boolean, prefix: string): Promise<number> {
  let writes = 0;
  const rig = await startRig({
    primary: primary as unknown as BrainEngine,
    state: { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' },
    attach: { recordsWriteComparisons },
    supervisor: { writeOwed: (dir: string, rec: OwedRecord) => { writes++; writeOwed(dir, rec); } },
  });
  try {
    for (let i = 0; i < SAVES; i++) { await rig.engine.putPage(`people/${prefix}-${i}`, page(`Save ${i}`)); await turn(); }
    await sleep(250); // past the 100 ms owed-record window, so a window opened by a sample has closed with its record
    rig.attached.supervisor.stop();
    return writes;
  } finally { rig.cleanup(); }
}

describe('a shipped PGLite brain builds no shadow write sampler', () => {
  test(`${SAVES} page saves with write comparison on make as many durable owed-record writes as with it off (none)`, async () => {
    const off = await durableWritesForBurst(false, 'off');
    const on = await durableWritesForBurst(true, 'on');
    expect({ on, off }).toEqual({ on: off, off: 0 });
    expect(await primary.getPage(`people/on-${SAVES - 1}`)).not.toBeNull(); // the saves went through
  }, 60_000);

  test('the count sees a sampler: with the test-only switch on, the same burst makes durable owed-record writes (its samples are compared, so they share the window)', async () => {
    samplePgliteWritesForTests(true);
    try { expect(await durableWritesForBurst(true, 'switch')).toBeGreaterThan(0); } finally { samplePgliteWritesForTests(false); }
  }, 60_000);
});
