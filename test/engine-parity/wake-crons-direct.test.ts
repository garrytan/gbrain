/**
 * Contract: the Wakeshift cron registry answers the same on every engine. A cron name registers once, the list is in
 * byte order with each cron's last reported run, a run reported for a name is trimmed past 30 days and a spooled run
 * already recorded is not recorded again, removing a cron ends only the open watches on that cron, and the status
 * count groups watches by state and last error in byte order with a missing error last.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WakeWatchInsert } from '../../src/core/engine-sql/jobs-wake.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const CRON_EVENT = 'gbrain.cron.finished';
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const DAY = 86_400_000;

let seq = 0;
/** One open watch; the wake user and subscription id are unique per call so no two watches collapse. */
function watch(event: string, target: string): WakeWatchInsert {
  seq += 1;
  return {
    event, target, targetRef: null, principalKind: 'local_stdio', principalId: 'fixture-principal', memberId: null,
    wakeUser: String(seq).padStart(32, 'a'), wsSubscriptionId: `fixture-sub-${seq}`, expiresAt: iso(DAY),
  };
}

const crons = async (engine: BrainEngine) =>
  (await engine.listWakeCrons()).map(r => ({
    name: r.name, last_status: r.last_status, created: r.created_at instanceof Date, finished: r.last_finished_at === null ? null : r.last_finished_at instanceof Date,
  }));

parityTest(
  'a cron name registers once and the list is in byte order with a Date creation time',
  { methods: ['addWakeCron', 'hasWakeCron', 'listWakeCrons'] },
  async engine => {
    expect(await engine.hasWakeCron('nightly')).toBe(false);
    for (const name of ['nightly', '0-late', 'alpha', 'nightly', '_first', '.dot']) await engine.addWakeCron(name);
    expect(await engine.hasWakeCron('nightly')).toBe(true);
    expect(await engine.hasWakeCron('nightly2')).toBe(false);
    const list = await crons(engine);
    expect(list.map(r => r.name)).toEqual(['.dot', '0-late', '_first', 'alpha', 'nightly']);
    return list;
  },
);

parityTest(
  'a reported run shows as the last run, a run past 30 days is trimmed, and a spooled run already recorded is not recorded again',
  { methods: ['addWakeCron', 'recordWakeCronRun', 'listWakeCrons'] },
  async engine => {
    await engine.addWakeCron('nightly');
    expect(await engine.recordWakeCronRun({ name: 'nightly', status: 'ok', finishedAt: null })).toEqual({ registered: true });
    expect(await engine.recordWakeCronRun({ name: 'unknown', status: 'ok', finishedAt: null })).toEqual({ registered: false });
    const afterFirst = await crons(engine);
    expect(afterFirst).toEqual([{ name: 'nightly', last_status: 'ok', created: true, finished: true }]);

    // A run finished 40 days ago is dropped by the trim as soon as it is recorded, so the last run stays.
    await engine.recordWakeCronRun({ name: 'nightly', status: 'failed', finishedAt: iso(-40 * DAY) });
    expect((await crons(engine))[0]!.last_status).toBe('ok');

    // Two runs at one instant: the later row wins the tie. Recording the first again is skipped, so the tie still ends on the second.
    const at = iso(DAY);
    await engine.recordWakeCronRun({ name: 'nightly', status: 'ok', finishedAt: at });
    await engine.recordWakeCronRun({ name: 'nightly', status: 'failed', finishedAt: at });
    await engine.recordWakeCronRun({ name: 'nightly', status: 'ok', finishedAt: at });
    const last = await engine.listWakeCrons();
    expect(last[0]!.last_status).toBe('failed');
    expect(last[0]!.last_finished_at!.toISOString()).toBe(at);
    return { afterFirst, status: last[0]!.last_status, at: last[0]!.last_finished_at!.toISOString() === at };
  },
);

