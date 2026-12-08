/**
 * The shadow lifecycle lock (src/shadow/lifecycle-lock.ts) under a contender that withdraws and retries.
 *
 * Protects: every attempt of a taker publishes a file under a name never used before, so a stale-file cleanup that
 * judged an old attempt can never delete a later one; a holder file that vanishes while another taker reads it is
 * skipped, never removed on its age from before it vanished.
 * Regression it catches: a taker that deleted a contender's republished file, after which two lifecycle commands
 * (a seed and stop --delete) both held the lock.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { lifecycleLockPath, takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function brainDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-lifecycle-retry-'));
  dirs.push(d);
  return join(d, 'brain');
}

describe('lifecycle lock retries', () => {
  test('every attempt publishes its file under a new name', () => {
    const dir = brainDir();
    const held = takeLifecycleLock(dir, 'seed');
    expect(held.ok).toBe(true);
    // A young live file (this process) makes every attempt of the next taker back off and retry.
    const names: string[] = [];
    const contender = takeLifecycleLock(dir, 'stop', new Date(), { published: (file) => names.push(basename(file)) });
    expect(contender.ok).toBe(false);
    expect(names.length).toBeGreaterThan(1);
    expect(new Set(names).size).toBe(names.length);
    if (held.ok) held.release();
  });

  test('a holder file that vanishes while it is read is skipped, so its republished file is never removed', () => {
    const dir = brainDir();
    const path = lifecycleLockPath(dir);
    const other = `${path}.h-999999-0123456789abcdef`;
    const holder = JSON.stringify({ pid: process.pid, phase: 'seed', started_at: new Date().toISOString() });
    // B's file is old: it published, then stalled before it withdrew.
    writeFileSync(other, holder, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(other, old, old);
    let step = 0;
    const removed: string[] = [];
    const res = takeLifecycleLock(dir, 'stop', new Date(), {
      // B withdraws after A took the file's age, and publishes again under the same name before A removes anything.
      aged: (file) => { if (file === other && step === 0) { step = 1; unlinkSync(other); } },
      removing: (file) => {
        removed.push(file);
        if (file === other && step === 1) { step = 2; writeFileSync(other, holder, { mode: 0o600 }); }
      },
    });
    // A judged B's file by an age read before B withdrew: it must skip that name, not remove what is there now.
    expect(removed).not.toContain(other);
    expect(step === 2 ? existsSync(other) : true).toBe(true);
    expect(res.ok).toBe(true);
    if (res.ok) res.release();
  });
});
