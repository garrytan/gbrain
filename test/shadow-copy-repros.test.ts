/**
 * Repros for the copy-at-call class: a write that shadow mode holds (behind a sampled write's preimage read, or behind a follow pre-read) must save
 * exactly what the same calls save with shadow off. Each test runs one scenario twice, on the unwrapped engine (shadow off) and on the shadow
 * wrapper (shadow on), and asserts the saved value is the same. No test reads a copy helper or its internals, so any copy design can run them.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the rule "the saved value with sampling on equals sampling off" for held calls. (2) Fails when a
 * held call saves a value the caller changed after the call (T4, S2), or when shadow mode's own handling of an argument changes what is saved:
 * an own toJSON lost (S1), a constructor or species run (probe b), an own accessor run during inspection (fix-check #7). (3) The driver-level
 * cases (sql.json, decorated buffers, frozen parameters) need postgres.js and live in test/e2e/shadow-copy-repros.test.ts. (4) PGLite only; no
 * Rust engine. The 1 MiB measurement prints ms and RSS and asserts only that the saved bytes match.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, samplePgliteWritesForTests } from '../src/shadow/write-capture.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';

const ALICE = 'people/alice-example';
let primary: PGLiteEngine;
// PGLite write sampling ships off (write-capture.ts PGLITE_SAMPLING_OFF): these repros hold writes, so they turn the test-only switch on.
beforeAll(async () => { samplePgliteWritesForTests(true); primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); samplePgliteWritesForTests(false); });
beforeEach(async () => { await resetPgliteState(primary); await fillSeedFixture(primary); });

/** Shadow on with write sampling at rate 1: a sampled write holds the transaction's other calls while it reads its preimage. */
function sampled(): { engine: BrainEngine; settle: () => Promise<unknown> } {
  const sampler = createWriteSampler({ rate: 1, send: () => true, active: () => true } as never);
  const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler } as never) as BrainEngine;
  return { engine, settle: () => (sampler as unknown as { settle(ms: number): Promise<unknown> }).settle(10_000) };
}
/** Shadow on with the follow producer only: a followed write in a transaction first runs a pre-read that holds the transaction's later calls. */
const followed = (): BrainEngine => wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;

const pageId = async (slug: string): Promise<number> => (await primary.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id;
const tagsLike = async (prefix: string) => (await primary.executeRaw<{ tag: string }>('SELECT t.tag FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.tag', [ALICE])).map((r) => r.tag).filter((t) => t.startsWith(prefix));
const frontmatter = async () => (await primary.getPage(ALICE))!.frontmatter as Record<string, unknown>;

/** Runs `scenario` with shadow off, resets the brain, runs it with shadow on, and returns both saved values. */
async function offAndOn<T>(scenario: (engine: BrainEngine) => Promise<T>, on: () => BrainEngine): Promise<{ off: T; on: T }> {
  const off = await scenario(primary);
  await resetPgliteState(primary); await fillSeedFixture(primary);
  return { off, on: await scenario(on()) };
}

/**
 * Holds every follow pre-read (shadow on only: shadow off runs none) until `release`, so a call the pre-read holds is still waiting when the
 * caller changes its objects. Patches the primary itself, as test/helpers/follow-producer.ts does.
 */
function holdPreReads() {
  let release!: () => void; const go = new Promise<void>((r) => { release = r; });
  const real = primary.executeRaw;
  (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
    if (typeof sql === 'string' && sql.includes('shadow-follow pre-read')) await go;
    return (real as Function).call(this, sql, ...rest);
  };
  return { release, restore: () => { delete (primary as unknown as { executeRaw?: unknown }).executeRaw; } };
}
/** Long enough for shadow off to have sent the write; shadow on still holds it behind the held pre-read. */
const SENT_MS = 50;

/**
 * Inside a transaction, a followed write (its pre-read holds the transaction's later calls with shadow on), then `call(tx)` with the caller's
 * objects; `after` changes those objects once shadow off has sent the call, then the pre-read is let go.
 */
async function heldCall<T>(engine: BrainEngine, call: (tx: BrainEngine) => { sent: Promise<unknown>; given: T }, after: (given: T) => void = () => {}) {
  const hold = holdPreReads();
  try {
    await engine.transaction(async (tx) => {
      const pruned = tx.pruneFrontmatterTags(ALICE, ['cr-keep']);
      const { sent, given } = call(tx);
      await new Promise((r) => setTimeout(r, SENT_MS));
      after(given);
      hold.release();
      await Promise.all([pruned, sent]);
    });
  } finally { hold.release(); hold.restore(); }
}
/** putPage of Alice with `fm(frontmatter)`, held as `heldCall` holds it; returns the saved frontmatter. */
function heldPut(fm: (base: Record<string, unknown>) => Record<string, unknown>, after: (given: Record<string, unknown>) => void = () => {}) {
  return async (engine: BrainEngine) => {
    const current = await primary.getPage(ALICE);
    await heldCall(engine, (tx) => {
      const given = fm({ ...(current!.frontmatter ?? {}) });
      return { given, sent: tx.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: given } as never) };
    }, after);
    return frontmatter();
  };
}
const dueDate = () => { const d = new Date('2030-01-02T00:00:00Z') as Date & { toJSON: () => string }; d.toJSON = () => '2030-01-02'; return d; };