parityTest(
  'a run for a cron is trimmed past 30 days without touching another cron',
  { methods: ['addWakeCron', 'recordWakeCronRun', 'listWakeCrons'] },
  async engine => {
    await engine.addWakeCron('a-cron');
    await engine.addWakeCron('b-cron');
    await engine.recordWakeCronRun({ name: 'b-cron', status: 'ok', finishedAt: iso(-29 * DAY) });
    await engine.recordWakeCronRun({ name: 'a-cron', status: 'failed', finishedAt: iso(-31 * DAY) });
    const list = await crons(engine);
    expect(list).toEqual([
      { name: 'a-cron', last_status: null, created: true, finished: null },
      { name: 'b-cron', last_status: 'ok', created: true, finished: true },
    ]);
    return list;
  },
);

parityTest(
  'removing a cron unregisters it and ends only the open watches on that cron',
  { methods: ['addWakeCron', 'removeWakeCron', 'hasWakeCron', 'openWakeWatch', 'listWakeWatches', 'endWakeWatches'] },
  async engine => {
    await engine.addWakeCron('nightly');
    await engine.addWakeCron('weekly');
    const onNightly = await engine.openWakeWatch(watch(CRON_EVENT, 'nightly'));
    const onNightlyEnded = await engine.openWakeWatch(watch(CRON_EVENT, 'nightly'));
    const onWeekly = await engine.openWakeWatch(watch(CRON_EVENT, 'weekly'));
    const otherEvent = await engine.openWakeWatch(watch('gbrain.job.finished', 'nightly'));
    await engine.endWakeWatches({ reason: 'unwatched', id: onNightlyEnded });

    const ended = await engine.removeWakeCron('nightly');
    expect(ended.map(e => Number(e.id))).toEqual([onNightly]);
    expect(await engine.hasWakeCron('nightly')).toBe(false);
    expect(await engine.hasWakeCron('weekly')).toBe(true);
    expect(await engine.removeWakeCron('nightly')).toEqual([]);

    const rows = await engine.listWakeWatches({ principalKind: 'local_stdio', principalId: 'fixture-principal', memberId: null, scope: 'open_or_recent' });
    const order = [onNightly, onNightlyEnded, onWeekly, otherEvent];
    const shaped = rows.map(r => ({ at: order.indexOf(Number(r.id)), state: r.state, last_error: r.last_error })).sort((a, b) => a.at - b.at);
    expect(shaped).toEqual([
      { at: 0, state: 'ended', last_error: 'cron_removed' },
      { at: 1, state: 'ended', last_error: 'unwatched' },
      { at: 2, state: 'open', last_error: null },
      { at: 3, state: 'open', last_error: null },
    ]);
    return { ended: ended.map(e => ({ wake_user: e.wake_user.length, sub: e.ws_subscription_id.startsWith('fixture-sub-') })), shaped };
  },
);

parityTest(
  'the status count groups watches by state and last error in byte order with a missing error last',
  { methods: ['countWakeWatches', 'openWakeWatch', 'endWakeWatches', 'removeWakeCron'] },
  async engine => {
    expect(await engine.countWakeWatches()).toEqual([]);
    const a = await engine.openWakeWatch(watch('gbrain.job.finished', 'job-1'));
    await engine.openWakeWatch(watch('gbrain.job.finished', 'job-2'));
    await engine.openWakeWatch(watch('gbrain.job.finished', 'job-3'));
    await engine.openWakeWatch(watch(CRON_EVENT, 'nightly'));
    await engine.openWakeWatch(watch(CRON_EVENT, 'weekly'));
    await engine.endWakeWatches({ reason: 'unwatched', id: a });
    await engine.removeWakeCron('nightly');
    await engine.endWakeWatches({ reason: 'disabled' });
    const b = await engine.openWakeWatch(watch('gbrain.job.finished', 'job-4'));
    const c = await engine.openWakeWatch(watch(CRON_EVENT, 'nightly'));
    await engine.removeWakeCron('nightly');
    await engine.endWakeWatches({ reason: 'unwatched', id: b });
    await engine.openWakeWatch(watch('gbrain.job.finished', 'job-5'));
    expect(c).toBeGreaterThan(0);
    const counts = await engine.countWakeWatches();
    expect(counts).toEqual([
      { state: 'ended', last_error: 'cron_removed', n: 2 },
      { state: 'ended', last_error: 'disabled', n: 3 },
      { state: 'ended', last_error: 'unwatched', n: 2 },
      { state: 'open', last_error: null, n: 1 },
    ]);
    return counts;
  },
);
