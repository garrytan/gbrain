/**
 * `ShadowSupervisor.stopAndWait`: the engine swap's `close` of a Rust side returns only once the shadow child has exited
 * (src/commands/engine-swap.ts `defaultOpenRust`), so the next child never meets the last one still holding the store.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the managed swap's carry -> store fence -> verify sequence, which opens a
 * shadow child after each close. (2) Fails when `stopAndWait` returns at the end of the child's input (as `stop()` does), when
 * it never returns for a child that will not exit, or when it leaves such a child running. (3) Nothing else covers the wait:
 * the swap suites use an in-process child. (4) Seam: an injected `spawn` returning a fake child process.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { ShadowSupervisor } from '../src/shadow/supervisor.ts';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed: string[] = [];
  stdin = Object.assign(new EventEmitter(), { end: () => undefined, unref: () => undefined, write: () => true });
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined, unref: () => undefined });
  unref(): void { /* a detached handle */ }
  kill(signal: string): boolean { this.killed.push(signal); return true; }
  exit(code = 0): void { this.exitCode = code; this.emit('exit', code, null); }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A supervisor whose one child is `child`, started by a first request that nobody answers. */
function started(child: FakeChild): ShadowSupervisor {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-stop-wait-'));
  dirs.push(dir);
  const supervisor = new ShadowSupervisor({ dir, argv: ['child'], spawn: (() => child) as never });
  void supervisor.request('probe', {}, 5_000).catch(() => undefined);
  return supervisor;
}

describe('ShadowSupervisor.stopAndWait', () => {
  test('returns only after the child has exited', async () => {
    const child = new FakeChild();
    const supervisor = started(child);
    let returned = false;
    const waiting = supervisor.stopAndWait(5_000).then(() => { returned = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(returned).toBe(false);
    child.exit();
    await waiting;
    expect(returned).toBe(true);
    expect(child.killed).toEqual([]);
  });

  test('kills a child that is still running at the bound, and returns once it is gone', async () => {
    const child = new FakeChild();
    const supervisor = started(child);
    const waiting = supervisor.stopAndWait(100);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(child.killed).toEqual(['SIGKILL']);
    child.exit(137);
    await waiting;
  });

  test('returns at once for a supervisor that never started a child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-stop-wait-'));
    dirs.push(dir);
    await new ShadowSupervisor({ dir, argv: ['child'], spawn: (() => { throw new Error('unused'); }) as never }).stopAndWait(5_000);
  });
});
