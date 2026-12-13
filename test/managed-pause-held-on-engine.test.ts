/**
 * withManagedPersistencePaused allows one harness pause at a time per engine. The held mark lives on the engine object
 * itself (the real engine behind a deadline wrapper), not in module state: a second copy of the module, as a bundle or
 * a cache-busted import carries, sees the pause the first copy holds, and a copy of the engine object made by spread
 * does not inherit it.
 */
import { describe, expect, test } from 'bun:test';
import * as first from '../src/core/engine-sql/eval-harness-reads.ts';

type PauseEngine = Parameters<typeof first.withManagedPersistencePaused>[0];

function fakeEngine(): PauseEngine & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async pauseManagedPersistence() { calls.push('pause'); return { enabled: true, mode_epoch: '7', brain_topology_changes: '2' }; },
    async restoreManagedPersistence() { calls.push('restore'); return true; },
  } as PauseEngine & { calls: string[] };
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;

describe('the held harness pause lives on the engine', () => {
  test('a second copy of the module refuses a nested pause on the same engine', async () => {
    // A query string gives Bun a distinct module instance; tsc cannot resolve it, so the specifier is a value.
    const secondCopy: string = '../src/core/engine-sql/eval-harness-reads.ts?copy=second';
    const second = (await import(secondCopy)) as typeof first;
    expect(second.withManagedPersistencePaused).not.toBe(first.withManagedPersistencePaused);
    const engine = fakeEngine();
    const out = await first.withManagedPersistencePaused(engine, () =>
      second.withManagedPersistencePaused(engine, async () => 'nested').then(() => 'nested ran', codeOf));
    expect(out).toEqual({ result: 'managed_pause_held', restore: 'restored' });
    expect(engine.calls).toEqual(['pause', 'restore']);
  });

  test('the mark is released after fn, and a spread copy of the engine does not carry it', async () => {
    const engine = fakeEngine();
    const copyDuring = await first.withManagedPersistencePaused(engine, async () => {
      const copy = { ...engine } as PauseEngine;
      return first.withManagedPersistencePaused(copy, async () => 'copy paused').then(o => o.result, codeOf);
    });
    expect(copyDuring).toEqual({ result: 'copy paused', restore: 'restored' });
    expect(Object.keys(engine).sort()).toEqual(['calls', 'pauseManagedPersistence', 'restoreManagedPersistence']);
    const again = await first.withManagedPersistencePaused(engine, async () => 'again');
    expect(again).toEqual({ result: 'again', restore: 'restored' });
  });

  test('a pause still nests refused on one module copy, and fn throwing releases the mark', async () => {
    const engine = fakeEngine();
    const nested = await first.withManagedPersistencePaused(engine, () =>
      first.withManagedPersistencePaused(engine, async () => 'nested').then(() => 'nested ran', codeOf));
    expect(nested.result).toBe('managed_pause_held');
    const thrown = await first.withManagedPersistencePaused(engine, async () => { throw new Error('boom'); }).then(() => 'ok', (e: Error) => e.message);
    expect(thrown).toBe('boom');
    expect((await first.withManagedPersistencePaused(engine, async () => 1)).result).toBe(1);
  });
});
