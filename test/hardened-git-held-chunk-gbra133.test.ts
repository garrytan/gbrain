/**
 * GBRA-133: a hardened Git stream whose last chunk the caller still holds when the stream closes (a level read pausing
 * at its loop budget) must leave nothing behind once it settled. Before, the held chunk's settle re-armed the
 * exited-stdout idle timer after the read had already ended, and that timer held the read (its `onChunk`, and through it
 * the pass that read) for five more seconds: test/sync-tree-reuse-gbra133.test.ts's collectability checks failed under load.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenedGitStream } from '../src/core/hardened-git.ts';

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
 * #7358: which of `refs` one full collection frees, run from a fresh timer callback once the test's own async
 * continuation frames have returned. JSC scans the machine stack conservatively, so calling `Bun.gc(true)` inside the
 * test continuation can pin the last read's pointer even when no JS holds it; anything JS still reaches (a timer, a
 * closure, a cache) stays pinned inside the timer callback as well.
 */
const collected = (refs: ReadonlyArray<WeakRef<object>>) =>
  new Promise<boolean[]>(resolve => setTimeout(() => { Bun.gc(true); resolve(refs.map(ref => ref.deref() === undefined)); }, 0));

/** One read whose every chunk the caller holds until the stream has settled, as a paused level read's last chunk can be. */
async function heldRead(refs: Array<WeakRef<object>>, stdinRefs?: Array<WeakRef<object>>): Promise<{ settledFirst: boolean; postSettleTimers: number[] }> {
  const read = { chunks: 0 };
  refs.push(new WeakRef(read));
  const stdin = stdinRefs ? Buffer.from('') : undefined;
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
