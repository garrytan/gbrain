/**
 * Reservation tokens (B1 item 11, lane-owner ruling EMBER-pgcapture-plan:2143-PST D): a Postgres write capture sample is sent long after its write (after the commit, up to the
 * capture deadline), so the supervisor owes it from sampling time (`reserve`) and its line consumes the token (`send(line, token)`) without counting it again.
 * 1. Protects: the owed record counts a reserved sample once, before its line exists; a line that comes later goes out without a second count; a process that dies, a worker that
 *    restarts or a sampler that abandons the sample between the write and its line leaves it owed, so the owner books it as a named loss and nothing is silently missing.
 * 2. Regression it catches: a sample owed only when its line was sent (a crash between the write and the line left no trace), and a reserved line counted twice (once at reserve,
 *    once at send, or once lost and once received after a restart).
 * 3. Existing coverage: test/shadow-owed-window.test.ts covers the flush window for lines sent at once; none reserves a sample before its line.
 * 4. No production seam: the real ShadowSupervisor, WriteTally and createWriteSampler over a fake worker pipe whose pid is dead (so an owner pass finds its session orphaned).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShadowSupervisor } from '../src/shadow/supervisor.ts';
import { readOwed, readWriteTally, writeOwed, writeTallyPath, WriteTally, type OwedRecord } from '../src/shadow/write-compare.ts';
import { tallyOn } from './helpers/shadow-write-compare-scenarios.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

manifestIsRunningBuild();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

class Pipe extends EventEmitter {
  writes: string[] = []; pid: number;
  constructor(pid: number) { super(); this.pid = pid; }
  stdin = Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, writableLength: 0, unref() {},
    write: (line: string, cb?: (error?: Error | null) => void): boolean => { this.writes.push(line); cb?.(null); return true; },
    end: (): void => { queueMicrotask(() => this.stdin.emit('finish')); },
  });
  stdout = Object.assign(new PassThrough(), { unref() {} });
  unref(): void {}
  kill(): boolean { return true; }
}
const sample = (reason = 'moved'): string => `{"t":"write","op":"putPage","outcome":"x","r":"${reason}"}\n`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function rig(windowMs = 40) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-reserve-')); dirs.push(dir);
  const { epoch } = tallyOn(dir);
  writeFileSync(writeTallyPath(dir), JSON.stringify({ version: 1, epoch_id: epoch, updated_at: '', comparable: 1000, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {}, uncomparable_by_reason: {}, in_flight: [] }) + '\n');
  const children: Pipe[] = []; const sessions: string[] = []; const written: OwedRecord[] = [];
  const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
  const sup = new ShadowSupervisor({
    dir, argv: ['x'], recordFault() {}, stillEnabled: () => true, maxBufferedBytes: 1_000_000, retryMs: 10, minBackoffMs: 0, owedWindowMs: windowMs,
    spawn: ((_c: string, _a: string[], options: { env: Record<string, string> }) => { const c = new Pipe(dead); children.push(c); sessions.push(options.env.GBRAIN_SHADOW_SESSION!); return c; }) as never,
    writeOwed: (d: string, rec: OwedRecord) => { writeOwed(d, rec); written.push(rec); },
  } as never);
  const ownerPass = (): Record<string, number> => { const o = new WriteTally(dir, () => epoch, () => true, process.pid); o.recover(); o.save(); return readWriteTally(dir, epoch)!.uncomparable_by_reason; };
  return { dir, sup, children, sessions, written, owed: (i = 0) => readOwed(dir, sessions[i]!), ownerPass };
}

describe('reservation tokens (B1 item 11)', () => {
  test('a reserved sample is owed before its line exists (the open marker), counted once at the close, and its later line goes out with no new record', async () => {
    const r = rig();
    try {
      const token = r.sup.reserve();
      expect(token).not.toBeNull();
      expect(r.owed()).toMatchObject({ v: 2, owed: 1, closed: false }); // durable before the write runs
      await sleep(120);
      expect(r.owed()).toMatchObject({ v: 1, owed: 1, owed_qualifying: 1 });
      const records = r.written.length;
      expect(r.sup.send(sample(), token!)).toBe(true);
      expect(r.children[0]!.writes).toEqual([sample()]); // straight to the pipe: the record that owes it is durable
      expect(r.written.length).toBe(records); // no second count
      expect(r.owed()).toMatchObject({ owed: 1 });
      expect(r.sup.reserved).toBe(0);
    } finally { r.sup.stop(); }
  });

  test('a line sent inside the open window waits for its close, and the close counts every reservation and plain sample once', async () => {
    const r = rig();
    try {
      const a = r.sup.reserve()!; const b = r.sup.reserve()!;
      expect(r.sup.send(sample('plain'))).toBe(true); // a plain sample, counted at its send
      expect(r.sup.send(sample('a'), a)).toBe(true);
      expect(r.children[0]!.writes).toEqual([]); // the window is open
      await sleep(120);
      expect(r.owed()).toMatchObject({ v: 1, owed: 3 }); // a, b and the plain one
      expect(r.children[0]!.writes).toEqual([sample('plain'), sample('a')]);
      expect(r.sup.send(sample('b'), b)).toBe(true);
      expect(r.owed()).toMatchObject({ owed: 3 });
      expect(r.children[0]!.writes).toHaveLength(3);
    } finally { r.sup.stop(); }
  });

  test('a process that dies after the commit and before the line: the reservation is owed, so the owner books it receipt_orphaned, never silently missing', async () => {
    const r = rig();
    const token = r.sup.reserve();
    expect(token).not.toBeNull();
    await sleep(120); // the window closed: owed 1 is durable; no line ever comes
    expect(r.owed()).toMatchObject({ v: 1, owed: 1 });
    // A hard kill: no exit hook, no stop. The fake worker's pid is dead, so the owner pass finds the session orphaned.
    expect(r.ownerPass()).toEqual({ receipt_orphaned: 1 });
    expect(r.ownerPass()).toEqual({ receipt_orphaned: 1 }); // once
  });

  test('a process that dies inside the window that holds the reservation: the open marker is booked as a lost window', async () => {
    const r = rig(60_000);
    expect(r.sup.reserve()).not.toBeNull();
    expect(r.owed()).toMatchObject({ v: 2, owed: 1 });
    expect(r.ownerPass()).toEqual({ write_window_lost: 1 });
  });

  test('a worker that restarts between the reservation and the line: the old session owes it and books it; the line is not sent to the new worker, so it is counted once', async () => {
    const r = rig();
    try {
      const token = r.sup.reserve()!;
      await sleep(120);
      r.children[0]!.emit('exit', 1, null); // the exit-time record states owed 1, child_exited
      expect(r.owed()).toMatchObject({ v: 1, owed: 1, child_exited: true });
      await sleep(20);
      expect(r.sup.send(sample(), token)).toBe(true); // accepted and dropped: its session settles it
      expect(r.sessions).toHaveLength(2);
      expect(r.children[1]!.writes).toEqual([]);
      const later = r.owed(1); expect(later === null || (later !== 'unreadable' && later.owed === 0)).toBe(true);
      expect(r.ownerPass()).toEqual({ receipt_orphaned: 1 });
    } finally { r.sup.stop(); }
  });

  test('a reservation taken while a flush is pending (no window open) is durable before reserve returns: a crash right after it is booked, never silently gone (p3 ov#13)', () => {
    const r = rig(60_000);
    const lossLine = '{"t":"write","op":"putPage","outcome":"uncomparable","r":"readback_failed"}\n'; // a known loss: never waits in a window, so it schedules a flush for the next turn
    expect(r.sup.send(lossLine)).toBe(true);
    const token = r.sup.reserve(); // same turn: the scheduled flush has not run
    expect(token).not.toBeNull();
    const rec = r.owed();
    expect(rec !== null && rec !== 'unreadable' && rec.owed >= 2).toBe(true); // the loss line and the reservation are both on disk before the write runs
    // A hard kill now: no flush turn, no exit hook. The owner pass must book the reservation (and the loss line) as a named loss.
    const booked = r.ownerPass();
    expect(Object.values(booked).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2);
  });

  test('a refused reserved line stays owed (the child books it pipe_unflushed) and is never also counted send_shed', async () => {
    const r = rig();
    try {
      const token = r.sup.reserve()!;
      await sleep(120);
      r.children[0]!.stdin.destroyed = true; // the pipe refuses
      expect(r.sup.send(sample(), token)).toBe(false);
      expect(r.owed()).toMatchObject({ owed: 1 }); // owed once; nothing was added
      expect(r.sup.reserved).toBe(0);
    } finally { r.sup.stop(); }
  });
});
