/**
 * Criterion 5's per-brain write bar (the maintainer's ruling of 2026-11-25 ~3:45 PM PST, Slack C0CJDTJG5PE thread
 * 1795647713.176099, message 1795649537.562269, ask D = D1): bar = min(1000, max(100, window_days x W)), where
 * window_days is the shadow minimum in force (5 while the opt-in override applies, until 2026-12-09 08:00 UTC, then 14)
 * and W is the brain's own qualifying writes per day, from its per-operation call counts with sampled-out calls included.
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 5 of the swap readiness verdict and the numbers the swap
 * report shows for it. (2) Fails when the window does not follow the policy in force, when the cap or the floor is not
 * applied, when a short call history is not scaled to a per-day rate, when sampled-out or non-qualifying calls are
 * miscounted, when missing history passes, or when the report does not name the bar, the window, how W was computed
 * and the compared count. (3) The readiness test pins the other criteria; nothing else computes this bar. (4) No seam:
 * the real evaluator, policy, write-usage files in a temp directory and the real shadow wrapper over a stub engine.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { policyInForce, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { appendWriteUsage, clearWriteUsageGap, markWriteUsageGap, QUALIFYING_WRITE_OPS, readQualifyingWrites, syncWriteUsage, writeBar, writeUsageDir, writeUsageGapDir } from '../src/shadow/write-bar.ts';
import { wrapShadowEngine, type ShadowSink } from '../src/shadow/wrapper.ts';

const DAY = 86_400_000;
const UNDER_OVERRIDE = new Date('2026-12-04T12:00:00Z');
const AFTER_OVERRIDE = new Date('2026-12-10T12:00:00Z');

/** `perDay` qualifying writes on each of the 20 UTC days before `now`, first seen 20 days earlier. */
function history(now: Date, perDay: number, days = 20): { by_day: Record<string, number>; first_seen: string } {
  const by_day: Record<string, number> = {};
  for (let i = 0; i < days; i++) by_day[new Date(now.getTime() - i * DAY).toISOString().slice(0, 10)] = perDay;
  return { by_day, first_seen: new Date(now.getTime() - days * DAY).toISOString() };
}

function doc(comparable: number, qualifying: ShadowStatus['write_comparisons'] extends infer W ? W extends { qualifying_writes?: infer Q } ? Q : never : never): ShadowStatus {
  return { write_comparisons: { state: 'measured', sample_rate: 1, comparable, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, qualifying_writes: qualifying } };
}
const criterion5 = (d: ShadowStatus, now: Date) =>
  evaluateReadiness(d, now, policyInForce(READINESS_POLICY, null, now, { managed: false })).criteria.find(c => c.n === 5)!;

