/**
 * Reconcile when the follow child is not answering (a memory kill, a restart, a busy queue).
 *
 * Protects: a pass that finds no child (`child_unavailable`, `addon_unavailable`) or whose barrier call timed out waits 1 s, then
 * 2 s, doubling up to 60 s, before the next pass starts, and the first `state` that answers resets that; at most one dirty pass is
 * ever queued behind the running one, and it reads the dirty set when it starts; the barrier calls (`state`, `seedPlan`, the
 * watermark restore) get 30 s plus 250 ms per request the child has queued, at most 300 s.
 * Regression it catches: after a memory kill 369 queued dirty passes each failed in about a millisecond, and a child with a long
 * queue failed every barrier call at exactly 30 s because the timer counted the wait in the queue.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { followerPath, readPasses } from '../src/shadow/follow-status.ts';
import { Reconciler } from '../src/shadow/reconcile.ts';

const dirs: string[] = [];
afterEach(() => { jest.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-reconcile-backoff-')); dirs.push(d); return d; };

/** The primary answers no tables, so every relation of a plan counts as settled and a pass touches only the child. */
const READS = { pauseMs: 0, read: async (fn: (tx: unknown, query: () => Promise<unknown[]>) => unknown) => fn({}, async () => []), close: async () => undefined } as never;
const flush = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const advance = async (ms: number, step = 100): Promise<void> => { for (let left = ms; left > 0; left -= step) { jest.advanceTimersByTime(Math.min(step, left)); await flush(); } };
const planOf = (relations: string[]) => ({ relations: relations.map((relation) => ({ relation, key: [] })), carried: [], not_copied: [], gap_columns: [] });
const down = (): Error => new Error('child_unavailable');