describe('copy-at-call: a held write saves what shadow off saves', () => {
  test('T4: a call queued behind a sampled page write saves its arguments as they were at the call', async () => {
    const id = await pageId(ALICE);
    let rig: ReturnType<typeof sampled> | undefined;
    const scenario = async (engine: BrainEngine) => {
      const current = await primary.getPage(ALICE);
      await engine.transaction(async (tx) => {
        const first = tx.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: `${current!.compiled_truth}\nQueued edit.`, timeline: current!.timeline ?? '' } as never);
        const tags = ['qp-original'];
        const second = tx.addPageTagsById(id, tags); // with sampling on, queued behind the sampled putPage's preimage read
        tags[0] = 'qp-mutated';
        await Promise.all([first, second]);
      });
      await rig?.settle();
      return tagsLike('qp');
    };
    const { off, on } = await offAndOn(scenario, () => (rig = sampled()).engine);
    console.log(`T4 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('S1a: a sampled page write with a Date that has its own toJSON saves what that toJSON says', async () => {
    let rig: ReturnType<typeof sampled> | undefined;
    const scenario = async (engine: BrainEngine) => {
      const current = await primary.getPage(ALICE);
      await engine.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: { ...(current!.frontmatter ?? {}), due: dueDate() } } as never);
      await rig?.settle();
      return (await frontmatter()).due;
    };
    const { off, on } = await offAndOn(scenario, () => (rig = sampled()).engine);
    console.log(`S1a off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('S1b: a held page write with a Date that has its own toJSON saves what that toJSON says', async () => {
    const { off, on } = await offAndOn(async (e) => (await heldPut((fm) => ({ ...fm, due: dueDate() }))(e)).due, followed);
    console.log(`S1b off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('probe b: a held write never runs a typed array\'s own constructor (a species lookup), and saves the same bytes', async () => {
    // A global Uint8Array[Symbol.species] is not set here: PGLite itself copies Uint8Arrays, so it would change shadow off too.
    class SpeciesCopy extends Float64Array { toJSON() { return 'species-copy'; } }
    let calls = 0;
    const own = () => { const u = new Uint8Array([1, 2, 3]); Object.defineProperty(u, 'constructor', { get() { calls++; return { [Symbol.species]: SpeciesCopy }; } }); return u; };
    const { off, on } = await offAndOn(async (e) => {
      calls = 0;
      const fm = await heldPut((base) => ({ ...base, ownCtor: own() }))(e);
      return { ownCtor: fm.ownCtor, calls };
    }, followed);
    console.log(`probe-b off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('S2: a held write with a detached typed array beside other values saves the other values as they were at the call', async () => {
    const detached = () => { const b = new ArrayBuffer(4); const u = new Uint8Array(b); structuredClone(b, { transfer: [b] }); return u; };
    const { off, on } = await offAndOn(async (e) => {
      const fm = await heldPut((base) => ({ ...base, bad: detached(), l14e: 'orig' }), (given) => { given.l14e = 'mutated'; })(e);
      return { l14e: fm.l14e, bad: fm.bad };
    }, followed);
    console.log(`S2 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('fix-check #7: holding a write never runs a typed array\'s own length accessor, so the saved bytes are the caller\'s', async () => {
    const { off, on } = await offAndOn(async (e) => {
      const u = new Uint8Array([1]);
      let reads = 0;
      Object.defineProperty(u, 'length', { enumerable: false, get() { reads++; u[0] = 2; return 1; } });
      const fm = await heldPut((base) => ({ ...base, bytes: u }))(e);
      return { bytes: fm.bytes, reads };
    }, followed);
    console.log(`F7 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(on).toEqual(off);
  }, 30_000);

  test('fix-check #1 (measurement, no timing assertion): a held driver statement with a 1 MiB Uint8Array; prints ms, event-loop stall and RSS', async () => {
    const measure = async (e: BrainEngine) => {
      const big = new Uint8Array(1 << 20); for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
      const rss0 = process.memoryUsage().rss; let peak = rss0; let lag = 0; let last = performance.now();
      const timer = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 2); last = now; peak = Math.max(peak, process.memoryUsage().rss); }, 2);
      const t0 = performance.now(); let callMs = 0;
      try {
        await heldCall(e, (tx) => {
          const db = (tx as unknown as { db: { query(text: string, params: unknown[]): Promise<unknown> } }).db;
          const c0 = performance.now();
          const sent = db.query("INSERT INTO config (key, value) VALUES ('cr.big', encode(sha256($1::bytea), 'hex')) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [big]);
          callMs = performance.now() - c0;
          return { sent, given: big };
        });
      } finally { clearInterval(timer); }
      const totalMs = performance.now() - t0;
      const saved = (await primary.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'cr.big'"))[0]?.value;
      return { saved, callMs: Math.round(callMs), totalMs: Math.round(totalMs), maxLagMs: Math.round(lag), rssPeakDeltaMiB: Math.round((peak - rss0) / 1048576) };
    };
    const { off, on } = await offAndOn(measure, followed);
    // total_ms includes the held pre-read (SENT_MS) with shadow on
    console.log(`M1 off call_ms=${off.callMs} total_ms=${off.totalMs} max_lag_ms=${off.maxLagMs} rss_peak_delta_mib=${off.rssPeakDeltaMiB}`);
    console.log(`M1 on  call_ms=${on.callMs} total_ms=${on.totalMs} max_lag_ms=${on.maxLagMs} rss_peak_delta_mib=${on.rssPeakDeltaMiB}`);
    expect(on.saved).toBe(off.saved);
  }, 60_000);
});

describe('settle waits for a read-back a root write starts late (outside-voice p14 finding 8)', () => {
  // Protects: settle(ms) waits, within ms, for every read-back, including one a root write's tracked task starts after settle began.
  // Regression it catches: one snapshot of the running read-backs (red before the fix: the write's sample was booked readback_abandoned at once).
  test('a root write still reading its preimage when settle starts is sent as a sample, not booked lost', async () => {
    const lines: Array<Record<string, unknown>> = []; const lost: string[] = [];
    const sampler = createWriteSampler({ rate: 1, random: () => 0, active: () => true, send: (line: string) => { lines.push(JSON.parse(line)); return true; }, lost: (reason: string) => { lost.push(reason); return true; } } as never);
    const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler } as never) as BrainEngine;
    const current = await primary.getPage(ALICE);
    const write = engine.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: `${current!.compiled_truth}\nSettled edit.`, timeline: current!.timeline ?? '' } as never);
    const settled = (sampler as unknown as { settle(ms: number): Promise<void> }).settle(10_000); // starts while only the tracked root task runs
    await write; await settled;
    expect(lost).toEqual([]);
    expect(lines.map((l) => [l.op, l.outcome ?? 'sample', l.reason ?? null])).toEqual([['putPage', 'sample', null]]);
  }, 30_000);
});
