/**
 * A held call (holdWritesUntilSettled, which the Rust engine's `search` and `query` run under) starts the writes it
 * defers only once it returns, and none of them when it throws. Fails when: a held write starts before the call
 * answers, a write of a call that threw starts (a late fire-and-forget tail included), an answered call's write never
 * starts or skips the enclosing response scope, a hold-only write waits outside a held call, the Rust op's page
 * policy flag leaks outside the op, a held call that answers after its caller timed out starts its writes, a receipt
 * a held call released is still being built when the drain reports done, a paid decide call's spend row is lost
 * when the call then refuses, a slow receipt build keeps a spend row from the exit flush, or a held call's writes
 * start before the request around it (an MCP tool call, a timed CLI read) has a result that is not an error, or
 * start when that request then fails, a request scope holds a write no held call made, or a dropped receipt's
 * promise never settles.
 */
import { describe, expect, test } from 'bun:test';
import { deferUntilResponse, holdUntilSettled, holdWritesUntilSettled, runAbandonable, startsWritesOnSuccess, withResponseDeferral } from '../src/core/background-work.ts';
import { inRustSearchOp, runSearchOp, withRustSearchOp } from '../src/core/search/rust-search-op.ts';
import { writeReceipts } from '../src/core/ai/decide/receipts.ts';
import { __resetDecideStoreForTests, drainDecideWrites, flushDecideWrites, recordSpend, trackReceiptBuild } from '../src/core/ai/decide/store.ts';
import { OperationTimeoutError, withHeldTimeout } from '../src/core/timeout.ts';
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

describe('a caller that stops waiting', () => {
  test('a held call that answers after its timeout starts none of its writes; one that answers in time starts them', async () => {
    const started: string[] = [];
    let answered: Promise<unknown> | undefined;
    await expect(withHeldTimeout(() => (answered = holdWritesUntilSettled(async () => {
      deferUntilResponse(() => started.push('late'));
      holdUntilSettled(() => started.push('late hold-only'));
      await new Promise(resolve => setTimeout(resolve, 40));
      return 'answer';
    })), 5, 'gbrain search')).rejects.toBeInstanceOf(OperationTimeoutError);
    expect(await answered).toBe('answer');
    await tick();
    expect(started).toEqual([]);
    expect(await withHeldTimeout(() => holdWritesUntilSettled(async () => { deferUntilResponse(() => started.push('in time')); return 'answer'; }), 1_000, 'gbrain search')).toBe('answer');
    expect(started).toEqual(['in time']);
  });

  test('a callback registered both ways keeps each mode: the deferred one waits for the response, the hold-only one does not', async () => {
    let count = 0;
    const write = () => { count++; };
    const { release } = await withResponseDeferral(async () => {
      await holdWritesUntilSettled(async () => { holdUntilSettled(write); deferUntilResponse(write); });
      expect(count).toBe(1);
    });
    expect(release()).toBe(1);
    expect(count).toBe(2);
  });
});

