/**
 * A held call (holdWritesUntilSettled, which the Rust engine's `search` and `query` run under) starts the writes it
 * defers only once it returns, and none of them when it throws. Fails when: a held write starts before the call
 * answers, a write of a call that threw starts (a late fire-and-forget tail included), an answered call's write never
 * starts or skips the enclosing response scope, a hold-only write waits outside a held call, or the Rust op's page
 * policy flag leaks outside the op.
 */
import { describe, expect, test } from 'bun:test';
import { deferUntilResponse, holdUntilSettled, holdWritesUntilSettled, withResponseDeferral } from '../src/core/background-work.ts';
import { inRustSearchOp, runSearchOp } from '../src/core/search/rust-search-op.ts';
import { writeReceipts } from '../src/core/ai/decide/receipts.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const refused = () => new Error('refused');

describe('holdWritesUntilSettled', () => {
  test('outside any scope, a held call starts its writes when it returns, both kinds, in order', async () => {
    const started: string[] = [];
    const value = await holdWritesUntilSettled(async () => {
      deferUntilResponse(() => started.push('deferred'));
      await tick();
      holdUntilSettled(() => started.push('hold-only'));
      expect(started).toEqual([]);
      return 'answer';
    });
    expect(value).toBe('answer');
    expect(started).toEqual(['deferred', 'hold-only']);
  });

  test('a held call that throws starts none of its writes, a late tail included, and rethrows', async () => {
    const started: string[] = [];
    let tail: Promise<void> | undefined;
    await expect(holdWritesUntilSettled(async () => {
      deferUntilResponse(() => started.push('deferred'));
      holdUntilSettled(() => started.push('hold-only'));
      tail = tick().then(() => { deferUntilResponse(() => started.push('late deferred')); holdUntilSettled(() => started.push('late hold-only')); });
      throw refused();
    })).rejects.toThrow('refused');
    await tail;
    expect(started).toEqual([]);
  });

  test('inside a response scope, an answered call hands its deferred writes to the scope and starts hold-only ones', async () => {
    const started: string[] = [];
    let tail: Promise<void> | undefined;
    const { release } = await withResponseDeferral(async () => {
      await holdWritesUntilSettled(async () => {
        deferUntilResponse(() => started.push('deferred'));
        holdUntilSettled(() => started.push('hold-only'));
        tail = tick().then(() => deferUntilResponse(() => started.push('late deferred')));
      });
      expect(started).toEqual(['hold-only']);
      await tail;
    });
    expect(started).toEqual(['hold-only']);
    expect(release()).toBe(2);
    expect(started).toEqual(['hold-only', 'deferred', 'late deferred']);
  });

  test('inside a response scope, a call that throws leaves nothing for the scope to release', async () => {
    const started: string[] = [];
    const { release } = await withResponseDeferral(async () => {
      await holdWritesUntilSettled(async () => {
        deferUntilResponse(() => started.push('deferred'));
        holdUntilSettled(() => started.push('hold-only'));
        throw refused();
      }).catch(() => undefined);
    });
    expect(release()).toBe(0);
    expect(started).toEqual([]);
  });

  test('a hold-only write outside a held call starts at once, inside a response scope too', async () => {
    const started: string[] = [];
    holdUntilSettled(() => started.push('outside'));
    const { release } = await withResponseDeferral(async () => { holdUntilSettled(() => started.push('in scope')); });
    expect(started).toEqual(['outside', 'in scope']);
    expect(release()).toBe(0);
  });

  test('a nested held call that throws drops only its own writes when the outer one answers', async () => {
    const started: string[] = [];
    await holdWritesUntilSettled(async () => {
      deferUntilResponse(() => started.push('outer'));
      await holdWritesUntilSettled(async () => { deferUntilResponse(() => started.push('inner')); throw refused(); }).catch(() => undefined);
    });
    expect(started).toEqual(['outer']);
  });
});

describe('runSearchOp', () => {
  const sqlEngine = { capabilities: { has: () => true } };
  const rustEngine = { capabilities: { has: (c: string) => c !== 'raw_sql' } };

  test('an engine with raw SQL runs the handler as is', async () => {
    const started: string[] = [];
    await runSearchOp(sqlEngine, async () => {
      expect(inRustSearchOp()).toBe(false);
      deferUntilResponse(() => started.push('deferred'));
      expect(started).toEqual(['deferred']);
    });
  });

  test('the Rust engine runs it in the op, holds its writes, starts them outside the op, and drops them when it throws', async () => {
    const seen: Array<[string, boolean]> = [];
    await runSearchOp(rustEngine, async () => {
      expect(inRustSearchOp()).toBe(true);
      deferUntilResponse(() => seen.push(['deferred', inRustSearchOp()]));
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual([['deferred', false]]);
    expect(inRustSearchOp()).toBe(false);
    await expect(runSearchOp(rustEngine, async () => { deferUntilResponse(() => seen.push(['dropped', true])); throw refused(); })).rejects.toThrow('refused');
    expect(seen).toEqual([['deferred', false]]);
  });

  test('decide receipts touch the engine only once the held call answers', async () => {
    const touched: string[] = [];
    const engine = new Proxy({}, { get: (_t, prop) => { touched.push(String(prop)); return async () => null; } }) as unknown as BrainEngine;
    const input = { slot: 'retrieval', mode: 'shadow', callSite: 'test', lane: 'fast', provider: 'none', questions: [], state: {} } as never;
    await expect(runSearchOp(rustEngine, async () => { void writeReceipts(engine, input); throw refused(); })).rejects.toThrow('refused');
    await tick();
    expect(touched).toEqual([]);
    await runSearchOp(rustEngine, async () => { void writeReceipts(engine, input); expect(touched).toEqual([]); });
    await tick();
    expect(touched.length).toBeGreaterThan(0);
  });
});
