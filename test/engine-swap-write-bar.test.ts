/**
 * Criterion 5's per-brain write bar (the maintainer's ruling of 2026-11-25 ~3:45 PM PST, Slack C0CJDTJG5PE thread
 * 1795647713.176099, message 1795649537.562269, ask D = D1): bar = min(1000, max(100, window_days x W)), where
 * window_days is the shadow minimum in force (the shipped override, ruling B1, gives 2 days until 2026-12-14 08:00 UTC,
 * then 14; the bar mechanics below run under a 5-day test override that ends 2026-12-09 08:00 UTC, the A1 shape)
 * and W is the brain's own qualifying writes per day, from its per-operation call counts with sampled-out calls included.
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 5 of the swap readiness verdict and the numbers the swap
 * report shows for it. (2) Fails when the window does not follow the policy in force, when the cap or the floor is not
 * applied, when a short call history is not scaled to a per-day rate, when sampled-out or non-qualifying calls are
 * miscounted, when missing history passes, or when the report does not name the bar, the window, how W was computed
 * and the compared count; when a write in the warm single-write transaction (a reserved connection's transaction) is
 * not counted, with or without a write sampler; and when call counts an earlier counter wrote (no `meter` marker) feed
 * W or let criterion 5 pass. (3) The readiness test pins the other criteria; nothing else computes this bar. (4) No seam:
 * the real evaluator, policy, write-usage files in a temp directory and the real shadow wrapper over a stub engine.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { policyInForce, READINESS_POLICY, type ReadinessPolicy } from '../src/core/engine-swap/policy.ts';
import { evaluateReadiness, SAMPLED_WRITES_DETAIL, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { appendWriteUsage, QUALIFYING_WRITE_OPS, readQualifyingWrites, WRITE_METER, writeBar, writeUsageDir } from '../src/shadow/write-bar.ts';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
import { PILOT_WRITES } from '../src/shadow/write-compare.ts';
import { wrapShadowEngine, type ShadowSink } from '../src/shadow/wrapper.ts';

const DAY = 86_400_000;
const UNDER_OVERRIDE = new Date('2026-12-04T12:00:00Z');
const AFTER_OVERRIDE = new Date('2026-12-15T12:00:00Z');
/** The shadow minimum in force while the shipped override applies (master's B1 ruling: 2 days until the end of Dec 13 PST). */
const OVERRIDE_DAYS = 2;
const inForce = (now: Date) => policyInForce(READINESS_POLICY, null, now, { managed: false });

/** `perDay` qualifying writes on each of the 20 UTC days before `now`, first seen 20 days earlier. */
function history(now: Date, perDay: number, days = 20): { by_day: Record<string, number>; first_seen: string } {
  const by_day: Record<string, number> = {};
  for (let i = 0; i < days; i++) by_day[new Date(now.getTime() - i * DAY).toISOString().slice(0, 10)] = perDay;
  return { by_day, first_seen: new Date(now.getTime() - days * DAY).toISOString() };
}

function doc(comparable: number, qualifying: ShadowStatus['write_comparisons'] extends infer W ? W extends { qualifying_writes?: infer Q } ? Q : never : never): ShadowStatus {
  return { write_comparisons: { state: 'measured', sample_rate: 1, comparable, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, qualifying_writes: qualifying } };
}
/**
 * The bar mechanics are pinned under a 5-day override that ends 2026-12-09 08:00 UTC, so their numbers do not move with
 * the shipped value; the shipped override (ruling B1) has its own test below.
 */
const FIVE_DAY_POLICY: ReadinessPolicy = {
  ...READINESS_POLICY,
  overrides: [{ ...READINESS_POLICY.overrides![0]!, shadow_min: { kind: 'days', days: 5 }, expires: '2026-12-09T08:00:00.000Z' }],
};
const criterionFor = (policy: ReadinessPolicy) => (d: ShadowStatus, now: Date) =>
  evaluateReadiness(d, now, policyInForce(policy, null, now, { managed: false })).criteria.find(c => c.n === 5)!;
const criterion5 = criterionFor(FIVE_DAY_POLICY);