describe('the per-brain write bar', () => {
  test('a 5-day window while the override applies, a 14-day window after it', () => {
    expect(writeBar(history(UNDER_OVERRIDE, 50), 5, UNDER_OVERRIDE)).toMatchObject({ window_days: 5, per_day: 50, bar: 250 });
    expect(writeBar(history(AFTER_OVERRIDE, 50), 14, AFTER_OVERRIDE)).toMatchObject({ window_days: 14, per_day: 50, bar: 700 });
    expect(criterion5(doc(250, history(UNDER_OVERRIDE, 50)), UNDER_OVERRIDE).state).toBe('pass');
    const short = criterion5(doc(249, history(UNDER_OVERRIDE, 50)), UNDER_OVERRIDE);
    expect(short.state).toBe('fail');
    expect(short.detail).toContain('249 of 250 compared writes');
    expect(short.detail).toContain('5-day window');
    expect(short.detail).toContain('50.0 qualifying writes a day');
    const after = criterion5(doc(250, history(AFTER_OVERRIDE, 50)), AFTER_OVERRIDE);
    expect(after.state).toBe('fail');
    expect(after.detail).toContain('250 of 700 compared writes');
    expect(after.detail).toContain('14-day window');
  });

  test('the cap is 1,000 and the floor 100; below the floor the check stays closed', () => {
    expect(writeBar(history(UNDER_OVERRIDE, 500), 5, UNDER_OVERRIDE).bar).toBe(1000);
    expect(writeBar(history(AFTER_OVERRIDE, 500), 14, AFTER_OVERRIDE).bar).toBe(1000);
    expect(writeBar(history(UNDER_OVERRIDE, 5), 5, UNDER_OVERRIDE).bar).toBe(100);
    expect(writeBar({ by_day: {}, first_seen: new Date(UNDER_OVERRIDE.getTime() - 20 * DAY).toISOString() }, 5, UNDER_OVERRIDE).bar).toBe(100);
    expect(criterion5(doc(1000, history(UNDER_OVERRIDE, 500)), UNDER_OVERRIDE).state).toBe('pass');
    expect(criterion5(doc(999, history(UNDER_OVERRIDE, 500)), UNDER_OVERRIDE).state).toBe('fail');
    const floor = criterion5(doc(99, history(UNDER_OVERRIDE, 5)), UNDER_OVERRIDE);
    expect(floor.state).toBe('fail');
    expect(floor.detail).toContain('99 of 100 compared writes');
    expect(criterion5(doc(100, history(UNDER_OVERRIDE, 5)), UNDER_OVERRIDE).state).toBe('pass');
    // Zero unexplained differences, as before.
    const d = doc(1000, history(UNDER_OVERRIDE, 500));
    d.write_comparisons!.unexplained_difference = 1;
    expect(criterion5(d, UNDER_OVERRIDE).state).toBe('fail');
  });

  test('a call history shorter than the window is scaled to writes a day; no history is missing evidence', () => {
    const now = UNDER_OVERRIDE;
    const twoDays = { by_day: { [now.toISOString().slice(0, 10)]: 60, [new Date(now.getTime() - DAY).toISOString().slice(0, 10)]: 40 }, first_seen: new Date(now.getTime() - 2 * DAY).toISOString() };
    expect(writeBar(twoDays, 5, now)).toMatchObject({ covered_days: 2, writes_in_window: 100, per_day: 50, bar: 250 });
    const missing = criterion5({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: 5000, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 } }, now);
    expect(missing.state).toBe('missing');
  });
});

describe('a bar the compared writes do not reach: the reason and the counts', () => {
  /** A 5-day epoch of `perDay` qualifying writes a day. */
  function epoch(perDay: number, compared: number, extra: Partial<NonNullable<ShadowStatus['write_comparisons']>> = {}): ShadowStatus {
    const h = history(UNDER_OVERRIDE, perDay);
    return {
      epoch_started_at: new Date(UNDER_OVERRIDE.getTime() - 5 * DAY).toISOString(),
      write_comparisons: { state: 'measured', sample_rate: 1, comparable: compared, unexplained_difference: 0, uncomparable: 0, capability_missing: 0,
        qualifying_writes: h, ...extra },
    };
  }

  test('pin: a brain with 5,000 of its own writes in the window needs the 1,000 cap', () => {
    const h = history(UNDER_OVERRIDE, 1000);
    expect(writeBar(h, 5, UNDER_OVERRIDE)).toMatchObject({ writes_in_window: 5000, bar: 1000 });
    expect(criterion5(doc(999, h), UNDER_OVERRIDE).state).toBe('fail');
    expect(criterion5(doc(1000, h), UNDER_OVERRIDE).state).toBe('pass');
  });

  test('writes that cannot be compared are named and counted, and the plan says when the bar is reached at this share', () => {
    // 50 a day, 30 a day compared: 150 in 5 days, short of the 250 bar.
    const row = criterion5(epoch(50, 150, { uncomparable: 4, capability_missing: 6 }), UNDER_OVERRIDE);
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('150 of 250 compared writes');
    expect(row.detail).toContain('write_bar_not_reached');
    expect(row.detail).toContain('uncomparable 4');
    expect(row.detail).toContain('capability_missing 6');
    expect(row.detail).toMatch(/reached after about 8\.3 days of shadow/);
  });

  test('a brain none of whose writes can be compared is named unreachable, and never passes', () => {
    const row = criterion5(epoch(50, 0), UNDER_OVERRIDE);
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('write_bar_unreachable');
  });

  test('compared writes the call history does not count are named as missing history, never as none compared', () => {
    // An empty call history (no write-usage file) with 1 compared write: the bar is the floor, and the plan must not say
    // that none of the writes was compared.
    const empty = criterion5({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: 1, unexplained_difference: 0, uncomparable: 0, capability_missing: 1,
      qualifying_writes: { by_day: {}, first_seen: null } } }, UNDER_OVERRIDE);
    expect(empty.state).toBe('fail');
    expect(empty.detail).toContain('1 of 100 compared writes');
    expect(empty.detail).not.toContain('write_bar_unreachable');
    expect(empty.detail).not.toContain('none of the');
    expect(empty.detail).toContain('write_bar_not_reached: 1 write was compared, but the call history counts only 0 qualifying writes of the epoch');
    expect(empty.detail).toContain('the call history is missing writes');
    // A history that counts some writes, but fewer than were compared, says the same and gives no day estimate.
    const short = criterion5(epoch(1, 40), UNDER_OVERRIDE);
    expect(short.detail).toContain('write_bar_not_reached: 40 writes were compared, but the call history counts only 5 qualifying writes of the epoch');
    expect(short.detail).not.toMatch(/reached after about/);
    // Nothing compared stays unreachable.
    expect(criterion5(epoch(50, 0), UNDER_OVERRIDE).detail).toContain('write_bar_unreachable: none of the 250 qualifying writes');
  });
});

