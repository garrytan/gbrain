/**
 * GBRA-133: a hardened Git stream whose last chunk the caller still holds when the stream closes (a level read pausing
 * at its loop budget) must leave nothing behind once it settled. Before, the held chunk's settle re-armed the
 * exited-stdout idle timer after the read had already ended, and that timer held the read (its `onChunk`, and through it
 * the pass that read) for five more seconds: test/sync-tree-reuse-gbra133.test.ts's collectability checks failed under load.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenedGitStream, type HardenedGitInput } from '../src/core/hardened-git.ts';

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-held-chunk-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args]);
  git('init', '-q', '-b', 'main');
  for (let i = 0; i < 50; i++) writeFileSync(join(root, `note-${i}.md`), `note ${i}\n`);
  git('add', '-A'); git('commit', '-qm', 'notes');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * #7358 / GST-5063: which of `refs` full collection frees from a fresh timer callback once the test's own async
 * continuation frames have returned. JSC scans the machine stack conservatively and its concurrent DFG/FTL compiler
 * (`JITWorkList`) can transiently retain a value profile for a few milliseconds under shard load, so we retry briefly
 * (<=200ms, 25x shorter than the 5s exited-stdout idle timer); anything JS still reaches (a timer, a closure, a stream
 * listener, a cache) stays pinned across every round.
 */
async function collected(refs: ReadonlyArray<WeakRef<object>>, maxElapsedMs = 1_500): Promise<boolean[]> {
  const deadline = performance.now() + maxElapsedMs;
  const pass = () => new Promise<boolean[]>(resolve => setTimeout(() => { Bun.gc(true); resolve(refs.map(ref => ref.deref() === undefined)); }, 0));
  let result = await pass();
  for (let i = 0; i < 10 && result.some(ok => !ok) && performance.now() < deadline; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    const next = await pass();
    if (performance.now() >= deadline) break;
    result = next;
  }
  return result;
}

/** One read whose every chunk the caller holds until the stream has settled, as a paused level read's last chunk can be. */
async function heldRead(refs: Array<WeakRef<object>>, stdinRefs?: Array<WeakRef<object>>, makeStdin: () => HardenedGitInput & object = () => Buffer.from('')): Promise<{ settledFirst: boolean; postSettleTimers: number[] }> {
  const read = { chunks: 0 };
  refs.push(new WeakRef(read));
  const stdin = stdinRefs ? makeStdin() : undefined;
  if (stdin && stdinRefs) stdinRefs.push(new WeakRef(stdin));
  const releases: Array<() => void> = [];
  const result = hardenedGitStream(root, ['ls-tree', '-r', '-z', 'HEAD'], { stdin, timeoutMs: 60_000,
    onChunk: () => { read.chunks++; return new Promise<void>(resolve => { releases.push(resolve); }); } });
  while (!releases.length) await Bun.sleep(5);
  let settled = false;
  void result.then(() => { settled = true; });
  for (let waited = 0; !settled && waited < 3_000; waited += 10) await Bun.sleep(10);
  const settledFirst = settled;
  const setTimeoutSpy = spyOn(globalThis, 'setTimeout');
  try {
    for (const release of releases) release();
    await result;
    return { settledFirst, postSettleTimers: setTimeoutSpy.mock.calls.map(call => Number(call[1])) };
  } finally {
    setTimeoutSpy.mockRestore();
  }
}

test('a chunk held past the stream close leaves nothing holding the read once it settled', async () => {
  const refs: Array<WeakRef<object>> = [];
  const runs = [await heldRead(refs), await heldRead(refs), await heldRead(refs)];
  // Bun settles the stream while the caller still holds its chunk: the case under test.
  expect(runs.map(run => run.settledFirst)).toEqual([true, true, true]);
  expect(await collected(refs)).toEqual([true, true, true]);
});