describe('the per-brain write bar', () => {
  test('the shipped override (ruling B1) sets a 2-day window until the end of Dec 13 PST, and 14 days after it', () => {
    const shipped = criterionFor(READINESS_POLICY);
    expect(shipped(doc(200, history(UNDER_OVERRIDE, 100)), UNDER_OVERRIDE).state).toBe('pass');
    const short = shipped(doc(199, history(UNDER_OVERRIDE, 100)), UNDER_OVERRIDE);
    expect(short.state).toBe('fail');
    expect(short.detail).toContain('199 of 200 compared writes');
    expect(short.detail).toContain('2-day window');
    const lastInstant = new Date(Date.parse('2026-12-14T08:00:00.000Z') - 1);
    expect(shipped(doc(199, history(lastInstant, 100)), lastInstant).detail).toContain('2-day window');
    const after = new Date('2026-12-14T08:00:00.000Z');
    const late = shipped(doc(200, history(after, 100)), after);
    expect(late.state).toBe('fail');
    expect(late.detail).toContain('200 of 1000 compared writes');
    expect(late.detail).toContain('14-day window');
  });

  test('a 5-day window while the override applies, a 14-day window after it', () => {
    expect(writeBar(history(UNDER_OVERRIDE, 50), 5, UNDER_OVERRIDE)).toMatchObject({ window_days: 5, per_day: 50, bar: 250 });
    expect(writeBar(history(AFTER_OVERRIDE, 50), 14, AFTER_OVERRIDE)).toMatchObject({ window_days: 14, per_day: 50, bar: 700 });
    expect(criterion5(doc(250, history(UNDER_OVERRIDE, 125)), UNDER_OVERRIDE).state).toBe('pass');
    const short = criterion5(doc(249, history(UNDER_OVERRIDE, 125)), UNDER_OVERRIDE);
    expect(short.state).toBe('fail');
    expect(short.detail).toContain('249 of 250 compared writes');
    expect(short.detail).toContain('2-day window');
    expect(short.detail).toContain('125.0 qualifying writes a day');
    const after = criterion5(doc(250, history(AFTER_OVERRIDE, 50)), AFTER_OVERRIDE);
    expect(after.state).toBe('fail');
    expect(after.detail).toContain('250 of 700 compared writes');
    expect(after.detail).toContain('14-day window');
  });

  test('the cap is 1,000 and the floor 100; below the floor the check stays closed', () => {
    expect(writeBar(history(UNDER_OVERRIDE, 500), OVERRIDE_DAYS, UNDER_OVERRIDE).bar).toBe(1000);
    expect(writeBar(history(AFTER_OVERRIDE, 500), 14, AFTER_OVERRIDE).bar).toBe(1000);
    expect(writeBar(history(UNDER_OVERRIDE, 5), OVERRIDE_DAYS, UNDER_OVERRIDE).bar).toBe(100);
    expect(writeBar({ by_day: {}, first_seen: new Date(UNDER_OVERRIDE.getTime() - 20 * DAY).toISOString() }, OVERRIDE_DAYS, UNDER_OVERRIDE).bar).toBe(100);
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
  /** A 2-day epoch of `perDay` qualifying writes, `inTx` of them each day inside a transaction (never comparable). */
  function epoch(perDay: number, inTx: number, compared: number, extra: Partial<NonNullable<ShadowStatus['write_comparisons']>> = {}): ShadowStatus {
    const h = history(UNDER_OVERRIDE, perDay);
    const in_transaction_by_day = Object.fromEntries(Object.keys(h.by_day).map(d => [d, inTx]));
    return {
      epoch_started_at: new Date(UNDER_OVERRIDE.getTime() - OVERRIDE_DAYS * DAY).toISOString(),
      write_comparisons: { state: 'measured', sample_rate: 1, comparable: compared, unexplained_difference: 0, uncomparable: 0, capability_missing: 0,
        qualifying_writes: { ...h, in_transaction_by_day }, ...extra },
    };
  }

  test('pin: a brain with 2,000 of its own writes in the window needs the 1,000 cap', () => {
    const h = history(UNDER_OVERRIDE, 1000);
    expect(writeBar(h, OVERRIDE_DAYS, UNDER_OVERRIDE)).toMatchObject({ writes_in_window: 2000, bar: 1000 });
    expect(criterion5(doc(999, h), UNDER_OVERRIDE).state).toBe('fail');
    expect(criterion5(doc(1000, h), UNDER_OVERRIDE).state).toBe('pass');
  });

  test('writes that cannot be compared are named and counted, and the plan says when the bar is reached at this share', () => {
    // 125 a day, 50 of them inside a transaction: 75 a day can be compared, so 150 in 2 days, short of the 250 bar.
    const row = criterion5(epoch(125, 50, 150, { uncomparable: 4, capability_missing: 6 }), UNDER_OVERRIDE);
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('150 of 250 compared writes');
    expect(row.detail).toContain('write_bar_not_reached');
    expect(row.detail).toContain('in a transaction 100');
    expect(row.detail).toContain('uncomparable 4');
    expect(row.detail).toContain('capability_missing 6');
    expect(row.detail).toMatch(/reached after about 3\.3 days of shadow/);
  });

  test('a brain none of whose writes can be compared is named unreachable, and never passes', () => {
    const row = criterion5(epoch(125, 125, 0), UNDER_OVERRIDE);
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('write_bar_unreachable');
    expect(row.detail).toContain('in a transaction 250');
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
    const short = criterion5(epoch(1, 0, 40), UNDER_OVERRIDE);
    expect(short.detail).toContain('write_bar_not_reached: 40 writes were compared, but the call history counts only 2 qualifying writes of the epoch');
    expect(short.detail).not.toMatch(/reached after about/);
    // Nothing compared stays unreachable.
    expect(criterion5(epoch(125, 125, 0), UNDER_OVERRIDE).detail).toContain('write_bar_unreachable: none of the 250 qualifying writes');
  });

  test('a call inside a transaction is counted in W and as in a transaction', async () => {
    const noted: Array<[string, string]> = [];
    const tx = { kind: 'pglite', putPage: async () => ({}) } as unknown as BrainEngine;
    const stub = { kind: 'pglite', putPage: async () => ({}), transaction: async (fn: (t: BrainEngine) => Promise<unknown>) => fn(tx) } as unknown as BrainEngine;
    const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => true, noteWrite: (op: string, inTx?: boolean) => { noted.push([op, inTx ? 'tx' : 'out']); } };
    const wrapped = wrapShadowEngine(stub, sink, { sampleRate: 0 });
    await wrapped.putPage('a', {} as never);
    await wrapped.transaction(async (t) => { await t.putPage('b', {} as never); });
    expect(noted).toEqual([['putPage', 'out'], ['putPage', 'tx']]);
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
    expect(got.in_transaction_by_day).toEqual({});
    expect(got.first_seen).toBe('2026-12-03T10:00:00.000Z');
    expect([...QUALIFYING_WRITE_OPS]).toEqual([
      'putPage', 'deletePage', 'addLink', 'addLinksBatch', 'removeLink',
      'refreshPageBody', 'setEmotionalWeightBatch', 'removeLinksByPagesAndSource',
      'markPagesExtractedBatch', 'markPagesAttendanceBlocked', 'setPageEmbeddingSignature',
    ]);
    // W counts exactly the writes criterion 5 compares.
    expect([...QUALIFYING_WRITE_OPS]).toEqual([...PILOT_WRITES]);
    expect(WRITE_METER).toBe(3);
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
  test('the shadow wrapper notes the six compared writes the meter-2 counter missed', async () => {
    const noted: string[] = [];
    const six = ['refreshPageBody', 'setEmotionalWeightBatch', 'removeLinksByPagesAndSource', 'markPagesExtractedBatch', 'markPagesAttendanceBlocked', 'setPageEmbeddingSignature'];
    const stub = Object.fromEntries([['kind', 'pglite'], ...six.map((op) => [op, async () => 0])]) as unknown as BrainEngine;
    const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => true, noteWrite: (op: string) => { noted.push(op); } };
    const wrapped = wrapShadowEngine(stub, sink, { sampleRate: 0 }) as unknown as Record<string, () => Promise<unknown>>;
    for (const op of six) await wrapped[op]!();
    expect(noted).toEqual(six);
  });
});

describe('the warm single-write transaction counts its writes on the meter', () => {
  /** A stub engine whose reserved connection lends a transaction, as the persistence consumer's warm lane uses it. */
  function laneStub(log: string[]) {
    const tx: Record<string, unknown> = {
      kind: 'postgres',
      putPage: async () => { log.push('putPage'); return {}; },
      deletePage: async () => { log.push('deletePage'); },
      executeRaw: async () => { log.push('executeRaw'); return []; },
    };
    tx.transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
    const conn = { executeRaw: async () => [], transaction: async (fn: (t: unknown) => Promise<unknown>, ..._rest: unknown[]) => fn(tx) };
    return { kind: 'postgres', putPage: async () => ({}), withReservedConnection: async (cb: (c: unknown) => Promise<unknown>) => cb(conn) } as unknown as BrainEngine;
  }
  type Lane = { transaction: (fn: (t: BrainEngine) => Promise<unknown>) => Promise<unknown> };
  const inLane = (engine: BrainEngine, body: (t: BrainEngine) => Promise<unknown>) =>
    (engine as unknown as { withReservedConnection: (cb: (c: Lane) => Promise<unknown>) => Promise<unknown> }).withReservedConnection((c) => c.transaction(body));
  const sinkFor = (noted: string[], on = { active: true }): ShadowSink =>
    ({ counters: {} as never, offer: () => undefined, active: () => on.active, noteWrite: (op: string) => { noted.push(op); } });

  for (const [label, writes] of [
    ['with a write sampler, every write sampled out', () => createWriteSampler({ rate: 0, send: () => true, active: () => true })],
    ['with a write sampler, every write selected for sampling', () => createWriteSampler({ rate: 1, send: () => true, active: () => true })],
    ['with no write sampler (a brain not seeded yet)', () => undefined],
  ] as const) {
    test(`${label}: each qualifying write is counted, raw SQL is not`, async () => {
      const noted: string[] = []; const log: string[] = [];
      const wrapped = wrapShadowEngine(laneStub(log), sinkFor(noted), { sampleRate: 0, writes: writes() });
      await inLane(wrapped, async (t) => { await t.putPage('a', {} as never); await t.deletePage('b'); await t.executeRaw('SELECT 1'); });
      expect(log.filter(op => op !== 'executeRaw')).toEqual(['putPage', 'deletePage']); // a selected write's preimage read also runs raw SQL
      expect(log).toContain('executeRaw');
      expect(noted).toEqual(['putPage', 'deletePage']);
    });
  }

  test('a savepoint inside the warm transaction counts its calls, also the ones a caught rollback undid', async () => {
    const noted: string[] = [];
    const wrapped = wrapShadowEngine(laneStub([]), sinkFor(noted), { sampleRate: 0 });
    await inLane(wrapped, async (t) => {
      await t.transaction(async (inner) => { await inner.putPage('kept', {} as never); });
      await t.transaction(async (inner) => { await inner.putPage('undone', {} as never); throw new Error('rolled back'); }).catch(() => undefined);
      await t.putPage('outer', {} as never);
    });
    expect(noted).toEqual(['putPage', 'putPage', 'putPage']);
  });

  test('a shadow stopped while the reservation is held counts nothing after the stop', async () => {
    const noted: string[] = []; const on = { active: true };
    const wrapped = wrapShadowEngine(laneStub([]), sinkFor(noted, on), { sampleRate: 0 });
    await inLane(wrapped, async (t) => { await t.putPage('before', {} as never); on.active = false; await t.putPage('after', {} as never); });
    expect(noted).toEqual(['putPage']);
  });

  test('a write meter that throws never fails the write', async () => {
    const log: string[] = [];
    const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => true, noteWrite: () => { throw new Error('meter broke'); } };
    const wrapped = wrapShadowEngine(laneStub(log), sink, { sampleRate: 0 });
    expect(await inLane(wrapped, async (t) => t.putPage('a', {} as never))).toEqual({});
    expect(log).toEqual(['putPage']);
  });

  test('a class sink counts on itself, with its own receiver, inside the warm transaction too', async () => {
    class CountingSink implements ShadowSink {
      readonly counters = {} as never;
      count = 0;
      offer(): void { /* reads are not the subject here */ }
      active(): boolean { return true; }
      noteWrite(): void { this.count++; }
    }
    const sink = new CountingSink();
    const wrapped = wrapShadowEngine(laneStub([]), sink, { sampleRate: 0 });
    await wrapped.putPage('direct', {} as never);
    await inLane(wrapped, async (t) => { await t.putPage('warm', {} as never); });
    expect(sink.count).toBe(2);
  });

  test('a frozen sink still counts inside the warm transaction, and the write runs', async () => {
    const noted: string[] = []; const log: string[] = [];
    const wrapped = wrapShadowEngine(laneStub(log), Object.freeze(sinkFor(noted)), { sampleRate: 0 });
    expect(await inLane(wrapped, async (t) => t.putPage('a', {} as never))).toEqual({});
    expect(log).toEqual(['putPage']);
    expect(noted).toEqual(['putPage']);
  });

  test('a sink that does not count writes leaves the reserved connection unwrapped', async () => {
    const conn = { transaction: async () => undefined };
    const stub = { kind: 'postgres', withReservedConnection: async (cb: (c: unknown) => unknown) => cb(conn) } as unknown as BrainEngine;
    const sink: ShadowSink = { counters: {} as never, offer: () => undefined, active: () => true };
    let seen: unknown;
    await (wrapShadowEngine(stub, sink, { sampleRate: 0 }) as unknown as { withReservedConnection: (cb: (c: unknown) => unknown) => Promise<unknown> }).withReservedConnection((c) => { seen = c; });
    expect(seen).toBe(conn);
  });
});

describe('call counts an earlier counter wrote never feed the bar', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const NOW = new Date('2026-12-10T12:00:00Z');
  const ops = (offered: number) => ({ putPage: { offered, sampled_out: offered, shed: 0, skipped_in_transaction: 0, unmirrorable: 0 } });
  const fresh = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-write-meter-')); dirs.push(d); return d; };
  /** Appends a line the way the earlier counter did: no `meter` marker. */
  const unmarked = (dir: string, ts: string, offered: number): void => {
    mkdirSync(writeUsageDir(dir), { recursive: true });
    appendFileSync(join(writeUsageDir(dir), `${ts.slice(0, 10)}.jsonl`), JSON.stringify({ ts, epoch_id: 'e0', ops: ops(offered) }) + '\n');
  };
  const daysAgo = (n: number, hour = 10): string => new Date(Date.UTC(2026, 11, 10 - n, hour)).toISOString();
  const status = (history: NonNullable<ReturnType<typeof readQualifyingWrites>>, comparable: number): ShadowStatus =>
    ({ write_comparisons: { state: 'measured', sample_rate: 1, comparable, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, qualifying_writes: history } });

  test('each line this counter appends is marked', () => {
    const dir = fresh();
    appendWriteUsage(dir, { ts: daysAgo(0), epoch_id: 'e1', ops: ops(3) });
    const [line] = readFileSync(join(writeUsageDir(dir), `${daysAgo(0).slice(0, 10)}.jsonl`), 'utf8').trim().split('\n');
    expect(JSON.parse(line!)).toMatchObject({ meter: WRITE_METER, epoch_id: 'e1' });
  });

  test('unmarked lines before the first marked line stay out of W, which is scaled from the first marked line; they only set a minimum', () => {
    const dir = fresh();
    for (let n = 12; n >= 4; n--) unmarked(dir, daysAgo(n), 2); // the earlier counter's undercount
    for (let n = 3; n >= 0; n--) appendWriteUsage(dir, { ts: daysAgo(n), epoch_id: 'e1', ops: ops(60) });
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.first_seen).toBe(daysAgo(3));
    expect(Object.values(h.by_day).reduce((a, b) => a + b, 0)).toBe(240);
    expect(h.unmarked_by_day).toEqual({});
    expect(Object.values(h.earlier_by_day!).reduce((a, b) => a + b, 0)).toBe(18);
    const bar = writeBar(h, 14, NOW);
    expect(bar).toMatchObject({ writes_in_window: 240, covered_days: 4, per_day: 60, bar: 840, known_in_window: 258, unmarked_in_window: 0 });
    // Without the marker rule the 9 low days would have scaled W to 258 / 13 a day: a bar of 278, about a third.
    expect(criterion5(status(h, 840), NOW).state).toBe('pass');
  });

  test('the reviewer case: 999 writes the earlier counter knew in the window, then 1 marked write, keep the bar at 999 or more', () => {
    const dir = fresh();
    for (let n = 9; n >= 1; n--) unmarked(dir, daysAgo(n), 111); // 999 known qualifying writes, before the first marked line
    appendWriteUsage(dir, { ts: daysAgo(0, 9), epoch_id: 'e1', ops: ops(1) });
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.first_seen).toBe(daysAgo(0, 9));
    const bar = writeBar(h, 14, NOW);
    expect(bar.bar).toBeGreaterThanOrEqual(999); // A1 alone gave the 100 floor
    expect(bar.bar).toBeLessThanOrEqual(1000);
    expect(criterion5(status(h, 100), NOW).state).toBe('fail');
    expect(criterion5(status(h, 1000), NOW).state).toBe('pass');
  });

  test('known calls are scaled over the whole call history, as before the marker: 199 earlier calls yesterday and 1 marked call today keep the 1,000 cap', () => {
    const dir = fresh();
    unmarked(dir, daysAgo(1), 199);
    appendWriteUsage(dir, { ts: daysAgo(0, 9), epoch_id: 'e1', ops: ops(1) });
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.earliest_seen).toBe(daysAgo(1));
    const bar = writeBar(h, 14, NOW);
    expect(bar).toMatchObject({ known_in_window: 200, bar: 1000 }); // 200 calls over 2 days of history, 14-day window: the cap, as the counter before the marker computed it
    expect(criterion5(status(h, 200), NOW).state).toBe('fail');
    expect(criterion5(status(h, 1000), NOW).state).toBe('pass');
  });

  test('a marked line older than the window still sets first_seen, and its counts stay out of W', () => {
    const dir = fresh();
    appendWriteUsage(dir, { ts: daysAgo(30), epoch_id: 'e0', ops: ops(500) });
    unmarked(dir, daysAgo(20), 9); // older than the window and after the first marked line: out of the window, so not counted
    appendWriteUsage(dir, { ts: daysAgo(1), epoch_id: 'e1', ops: ops(7) });
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.first_seen).toBe(daysAgo(30));
    expect(h.by_day).toEqual({ [daysAgo(1).slice(0, 10)]: 7 });
    expect(h.unmarked_by_day).toEqual({});
    expect(writeBar(h, 14, NOW)).toMatchObject({ covered_days: 14, writes_in_window: 7 });
  });

  test('a line the meter-2 counter wrote reads as unmarked and leaves criterion 5 closed: that counter missed six of the compared writes', () => {
    const dir = fresh();
    for (let n = 6; n >= 0; n--) appendWriteUsage(dir, { ts: daysAgo(n), epoch_id: 'e1', ops: ops(100) });
    // An older process still serving: its counter counted putPage, deletePage, addLink, addLinksBatch and removeLink only.
    mkdirSync(writeUsageDir(dir), { recursive: true });
    appendFileSync(join(writeUsageDir(dir), `${daysAgo(2).slice(0, 10)}.jsonl`), JSON.stringify({ ts: daysAgo(2, 11), epoch_id: 'e1', meter: 2, ops: ops(1) }) + '\n');
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.unmarked_by_day).toEqual({ [daysAgo(2).slice(0, 10)]: 1 });
    expect(Object.values(h.by_day).reduce((a, b) => a + b, 0)).toBe(700);
    const row = criterion5(status(h, 1000), NOW);
    expect(row.state).toBe('missing');
    expect(row.detail).toContain('earlier gbrain write counter');
  });

  test('an unmarked line after a marked one holds criterion 5 missing until it leaves the window', () => {
    const dir = fresh();
    for (let n = 6; n >= 0; n--) appendWriteUsage(dir, { ts: daysAgo(n), epoch_id: 'e1', ops: ops(100) });
    unmarked(dir, daysAgo(2, 11), 1); // an older process on the same brain still counts the old way
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.unmarked_by_day).toEqual({ [daysAgo(2).slice(0, 10)]: 1 });
    const row = criterion5(status(h, 1000), NOW);
    expect(row.state).toBe('missing');
    expect(row.detail).toContain('earlier gbrain write counter');
    // 13 days later the line is out of the 14-day window: the check opens on the marked counts alone.
    const later = new Date(NOW.getTime() + 13 * DAY);
    for (let n = 1; n <= 13; n++) appendWriteUsage(dir, { ts: new Date(NOW.getTime() + n * DAY).toISOString(), epoch_id: 'e1', ops: ops(100) });
    const h2 = readQualifyingWrites(dir, later)!;
    expect(writeBar(h2, 14, later).unmarked_in_window).toBe(0);
    expect(criterion5(status(h2, 1000), later).state).toBe('pass');
  });

  describe('a process of the earlier build that writes only in the warm transaction leaves no line, but the writer evidence sees it', () => {
    const withOld = (history: NonNullable<ReturnType<typeof readQualifyingWrites>>, comparable: number, oldSeen: string | null): ShadowStatus =>
      ({ ...status(history, comparable), eligibility: { old_counter_last_seen: oldSeen } });
    const sparse = (): NonNullable<ReturnType<typeof readQualifyingWrites>> => {
      const dir = fresh();
      for (let n = 3; n >= 0; n--) appendWriteUsage(dir, { ts: daysAgo(n), epoch_id: 'e1', ops: ops(3) }); // the restarted process's few counted writes
      return readQualifyingWrites(dir, NOW)!;
    };

    test('seen writing after the first marked line: missing, although no unmarked line exists and the low bar is met', () => {
      const h = sparse();
      expect(writeBar(h, 14, NOW)).toMatchObject({ bar: 100, unmarked_in_window: 0 });
      expect(criterion5(withOld(h, 100, null), NOW).state).toBe('pass'); // what the line check alone allows
      const row = criterion5(withOld(h, 100, daysAgo(1, 9)), NOW);
      expect(row.state).toBe('missing');
      expect(row.detail).toContain('earlier build');
      expect(row.detail).toContain('restart every gbrain process');
    });

    test('seen only before the first marked line (the processes this version replaced): no effect', () => {
      expect(criterion5(withOld(sparse(), 100, daysAgo(3, 9)), NOW).state).toBe('pass');
    });

    test('seen up to one observation refresh (10 minutes) before the first marked line: missing, since its last writes may follow that time', () => {
      const h = sparse();
      const before = (min: number): string => new Date(Date.parse(h.first_seen!) - min * 60_000).toISOString();
      expect(criterion5(withOld(h, 100, before(5)), NOW).state).toBe('missing'); // last_seen refreshes at most every 10 minutes
      expect(criterion5(withOld(h, 100, before(11)), NOW).state).toBe('pass'); // outside the refresh: the process this version replaced
    });

    test('seen while no process of this version has counted a write: missing, never the floor', () => {
      const h = readQualifyingWrites(fresh(), NOW)!;
      expect(h.first_seen).toBeNull();
      expect(criterion5(withOld(h, 5000, daysAgo(0, 9)), NOW).state).toBe('missing');
    });

    test('a known unexplained difference still fails while the bar is untrusted', () => {
      const h = sparse();
      const known = withOld(h, 100, daysAgo(1, 9));
      known.write_comparisons!.unexplained_difference = 1;
      const row = criterion5(known, NOW);
      expect(row.state).toBe('fail');
      expect(row.detail).toContain('1 unexplained differences; the write bar is not judged');
      expect(row.detail).toContain('earlier build');
    });

    // A writing session no process of this version claimed, or a trigger coverage gap, names no build: its writes may be uncounted
    // whenever they happened, so the first-count cutoff never clears it. Criterion 11 forgets it after 7 days; the bar holds 14.
    const withUnclaimed = (history: NonNullable<ReturnType<typeof readQualifyingWrites>>, seen: string | null): ShadowStatus =>
      ({ ...status(history, 100), eligibility: { old_counter_last_seen: null, unclaimed_writer_last_seen: seen } as ShadowStatus['eligibility'] });

    test('an unclaimed writing session seen 7 to 14 days ago, before the first marked line: missing', () => {
      const h = sparse();
      expect(criterion5(withUnclaimed(h, null), NOW).state).toBe('pass');
      for (const seen of [daysAgo(8, 9), daysAgo(13, 9)]) {
        expect(Date.parse(seen)).toBeLessThan(Date.parse(h.first_seen!));
        const row = criterion5(withUnclaimed(h, seen), NOW);
        expect(row.state).toBe('missing');
        expect(row.detail).toContain('no process of this version claimed');
      }
      expect(criterion5(withUnclaimed(h, daysAgo(15, 9)), NOW).state).toBe('pass'); // older than the window
    });

    test('a trigger coverage gap 7 to 14 days old, before the first marked line: missing', () => {
      const h = sparse();
      const row = criterion5({ ...status(h, 100), eligibility: { old_counter_last_seen: null, unclaimed_writer_last_seen: null, coverage_gap_last_seen: daysAgo(10, 9) } as ShadowStatus['eligibility'] }, NOW);
      expect(row.state).toBe('missing');
      expect(row.detail).toContain('coverage gap');
    });

    test('the check opens once that time is older than the window', () => {
      const dir = fresh();
      for (let n = 20; n >= 0; n--) appendWriteUsage(dir, { ts: daysAgo(n), epoch_id: 'e1', ops: ops(3) });
      const h = readQualifyingWrites(dir, NOW)!;
      expect(criterion5(withOld(h, 100, daysAgo(13, 9)), NOW).state).toBe('missing'); // first day of the 14-day window
      expect(criterion5(withOld(h, 100, daysAgo(14, 9)), NOW).state).toBe('pass');
      // Seen 5 minutes before the window's first day: its unrefreshed writes may fall inside the window.
      const windowStart = Date.parse(daysAgo(13).slice(0, 10));
      expect(criterion5(withOld(h, 100, new Date(windowStart - 5 * 60_000).toISOString()), NOW).state).toBe('missing');
      expect(criterion5(withOld(h, 100, new Date(windowStart - 11 * 60_000).toISOString()), NOW).state).toBe('pass');
    });
  });

  test('a window with only unmarked lines is missing evidence, never the floor', () => {
    const dir = fresh();
    for (let n = 5; n >= 0; n--) unmarked(dir, daysAgo(n), 1);
    const h = readQualifyingWrites(dir, NOW)!;
    expect(h.first_seen).toBeNull();
    expect(Object.values(h.unmarked_by_day!).reduce((a, b) => a + b, 0)).toBe(6);
    expect(criterion5(status(h, 5000), NOW).state).toBe('missing');
  });
});