describe('qualifying writes are counted from the brain\'s own call counts, sampled-out calls included', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  test('every call of a qualifying write counts, sampled out or not; other operations do not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-bar-'));
    dirs.push(dir);
    const now = new Date('2026-12-04T12:00:00Z');
    appendWriteUsage(dir, { ts: '2026-12-03T10:00:00.000Z', epoch_id: 'e0', ops: { putPage: { offered: 10, sampled_out: 9, shed: 0, skipped_in_transaction: 0, unmirrorable: 0 } } });
    appendWriteUsage(dir, { ts: '2026-12-04T10:00:00.000Z', epoch_id: 'e1', ops: { addLinksBatch: { offered: 3, sampled_out: 3, shed: 0, skipped_in_transaction: 0, unmirrorable: 0 }, putRawData: { offered: 7, sampled_out: 0, shed: 0, skipped_in_transaction: 0, unmirrorable: 0 } } });
    const got = readQualifyingWrites(dir, now)!;
    expect(got.by_day).toEqual({ '2026-12-03': 10, '2026-12-04': 3 });
    expect(got.first_seen).toBe('2026-12-03T10:00:00.000Z');
    expect([...QUALIFYING_WRITE_OPS]).toEqual(['putPage', 'deletePage', 'addLink', 'addLinksBatch', 'removeLink']);
  });

  test('the shadow wrapper notes each qualifying write call, however few reads it mirrors', async () => {
    const noted: string[] = [];
    const stub = { kind: 'pglite', putPage: async () => ({}), addLinksBatch: async () => 1, getPage: async () => null, putRawData: async () => undefined } as unknown as BrainEngine;
    const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => true, noteWrite: (op: string) => { noted.push(op); } };
    const wrapped = wrapShadowEngine(stub, sink, { sampleRate: 0 });
    await wrapped.putPage('a', {} as never);
    await wrapped.putPage('b', {} as never);
    await wrapped.addLinksBatch([] as never);
    await wrapped.getPage('a');
    await (wrapped as unknown as { putRawData: (...a: unknown[]) => Promise<void> }).putRawData('a', 's', {});
    expect(noted).toEqual(['putPage', 'putPage', 'addLinksBatch']);
  });

  test('qualifying writes in the warm reserved-connection transaction reach the meter, sampled or not, while the sink is active', async () => {
    // The warm single-write lane turns read mirroring off for its transaction; the write meter must still count its qualifying calls.
    const tx = { putPage: async () => ({}), addLinksBatch: async () => 1, getPage: async () => null };
    const conn = { transaction: async (cb: (t: unknown) => unknown) => cb(tx) };
    const stub = { kind: 'postgres', withReservedConnection: async (cb: (c: unknown) => unknown) => cb(conn), putPage: async () => ({}) } as unknown as BrainEngine;
    const run = async (sampled: boolean, active: boolean): Promise<{ noted: string[]; compared: string[] }> => {
      const noted: string[] = [];
      const compared: string[] = [];
      const scope = { gate: null, waiters: [], inflight: 0, running: new Set(), note: () => undefined, open: () => 1, drop: () => undefined, beforeCommit: async () => undefined, commit: () => undefined, unsettled: () => undefined };
      const writes = {
        scope: () => scope, settle: async () => undefined, fork: () => writes,
        wrap: (name: string, fn: Function) => (sampled && name !== 'withReservedConnection' ? function sampledWrite(this: unknown, ...a: unknown[]) { compared.push(name); return fn.apply(this, a); } : fn),
      };
      const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => active, noteWrite: (op: string) => { noted.push(op); } };
      const wrapped = wrapShadowEngine(stub, sink, { sampleRate: 0, writes: writes as never });
      await (wrapped as unknown as { withReservedConnection: (cb: (c: any) => unknown) => Promise<unknown> }).withReservedConnection((c) => c.transaction(async (t: BrainEngine) => {
        await t.putPage('a', {} as never);
        await t.addLinksBatch([] as never);
        await t.getPage('a');
      }));
      return { noted, compared };
    };
    expect(await run(true, true)).toEqual({ noted: ['putPage', 'addLinksBatch'], compared: ['putPage', 'addLinksBatch'] });
    expect(await run(false, true)).toEqual({ noted: ['putPage', 'addLinksBatch'], compared: [] });
    // A stopped shadow counts nothing on the lane either.
    expect((await run(false, false)).noted).toEqual([]);
  });
});