describe('a pass that finds no child waits before the next one starts', () => {
  test('the waits are 1 s, 2 s, 4 s and so on up to 60 s, while 20 dirty windows pile up, and the relations stay owed', async () => {
    jest.useFakeTimers();
    const dir = tmp();
    const states: number[] = [];
    const rpc = (async (method: string) => { if (method === 'state') states.push(Date.now()); throw down(); }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    try {
      for (let i = 0; i < 20; i++) { r.markDirty(`rel${i}`); await advance(2_000); }
      await advance(400_000);
      const gaps = states.slice(1).map((at, i) => at - states[i]!);
      expect(gaps.length).toBeGreaterThanOrEqual(8);
      gaps.forEach((gap, i) => {
        const wait = Math.min(1_000 * 2 ** i, 60_000);
        expect({ i, ok: gap >= wait && gap <= wait + 100 }).toEqual({ i, ok: true });
      });
      expect(states.filter((at) => at - states[0]! < 1_000).length).toBeLessThanOrEqual(2);
      expect(readPasses(dir).length).toBe(states.length);
    } finally { r.stop(); await r.idle(1_000); }
  });

  test('queued dirty passes do not each fail at once when the child dies under them', async () => {
    jest.useFakeTimers();
    const dir = tmp();
    const hung: Array<(error: Error) => void> = [];
    let killed = false;
    const rpc = ((method: string) => {
      if (method !== 'state') return Promise.reject(down());
      if (killed) return Promise.reject(down());
      return new Promise((_, reject) => { hung.push(reject); });
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    try {
      for (let i = 0; i < 20; i++) { r.markDirty(`rel${i}`); await advance(2_000); }
      killed = true;
      for (const reject of hung.splice(0)) reject(down());
      await advance(900);
      expect(readPasses(dir).length).toBeLessThanOrEqual(2);
    } finally { r.stop(); await r.idle(1_000); }
  });

  test('a barrier timeout and an unavailable addon count as a busy child, and the first state that answers starts the waits over', async () => {
    jest.useFakeTimers();
    const dir = tmp();
    const calls: number[] = [];
    const script: Array<Error | 'ok'> = [new Error('timeout'), Object.assign(new Error('the Rust addon is unavailable'), { code: 'addon_unavailable' }), 'ok', down(), down()];
    const rpc = (async (method: string) => {
      if (method === 'state') {
        calls.push(Date.now());
        const next = script.shift()!;
        if (next !== 'ok') throw next;
        return { valid: false, through: null, invalidated_reason: 'relation_dirty' };
      }
      throw Object.assign(new Error('busy'), { code: 'store_busy' });
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    const attempt = async (): Promise<number> => {
      const before = calls.length;
      const asked = Date.now();
      const done = r.run('full'); // a full pass owes no relations, so only this call starts passes
      await flush();
      for (let waited = 0; calls.length === before && waited < 120_000; waited += 100) await advance(100);
      await done;
      return calls.at(-1)! - asked;
    };
    try {
      const waits = [await attempt(), await attempt(), await attempt(), await attempt(), await attempt()];
      // First pass: no wait. Then 1 s after the timeout, 2 s after the addon, an answered state resets it, so 0 s, then 1 s again.
      expect(waits).toEqual([0, 1_000, 2_000, 0, 1_000]);
    } finally { r.stop(); await r.idle(1_000); }
  });

  test('stop() ends the wait: no pass starts afterwards', async () => {
    jest.useFakeTimers();
    const dir = tmp();
    let states = 0;
    const rpc = (async (method: string) => { if (method === 'state') states++; throw down(); }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    await r.run('dirty', ['pages']);
    const gated = r.run('dirty', ['pages']);
    await advance(500);
    r.stop();
    await gated;
    await advance(120_000);
    expect(states).toBe(1);
  });
});

describe('one queued dirty pass', () => {
  test('ten dirty windows while the running pass hangs queue exactly one pass, and it reads the dirty set when it starts', async () => {
    jest.useFakeTimers();
    const dir = tmp();
    let states = 0;
    let release: () => void = () => undefined;
    const watermarks: string[][] = [];
    const names = Array.from({ length: 10 }, (_, i) => `rel${i}`);
    const rpc = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'state') {
        states++;
        if (states === 1) await new Promise<void>((resolve) => { release = resolve; });
        return { valid: false, through: null, invalidated_reason: 'relation_dirty' };
      }
      if (method === 'seedPlan') return planOf(names);
      if (method === 'watermark') { watermarks.push([...(args!.relations as string[])].sort()); return {}; }
      throw new Error(`unexpected ${method}`);
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    try {
      for (const name of names) { r.markDirty(name); await advance(2_000); }
      expect(states).toBe(1);
      release();
      await flush();
      await advance(10_000);
      expect(states).toBe(2);
      expect(watermarks).toEqual([['rel0'], names.slice(1)]);
    } finally { r.stop(); await r.idle(1_000); }
  });
});

describe('the barrier calls wait for the child queue', () => {
  const timeouts = async (queueFile: string | null): Promise<Record<string, number>> => {
    const dir = tmp();
    if (queueFile !== null) writeFileSync(followerPath(dir), queueFile);
    const seen: Record<string, number> = {};
    const rpc = (async (method: string, _args?: Record<string, unknown>, timeoutMs?: number) => {
      seen[method] = timeoutMs!;
      if (method === 'state') return { valid: false, through: null, invalidated_reason: 'relation_dirty' };
      if (method === 'seedPlan') return planOf(['pages']);
      return {};
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    try { await r.run('dirty', ['pages']); } finally { r.stop(); }
    return seen;
  };

  test('a child with 400 queued requests gets 30 s plus 100 s on state, seedPlan and the watermark restore', async () => {
    expect(await timeouts(JSON.stringify({ version: 1, queue_depth: 400 }))).toEqual({ state: 130_000, seedPlan: 130_000, watermark: 130_000 });
  });

  test('the wait is capped at 300 s', async () => {
    expect(await timeouts(JSON.stringify({ version: 1, queue_depth: 4_000 }))).toEqual({ state: 300_000, seedPlan: 300_000, watermark: 300_000 });
  });

  test('an empty queue, a missing file and an unreadable file all keep 30 s', async () => {
    for (const file of [JSON.stringify({ version: 1, queue_depth: 0 }), null, '{not json', JSON.stringify({ version: 1, queue_depth: 'many' })]) {
      expect(await timeouts(file)).toEqual({ state: 30_000, seedPlan: 30_000, watermark: 30_000 });
    }
  });
});

describe('a call after `state` that finds no child waits too, and a failed restore keeps its relations owed', () => {
  const addonGone = (): Error => Object.assign(new Error('the Rust addon is unavailable'), { code: 'addon_unavailable' });
  const failures: Array<[string, () => Error]> = [['child_unavailable', down], ['a barrier timeout', () => new Error('timeout')], ['addon_unavailable', addonGone]];

  test.each(failures)('%s on the watermark restore: the wait ends with another pass for the same relations', async (_name, fail) => {
    jest.useFakeTimers();
    const dir = tmp();
    let states = 0;
    const watermarks: string[][] = [];
    const rpc = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'state') { states++; return { valid: false, through: null, invalidated_reason: 'relation_dirty' }; }
      if (method === 'seedPlan') return planOf(['pages']);
      if (method === 'watermark') { watermarks.push([...(args!.relations as string[])]); if (watermarks.length === 1) throw fail(); return {}; }
      throw new Error(`unexpected ${method}`);
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    try {
      r.markDirty('pages');
      await advance(2_100);
      expect(states).toBe(1);
      await advance(800);
      expect(states).toBe(1);
      await advance(400);
      expect(states).toBe(2);
      expect(watermarks).toEqual([['pages'], ['pages']]);
    } finally { r.stop(); await r.idle(1_000); }
  });

  test.each([['seedPlan'], ['watermark']])('%s answering child_unavailable gates the next pass for 1 s, and stop() ends that wait without another call', async (failing) => {
    jest.useFakeTimers();
    const dir = tmp();
    const calls: string[] = [];
    const rpc = (async (method: string) => {
      calls.push(method);
      if (method === failing) throw down();
      if (method === 'state') return { valid: false, through: null, invalidated_reason: 'relation_dirty' };
      return planOf(['pages']);
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: READS });
    await r.run('dirty', ['pages']);
    const first = calls.length;
    const gated = r.run('dirty', ['pages']);
    await advance(900);
    expect(calls.length).toBe(first);
    r.stop();
    await gated;
    await advance(120_000);
    expect(calls.length).toBe(first);
  });
});

describe('repeated timeouts after `state` answered double the wait, and an acknowledged restore starts it over', () => {
  /** State and seedPlan answer unless `failing` names the call; `watermark` follows `watermarkScript` (an error to throw, or 'ok'). */
  const harness = (failing: 'seedPlan' | 'watermark', watermarkScript: Array<'timeout' | 'ok'> = []) => {
    const dir = tmp();
    const states: number[] = [];
    const rpc = (async (method: string) => {
      if (method === 'state') { states.push(Date.now()); return { valid: false, through: null, invalidated_reason: 'relation_dirty' }; }
      if (method === 'seedPlan') { if (failing === 'seedPlan') throw new Error('timeout'); return planOf(['pages']); }
      if (method === 'watermark') { if ((watermarkScript.shift() ?? 'timeout') === 'timeout') throw new Error('timeout'); return {}; }
      throw new Error(`unexpected ${method}`);
    }) as never;
    return { dir, states, r: new Reconciler({ dir, rpc, reads: READS }) };
  };
  const gapsOf = (states: number[]): number[] => states.slice(1).map((at, i) => at - states[i]!);
  const near = (gap: number, wait: number): boolean => gap >= wait && gap <= wait + 100;

  test.each([['watermark'], ['seedPlan']] as const)('a %s that times out on every pass waits 1 s, 2 s, 4 s, 8 s between passes', async (failing) => {
    jest.useFakeTimers();
    const { states, r } = harness(failing);
    try {
      r.markDirty('pages');
      await advance(2_100 + 1_000 + 2_000 + 4_000 + 8_000 + 500);
      expect(states.length).toBeGreaterThanOrEqual(5);
      expect(gapsOf(states).slice(0, 4).map((gap, i) => ({ i, ok: near(gap, 1_000 * 2 ** i) }))).toEqual([0, 1, 2, 3].map((i) => ({ i, ok: true })));
    } finally { r.stop(); await r.idle(1_000); }
  });

  test('a restore the child acknowledged starts the wait over at 1 s', async () => {
    jest.useFakeTimers();
    const { states, r } = harness('watermark', ['timeout', 'timeout', 'ok', 'timeout', 'ok']);
    try {
      r.markDirty('pages');
      await advance(2_100 + 1_000 + 2_000 + 500);
      expect(states.length).toBe(3);
      await advance(10_000);
      r.markDirty('pages');
      await advance(2_100 + 1_000 + 500);
      expect(states.length).toBe(5);
      const gaps = gapsOf(states);
      expect({ first: near(gaps[0]!, 1_000), second: near(gaps[1]!, 2_000), afterAck: near(gaps[3]!, 1_000) }).toEqual({ first: true, second: true, afterAck: true });
    } finally { r.stop(); await r.idle(1_000); }
  });
});