test('releasing a held chunk after stream close arms no idle timer and drops the stream scope', async () => {
  const readRefs: Array<WeakRef<object>> = [];
  const stdinRefs: Array<WeakRef<object>> = [];
  const run = await heldRead(readRefs, stdinRefs);
  expect(run.settledFirst).toBe(true);
  expect(run.postSettleTimers).toEqual([]);
  expect(await collected(readRefs)).toEqual([true]);
  expect(await collected(stdinRefs)).toEqual([true]);
});

test('GST-5063: settled stream detaches listeners and drops stdin even while ChildProcess stays reachable', async () => {
  const timerProbe = { ping: () => 1 };
  const timerRef = new WeakRef(timerProbe);
  const idleGuard = setTimeout(() => timerProbe.ping(), 5_000);
  idleGuard.unref();
  try {
    expect(await collected([timerRef])).toEqual([false]);
  } finally {
    clearTimeout(idleGuard);
  }

  const keptChildren: childProcess.ChildProcess[] = [];
  const origSpawn = childProcess.spawn;
  const spy = spyOn(childProcess, 'spawn').mockImplementation(((...args: unknown[]) => {
    const child = (origSpawn as (...a: unknown[]) => childProcess.ChildProcess)(...args);
    keptChildren.push(child);
    return child;
  }) as unknown as typeof childProcess.spawn);
  const readRefs: Array<WeakRef<object>> = [];
  const stdinRefs: Array<WeakRef<object>> = [];
  try {
    await heldRead(readRefs, stdinRefs, () => Buffer.from(''));
    await heldRead(readRefs, stdinRefs, () => Buffer.from('stdin payload\n'));
    await heldRead(readRefs, stdinRefs, () => ({ async *[Symbol.asyncIterator]() { yield Buffer.from('chunk\n'); } }));
  } finally {
    spy.mockRestore();
  }

  expect(keptChildren.length).toBe(3);
  expect(await collected(readRefs)).toEqual([true, true, true]);
  expect(await collected(stdinRefs)).toEqual([true, true, true]);
  for (const child of keptChildren) {
    expect(child.listenerCount('close')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
    expect(child.listenerCount('error')).toBe(1);
    expect(child.stdout?.listenerCount('data')).toBe(0);
    expect(child.stdin?.destroyed).toBe(true);
  }
});

test('GST-5063: settled stream detaches idle PassThrough and cancels pending AsyncIterable stdin', async () => {
  const pt = new PassThrough();
  for (let i = 0; i < 3; i++) {
    const r = await hardenedGitStream(root, ['cat-file', '--batch'], { stdin: pt, timeoutMs: 40 });
    expect(r).toEqual({ ok: false, reason: 'timeout' });
    expect(pt.listenerCount('readable')).toBe(0);
    expect(pt.listenerCount('end')).toBe(0);
    expect(pt.listenerCount('error')).toBe(0);
    expect(pt.listenerCount('close')).toBe(0);
    expect(pt.destroyed).toBe(false);
  }
  pt.write('after-timeout\n');
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(pt.destroyed).toBe(false);
  expect(pt.read()?.toString()).toBe('after-timeout\n');

  const populated = new PassThrough();
  populated.end('HEAD\n');
  let out = '';
  const ok = await hardenedGitStream(root, ['cat-file', '--batch-check'], {
    stdin: populated,
    timeoutMs: 10_000,
    onChunk: chunk => { out += chunk.toString(); },
  });
  expect(ok.ok).toBe(true);
  expect(out).toContain('commit');

  let returnCalled = false;
  const readRefs: Array<WeakRef<object>> = [];
  const runIdleAsync = async () => {
    const tag = { kind: 'idle-async' };
    readRefs.push(new WeakRef(tag));
    const idleIterable: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Buffer>>(() => {}),
          return: () => { returnCalled = true; return Promise.resolve({ value: undefined, done: true }); },
        };
      },
    };
    return hardenedGitStream(root, ['cat-file', '--batch'], {
      stdin: idleIterable,
      timeoutMs: 40,
      onChunk: () => { void tag.kind; },
    });
  };
  const r = await runIdleAsync();
  expect(r).toEqual({ ok: false, reason: 'timeout' });
  expect(returnCalled).toBe(true);
  expect(await collected(readRefs)).toEqual([true]);
});