describe('a request that may still fail after its held call answered', () => {
  const heldAnswer = (started: string[], label: string) => holdWritesUntilSettled(async () => {
    deferUntilResponse(() => started.push(label));
    holdUntilSettled(() => started.push(`${label} hold-only`));
    return label;
  });

  test('an MCP result that is an error starts none of them; one that is not starts them only as it returns', async () => {
    const started: string[] = [];
    const refused = await startsWritesOnSuccess(async () => { await heldAnswer(started, 'over cap'); expect(started).toEqual([]); return { isError: true }; });
    expect(refused).toEqual({ isError: true });
    const answered = await startsWritesOnSuccess(async () => { await heldAnswer(started, 'answer'); expect(started).toEqual([]); return { isError: false }; });
    expect(answered).toEqual({ isError: false });
    expect(started).toEqual(['answer', 'answer hold-only']);
    await expect(startsWritesOnSuccess(async () => { await heldAnswer(started, 'threw'); throw new Error('boom'); })).rejects.toThrow('boom');
    await tick();
    expect(started).toEqual(['answer', 'answer hold-only']);
  });

  test('a timed read whose held call answered in time but whose read then timed out starts none of them', async () => {
    const started: string[] = [];
    await expect(withHeldTimeout(async () => { await heldAnswer(started, 'released'); await new Promise(resolve => setTimeout(resolve, 40)); return 'late'; }, 5, 'gbrain search'))
      .rejects.toBeInstanceOf(OperationTimeoutError);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(started).toEqual([]);
  });

  test('a late tail of an answered held call waits for the request, and starts at once after it accepted', async () => {
    const started: string[] = [];
    const later = (ms: number, label: string) => { void new Promise(resolve => setTimeout(resolve, ms)).then(() => deferUntilResponse(() => started.push(label))); };
    const request = runAbandonable(() => holdWritesUntilSettled(async () => { later(10, 'tail'); later(60, 'after accept'); return 'answer'; }));
    await request.promise;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(started).toEqual([]);
    request.accept();
    expect(started).toEqual(['tail']);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(started).toEqual(['tail', 'after accept']);
  });

  test('writes no held call made pass through a request as before, inside a response scope too', async () => {
    const started: string[] = [];
    const { release } = await withResponseDeferral(async () => {
      await startsWritesOnSuccess(async () => {
        deferUntilResponse(() => started.push('deferred'));
        holdUntilSettled(() => started.push('hold-only'));
        return { isError: true };
      });
      expect(started).toEqual(['hold-only']);
    });
    expect(release()).toBe(1);
    expect(started).toEqual(['hold-only', 'deferred']);
  });

  test('a write no held call made still starts after the request gave up, as a timed-out SQL read\'s late bump did', async () => {
    const started: string[] = [];
    await expect(withHeldTimeout(async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      deferUntilResponse(() => started.push('late'));
      holdUntilSettled(() => started.push('late hold-only'));
      return 'late';
    }, 5, 'gbrain search')).rejects.toBeInstanceOf(OperationTimeoutError);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(started).toEqual(['late', 'late hold-only']);
  });

  test('writes no held call made pass through nested requests too, as an enforced CLI read\'s SQL writes did', async () => {
    const started: string[] = [];
    const sqlRead = (label: string, isError: boolean) => startsWritesOnSuccess(async () => {
      deferUntilResponse(() => started.push(label));
      holdUntilSettled(() => started.push(`${label} hold-only`));
      return { isError };
    });
    await withHeldTimeout(async () => { await sqlRead('answer', false); expect(started).toEqual(['answer', 'answer hold-only']); return 'ok'; }, 1_000, 'gbrain search');
    await withHeldTimeout(() => sqlRead('over cap', true), 1_000, 'gbrain search');
    await expect(withHeldTimeout(async () => { await new Promise(resolve => setTimeout(resolve, 30)); return sqlRead('late', false); }, 5, 'gbrain search'))
      .rejects.toBeInstanceOf(OperationTimeoutError);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(started).toEqual(['answer', 'answer hold-only', 'over cap', 'over cap hold-only', 'late', 'late hold-only']);
  });

  test('an accepted inner request hands its writes to an outer one, which drops them when it fails', async () => {
    const started: string[] = [];
    const outer = runAbandonable(async () => { await startsWritesOnSuccess(async () => { await heldAnswer(started, 'inner'); return { isError: false }; }); });
    await outer.promise;
    expect(started).toEqual([]);
    outer.abandon();
    outer.accept();
    expect(started).toEqual([]);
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

  test('decide receipts touch the engine only once the held call answers, and a dropped one still settles', async () => {
    const touched: string[] = [];
    const engine = new Proxy({}, { get: (_t, prop) => { touched.push(String(prop)); return async () => null; } }) as unknown as BrainEngine;
    const input = { slot: 'retrieval', mode: 'shadow', callSite: 'test', lane: 'fast', provider: 'none', questions: [], state: {} } as never;
    let receipt: Promise<void> | undefined;
    await expect(runSearchOp(rustEngine, async () => { receipt = writeReceipts(engine, input); throw refused(); })).rejects.toThrow('refused');
    expect(await Promise.race([receipt!.then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('pending'), 50))])).toBe('settled');
    await tick();
    expect(touched).toEqual([]);
    await runSearchOp(rustEngine, async () => { void writeReceipts(engine, input); expect(touched).toEqual([]); });
    await tick();
    expect(touched.length).toBeGreaterThan(0);
  });

  test('the drain waits for a receipt a held call released as it answered, so no second flush is needed', async () => {
    __resetDecideStoreForTests();
    const inserted: unknown[] = [];
    let salt: (value: string) => void = () => {};
    const engine = {
      ensureDecideState: () => new Promise<string>(resolve => { salt = resolve; }),
      insertDecideReceipts: async (rows: unknown[]) => { inserted.push(...rows); },
      insertDecideSpend: async () => {},
    } as unknown as BrainEngine;
    const input = { slot: 'retrieval', mode: 'shadow', callSite: 'test', lane: 'fast', provider: 'none', questions: [{ id: 'q1', kind: 'k', instructions: 'i' }], state: {}, outcomes: {} } as never;
    await runSearchOp(rustEngine, async () => { void writeReceipts(engine, input); });
    const drained = drainDecideWrites(2_000, 'exit');
    await tick();
    salt('a'.repeat(64));
    expect(await drained).toEqual({ unfinished: 0 });
    expect(inserted).toHaveLength(1);
    __resetDecideStoreForTests();
  });

  const receiptEngine = (inserted: unknown[], insert: () => Promise<void> = async () => {}) => ({
    ensureDecideState: async () => 'b'.repeat(64),
    insertDecideReceipts: async (rows: unknown[]) => { await insert(); inserted.push(...rows); },
    insertDecideSpend: async () => {},
  }) as unknown as BrainEngine;
  const receiptInput = (n: number) => ({ slot: 'retrieval', mode: 'shadow', callSite: 'test', lane: 'fast', provider: 'none', state: {}, outcomes: {},
    questions: Array.from({ length: n }, (_, i) => ({ id: `q${i}`, kind: 'k', instructions: 'i' })) }) as never;

  test('the exit drain writes every receipt, those built while a batch-threshold insert runs included', async () => {
    __resetDecideStoreForTests();
    const inserted: unknown[] = [];
    const engine = receiptEngine(inserted, () => new Promise(resolve => setTimeout(resolve, 30)));
    for (const n of [50, 50, 50, 50, 1]) void writeReceipts(engine, receiptInput(n));
    expect(await drainDecideWrites(2_000, 'exit')).toEqual({ unfinished: 0 });
    expect(inserted).toHaveLength(201);
    __resetDecideStoreForTests();
  });

  test('the disconnect drain waits for an insert a receipt build started, and reports it unfinished while it runs', async () => {
    __resetDecideStoreForTests();
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const inserted: unknown[] = [];
    void writeReceipts(receiptEngine(inserted, () => gate), receiptInput(200));
    try {
      expect(await drainDecideWrites(40, 'disconnect')).toEqual({ unfinished: 1 });
      expect(inserted).toHaveLength(0);
    } finally {
      open();
      expect(await drainDecideWrites(2_000, 'disconnect')).toEqual({ unfinished: 0 });
      expect(inserted).toHaveLength(200);
      __resetDecideStoreForTests();
    }
  });

  test('a receipt build that never finishes does not keep a ready receipt from the exit flush', async () => {
    __resetDecideStoreForTests();
    let finish!: () => void;
    const inserted: unknown[] = [];
    await writeReceipts(receiptEngine(inserted), receiptInput(1));
    trackReceiptBuild(new Promise<void>(resolve => { finish = resolve; }));
    try {
      expect(await drainDecideWrites(20, 'exit')).toEqual({ unfinished: 1 });
      expect(inserted).toHaveLength(1);
    } finally {
      finish();
      await flushDecideWrites();
      __resetDecideStoreForTests();
    }
  });

  test('a paid decide call\'s spend row is kept when the held call then refuses: money spent is always recorded', async () => {
    __resetDecideStoreForTests();
    const spent: unknown[] = [];
    const engine = { insertDecideSpend: async (rows: unknown[]) => { spent.push(...rows); }, insertDecideReceipts: async () => {} } as unknown as BrainEngine;
    await expect(runSearchOp(rustEngine, async () => {
      recordSpend(engine, { request_id: 'r1', slot: 'retrieval', provider: 'p', lane: 'fast', remote: false, input_tokens: 1, cost_usd: 0.01, outcome: 'ok' } as never);
      throw refused();
    })).rejects.toThrow('refused');
    expect(await drainDecideWrites(2_000, 'exit')).toEqual({ unfinished: 0 });
    expect(spent).toHaveLength(1);
    __resetDecideStoreForTests();
  });

  test('a receipt build that never finishes in time does not keep a paid call\'s spend row from the exit flush', async () => {
    __resetDecideStoreForTests();
    let finish!: () => void;
    const spent: unknown[] = [];
    const engine = { insertDecideSpend: async (rows: unknown[]) => { spent.push(...rows); } } as unknown as BrainEngine;
    trackReceiptBuild(new Promise<void>(resolve => { finish = resolve; }));
    recordSpend(engine, { request_id: 'paid', slot: 'retrieval', provider: 'p', lane: 'fast', remote: false, input_tokens: 1, cost_usd: 0.01, outcome: 'ok' } as never);
    try {
      expect(await drainDecideWrites(20, 'exit')).toEqual({ unfinished: 1 });
      expect(spent).toHaveLength(1);
    } finally {
      finish();
      await flushDecideWrites();
      __resetDecideStoreForTests();
    }
  });

  test('withRustSearchOp sets the op\'s page policy only when asked, and holds nothing', () => {
    const started: string[] = [];
    expect(withRustSearchOp(true, () => { deferUntilResponse(() => started.push('now')); return inRustSearchOp(); })).toBe(true);
    expect(withRustSearchOp(false, () => inRustSearchOp())).toBe(false);
    expect(started).toEqual(['now']);
  });
});