describe('syncWriteUsage: the call history is flushed to stable storage before a sample is sent', () => {
  test('flushes a written history, does nothing without one, and throws when the history cannot be flushed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-sync-'));
    try {
      expect(() => syncWriteUsage(dir)).not.toThrow(); // no history yet: nothing to flush
      appendWriteUsage(dir, { ts: new Date().toISOString(), epoch_id: 'e1', ops: { putPage: { offered: 1 } } as never });
      expect(() => syncWriteUsage(dir)).not.toThrow();
      rmSync(writeUsageDir(dir), { recursive: true });
      writeFileSync(writeUsageDir(dir), 'not a directory'); // the history path is no directory: its flush fails, so the send is refused
      expect(() => syncWriteUsage(dir)).toThrow();
      expect(readQualifyingWrites(dir)).toBeNull(); // an unreadable history is missing evidence, never zero calls
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a gap marker: counts a process could not append hold the history missing, never too low', () => {
  const day = (d: string) => new Date(`${d}T12:00:00Z`);
  test('a marker inside the window makes the history missing until its owner clears it; one older than the window is ignored', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-gap-'));
    try {
      appendWriteUsage(dir, { ts: '2026-12-01T01:00:00.000Z', epoch_id: 'e1', ops: { putPage: { offered: 100 } } as never });
      expect(readQualifyingWrites(dir, day('2026-12-01'))).not.toBeNull();
      markWriteUsageGap(dir, 'p1', day('2026-12-01'));
      expect(readdirSync(writeUsageGapDir(dir))).toEqual(['p1.json']); // written whole: no temp file left
      expect(readQualifyingWrites(dir, day('2026-12-01'))).toBeNull(); // the lost counts could raise the bar: no evidence
      expect(readQualifyingWrites(dir, day('2026-12-14'))).toBeNull(); // still inside the 14-day window
      expect(readQualifyingWrites(dir, day('2026-12-15'))).not.toBeNull(); // the window has moved past it
      clearWriteUsageGap(dir, 'p1');
      expect(readQualifyingWrites(dir, day('2026-12-01'))?.by_day).toEqual({ '2026-12-01': 100 });
      expect(() => clearWriteUsageGap(dir, 'p1')).not.toThrow(); // nothing left to clear
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('an unreadable marker is a gap; a missing shadow directory gets no marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-gap-'));
    try {
      mkdirSync(writeUsageGapDir(dir), { recursive: true });
      writeFileSync(join(writeUsageGapDir(dir), 'p2.json'), 'not json');
      expect(readQualifyingWrites(dir, day('2026-12-01'))).toBeNull();
      const gone = join(dir, 'deleted-shadow');
      markWriteUsageGap(gone, 'p3'); // after `stop --delete`: never recreates the shadow directory
      expect(existsSync(gone)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('compared writes the call history cannot hold: a deleted history is missing evidence, never a bar of 100', () => {
  const now = new Date('2026-12-04T12:00:00Z');
  test('a missing or recreated history folder with more compared writes than it counts makes criterion 5 missing, never a pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-missing-'));
    try {
      // No folder and nothing compared: a quiet brain, zero writes (the floor applies).
      expect(readQualifyingWrites(dir, now, 0)).toEqual({ by_day: {}, first_seen: null });
      // No folder but 150 writes compared: every compared write was counted before its sample was sent, so the history is gone.
      expect(readQualifyingWrites(dir, now, 150)).toBeNull();
      expect(criterion5(doc(150, readQualifyingWrites(dir, now, 150)), now).state).toBe('missing');
      // The folder was deleted and a later write made it again: 1 call counted, 150 compared. Still missing, never bar 100.
      appendWriteUsage(dir, { ts: now.toISOString(), epoch_id: 'e1', ops: { putPage: { offered: 1 } } as never });
      expect(readQualifyingWrites(dir, now, 150)).toBeNull();
      expect(criterion5(doc(150, readQualifyingWrites(dir, now, 150)), now).state).toBe('missing');
      // Calls older than the window still count toward what the history holds: a long epoch is not held missing.
      appendWriteUsage(dir, { ts: '2026-11-01T12:00:00.000Z', epoch_id: 'e1', ops: { addLink: { offered: 149 } } as never });
      expect(readQualifyingWrites(dir, now, 150)).toEqual({ by_day: { '2026-12-04': 1 }, first_seen: '2026-11-01T12:00:00.000Z' });
      // Non-qualifying calls never make up for missing qualifying ones.
      appendWriteUsage(dir, { ts: now.toISOString(), epoch_id: 'e1', ops: { addTag: { offered: 500 } } as never });
      expect(readQualifyingWrites(dir, now, 151)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a lost day file inside the window: missing evidence, never a lower bar', () => {
  const now = new Date('2026-12-10T12:00:00Z'); // after the override: the 14-day window
  const put = (n: number) => ({ putPage: { offered: n, sampled_out: n, shed: 0, skipped_in_transaction: 0, unmirrorable: 0 } });
  /** Appends `n` qualifying calls on `day` and flushes them the way the serving process does after each call (attach.ts). */
  const write = (dir: string, day: string, n: number, epoch: string) => {
    const at = new Date(`${day}T13:00:00.000Z`);
    appendWriteUsage(dir, { ts: at.toISOString(), epoch_id: epoch, ops: put(n) });
    syncWriteUsage(dir, at);
  };
  test('deleting one day file inside 14 days keeps criterion 5 closed even when older days hold more calls than were compared', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    try {
      write(dir, '2026-11-20', 200, 'e-old'); // an older epoch, outside the window: 200 calls
      write(dir, '2026-12-05', 1800, 'e1');
      write(dir, '2026-12-09', 100, 'e1');
      // 200 compared against 1,900 calls in the window: the bar is 1,000 (capped), so criterion 5 fails.
      expect(criterion5(doc(200, readQualifyingWrites(dir, now, 200)), now).state).toBe('fail');
      rmSync(join(writeUsageDir(dir), '2026-12-05.jsonl'));
      // The 300 calls left still cover the 200 compared, but the lost day would have raised the bar: no evidence.
      expect(readQualifyingWrites(dir, now, 200)).toBeNull();
      expect(criterion5(doc(200, readQualifyingWrites(dir, now, 200)), now).state).toBe('missing');
      // Once the lost day is older than the window, the history is read again.
      expect(readQualifyingWrites(dir, new Date('2026-12-19T12:00:00Z'), 200)).not.toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a day file emptied in place is lost too; a history from before day records keeps its old reading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    try {
      write(dir, '2026-12-08', 150, 'e1');
      write(dir, '2026-12-09', 100, 'e1');
      writeFileSync(join(writeUsageDir(dir), '2026-12-08.jsonl'), '');
      expect(readQualifyingWrites(dir, now, 50)).toBeNull();
      // Today and yesterday may hold an append whose flush has not run yet: read as they are.
      const old = mkdtempSync(join(tmpdir(), 'gbrain-write-old-'));
      try {
        appendWriteUsage(old, { ts: '2026-12-09T13:00:00.000Z', epoch_id: 'e1', ops: put(40) });
        expect(readQualifyingWrites(old, now, 40)?.by_day).toEqual({ '2026-12-09': 40 });
      } finally { rmSync(old, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const record = (dir: string, day: string) => readFileSync(join(dir, 'write-usage-days', day), 'utf8').trim();

  test('one ordinary write after a busy day file is lost does not hide the loss: the day stays lost', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    const late = new Date('2026-12-10T20:00:00Z');
    try {
      write(dir, '2026-11-20', 200, 'e-old'); // outside the window
      write(dir, '2026-12-10', 1800, 'e1');
      expect(criterion5(doc(200, readQualifyingWrites(dir, late, 200)), late).state).toBe('fail'); // bar 1,000
      rmSync(join(writeUsageDir(dir), '2026-12-10.jsonl'));
      write(dir, '2026-12-10', 1, 'e1'); // the next call writes the day file again, with one line
      expect(record(dir, '2026-12-10')).toBe('lost');
      expect(readQualifyingWrites(dir, late, 200)).toBeNull();
      expect(criterion5(doc(200, readQualifyingWrites(dir, late, 200)), late).state).toBe('missing');
      // Cut short in place, then written again: lost too.
      write(dir, '2026-12-09', 900, 'e1');
      writeFileSync(join(writeUsageDir(dir), '2026-12-09.jsonl'), '');
      write(dir, '2026-12-09', 1, 'e1');
      expect(record(dir, '2026-12-09')).toBe('lost');
      // Many single calls: the record trails the file by under an eighth, and a deletion still reads lost.
      for (let i = 0; i < 60; i++) write(dir, '2026-12-08', 1, 'e1');
      const size = statSync(join(writeUsageDir(dir), '2026-12-08.jsonl')).size;
      expect(Number(record(dir, '2026-12-08'))).toBeGreaterThan(size * 7 / 8);
      rmSync(join(writeUsageDir(dir), '2026-12-08.jsonl'));
      write(dir, '2026-12-08', 1, 'e1');
      expect(record(dir, '2026-12-08')).toBe('lost');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a day whose record could not be written is recorded by a later flush on another day, and is missing evidence until then', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    try {
      write(dir, '2026-11-20', 200, 'e-old');
      appendWriteUsage(dir, { ts: '2026-12-05T13:00:00.000Z', epoch_id: 'e1', ops: put(1800) }); // its flush failed
      expect(readQualifyingWrites(dir, now, 200)).toBeNull(); // a day before yesterday with no record
      write(dir, '2026-12-09', 100, 'e1'); // a later call, four days on
      expect(Number(record(dir, '2026-12-05'))).toBeGreaterThan(0);
      expect(readQualifyingWrites(dir, now, 200)).not.toBeNull();
      rmSync(join(writeUsageDir(dir), '2026-12-05.jsonl'));
      expect(readQualifyingWrites(dir, now, 200)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a restore without the day records, and without a busy day file, is missing evidence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    try {
      write(dir, '2026-11-20', 200, 'e-old');
      write(dir, '2026-12-05', 1800, 'e1');
      write(dir, '2026-12-07', 100, 'e1');
      rmSync(join(dir, 'write-usage-days'), { recursive: true });
      rmSync(join(writeUsageDir(dir), '2026-12-05.jsonl'));
      expect(readQualifyingWrites(dir, now, 200)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a record whose flush failed is flushed on the retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    const durable = await import('../src/core/fs-durable.ts');
    const original = durable.flushFile;
    const recordFlushes: string[] = [];
    let failed = false;
    const spy = spyOn(durable, 'flushFile').mockImplementation((path: string) => {
      if (path.includes('write-usage-days')) {
        recordFlushes.push(path);
        if (!failed) { failed = true; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
      }
      return original(path);
    });
    try {
      appendWriteUsage(dir, { ts: '2026-12-10T10:00:00.000Z', epoch_id: 'e1', ops: put(5) });
      expect(() => syncWriteUsage(dir, now)).toThrow('EIO');
      expect(failed).toBe(true);
      syncWriteUsage(dir, now);
      expect(recordFlushes).toHaveLength(2);
    } finally { spy.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('a record dated after the evaluated day is outside the window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-lost-day-'));
    try {
      write(dir, '2026-12-09', 100, 'e1');
      write(dir, '2026-12-21', 5, 'e1'); // a clock that ran ahead, then was corrected
      rmSync(join(writeUsageDir(dir), '2026-12-21.jsonl'));
      expect(readQualifyingWrites(dir, now, 100)).not.toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