describe('criterion 5 on a brain that can opt in needs every write compared (D1)', () => {
  const sampled = (rate: number) => ({ write_comparisons: { ...doc(250, history(UNDER_OVERRIDE, 125)).write_comparisons!, sample_rate: rate } });
  const c5 = (d: ShadowStatus, optInBrain?: boolean) =>
    evaluateReadiness(d, UNDER_OVERRIDE, inForce(UNDER_OVERRIDE), undefined, optInBrain === undefined ? undefined : { optInBrain }).criteria.find(c => c.n === 5)!;

  test('a shadow that sampled writes fails on an opt-in brain, whatever its counts', () => {
    for (const rate of [0.05, 0.5, 0.999]) {
      const c = c5(sampled(rate), true);
      expect(c.state).toBe('fail');
      expect(c.detail).toStartWith(`${SAMPLED_WRITES_DETAIL} (`);
    }
    expect(SAMPLED_WRITES_DETAIL).toBe('the shadow compared a sample of writes; restart it so it compares every write');
  });

  test('rate 1 passes on an opt-in brain, and any rate keeps its old verdict on a managed brain or with no brain facts', () => {
    expect(c5(sampled(1), true).state).toBe('pass');
    for (const rate of [0.05, 1]) {
      expect(c5(sampled(rate), false).state).toBe('pass');
      expect(c5(sampled(rate)).state).toBe('pass');
    }
  });
});
