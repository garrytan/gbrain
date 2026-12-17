import { afterEach, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writeReceipts } from '../../src/core/ai/decide/receipts.ts';
import {
  __resetDecideStoreForTests, drainDecideWrites, flushDecideWrites, receiptSalt, recordSpend,
  type ReceiptRow, type SpendRow,
} from '../../src/core/ai/decide/store.ts';

afterEach(__resetDecideStoreForTests);

function brain() {
  const salt = Promise.withResolvers<string>();
  const receipts: string[] = [];
  const spend: string[] = [];
  const engine = {
    ensureDecideState: () => salt.promise,
    insertDecideReceipts: async (rows: ReceiptRow[]) => { receipts.push(...rows.map(r => r.call_site)); },
    insertDecideSpend: async (rows: SpendRow[]) => { spend.push(...rows.map(r => r.request_id)); },
  } as unknown as BrainEngine;
  const emit = (callSite: string, count = 1) => writeReceipts(engine, {
    slot: 'evidence', mode: 'on', callSite, lane: 'hot', provider: 'fixture', remote: true,
    questions: Array.from({ length: count }, (_, i) => ({ id: String(i), kind: 'noul' as const, instructions: 'q', inputs: {} })),
    state: {}, outcomes: {}, fallbackOutcome: 'kept',
  });
  const charge = (request_id: string) => recordSpend(engine, {
    request_id, slot: 'evidence', provider: 'fixture', lane: 'hot', remote: true,
    input_tokens: 2, cost_usd: 0.1, outcome: 'ok',
  });
  return { engine, receipts, spend, salt, emit, charge };
}

test('exit accounts for fire-and-forget receipt assembly, not just the salt or queued rows', async () => {
  const a = brain();
  void a.emit('cold');
  const draining = drainDecideWrites(500, 'exit');
  await Bun.sleep(0);
  a.salt.resolve('salt');
  expect(await draining).toEqual({ unfinished: 0 });
  expect(a.receipts).toEqual(['cold']);
  await receiptSalt(a.engine);
  void a.emit('warm');
  await a.emit('awaited');
  expect(a.receipts).toEqual(['cold']);
  await drainDecideWrites(500, 'exit');
  expect(a.receipts).toEqual(['cold', 'warm', 'awaited']);
});

test('exit drains spend arriving during the last insert exactly once', async () => {
  const a = brain();
  const write = a.engine.insertDecideSpend;
  a.engine.insertDecideSpend = async rows => {
    if (rows[0]!.request_id === 'first') a.charge('second');
    await write(rows);
  };
  a.charge('first');
  expect(a.spend).toEqual([]);
  expect(await drainDecideWrites(500, 'exit')).toEqual({ unfinished: 0 });
  expect(a.spend).toEqual(['first', 'second']);
  await drainDecideWrites(500, 'exit');
  expect(a.spend).toEqual(['first', 'second']);
});

test('a new brain and a handoff that start during a flush both belong to this exit', async () => {
  const a = brain();
  const b = brain();
  const write = a.engine.insertDecideSpend;
  a.engine.insertDecideSpend = async rows => {
    if (rows[0]!.request_id === 'first') {
      await Promise.resolve();
      a.charge('handoff');
      b.charge('other');
    } else {
      await Bun.sleep(5);
    }
    await write(rows);
  };
  a.charge('first');
  expect(await drainDecideWrites(500, 'exit')).toEqual({ unfinished: 0 });
  expect(a.spend).toEqual(['first', 'handoff']);
  expect(b.spend).toEqual(['other']);
});

test('a blocked writer can synchronously enqueue work on a different brain', async () => {
  const a = brain();
  const b = brain();
  const gate = Promise.withResolvers<void>();
  a.engine.insertDecideSpend = async () => {
    b.charge('unblocked');
    await gate.promise;
  };
  a.charge('blocked');
  const drain = drainDecideWrites(500, 'exit');
  await Bun.sleep(0);
  const beforeRelease = b.spend.slice();
  gate.resolve();
  await drain;
  expect(beforeRelease).toEqual(['unblocked']);
});

test('a stalled builder cannot starve ready spend or another completed build, or insert after timeout', async () => {
  const a = brain();
  const b = brain();
  const slow = a.emit('slow', 200);
  a.charge('ready');
  const draining = drainDecideWrites(40, 'exit');
  b.salt.resolve('salt');
  await b.emit('other');
  expect(await draining).toEqual({ unfinished: 1 });
  a.salt.resolve('salt');
  await slow;
  expect(a.receipts).toEqual([]);
  expect(a.spend).toEqual(['ready']);
  expect(b.receipts).toEqual(['other']);
});

test('a timeout leaves no continuation to start another insert during disconnect', async () => {
  const a = brain();
  const gate = Promise.withResolvers<void>();
  a.engine.insertDecideSpend = async rows => {
    a.spend.push(...rows.map(r => r.request_id));
    await gate.promise;
  };
  a.charge('first');
  const previous = flushDecideWrites();
  a.charge('late');
  expect(await drainDecideWrites(15, 'exit')).toEqual({ unfinished: 1 });
  const disconnect = drainDecideWrites(500, 'disconnect');
  gate.resolve();
  await Promise.all([previous, disconnect]);
  expect(a.spend).toEqual(['first']);
});

test('a zero budget cannot start even the first insert', async () => {
  const a = brain();
  a.charge('first');
  expect(await drainDecideWrites(0, 'exit')).toEqual({ unfinished: 1 });
  expect(a.spend).toEqual([]);
});

test('disconnect does not grant expired CLI work a second budget', async () => {
  const a = brain();
  const building = a.emit('stalled', 200);
  expect(await drainDecideWrites(10, 'exit')).toEqual({ unfinished: 1 });
  const disconnect = drainDecideWrites(500, 'disconnect');
  a.salt.resolve('salt');
  expect(await disconnect).toEqual({ unfinished: 1 });
  await building;
  expect(a.receipts).toEqual([]);
  expect(await drainDecideWrites(500, 'disconnect')).toEqual({ unfinished: 0 });
});

test('an expired write on one brain cannot block another brain or earn a second exit budget', async () => {
  const a = brain();
  const b = brain();
  const gate = Promise.withResolvers<void>();
  a.engine.insertDecideSpend = () => gate.promise;
  a.charge('blocked');
  const writing = flushDecideWrites();
  expect(await drainDecideWrites(10, 'exit')).toEqual({ unfinished: 1 });
  b.charge('other');
  const explicit = flushDecideWrites();
  const second = drainDecideWrites(500, 'exit');
  const done = Promise.all([explicit, second]).then(() => 'settled');
  try {
    expect(await Promise.race([done, Bun.sleep(50).then(() => 'waiting')])).toBe('settled');
    expect(await second).toEqual({ unfinished: 1 });
    expect(b.spend).toEqual(['other']);
  } finally {
    gate.resolve();
    await Promise.all([writing, done]);
  }
});

test('disconnect waits without threshold or handoff inserts and leaves the writer reusable', async () => {
  const a = brain();
  const b = brain();
  a.salt.resolve('salt');
  await a.emit('buffered');
  const building = b.emit('threshold', 200);
  const disconnect = drainDecideWrites(500, 'disconnect');
  b.salt.resolve('salt');
  await Promise.all([disconnect, building]);
  expect(a.receipts).toEqual([]);
  expect(b.receipts).toEqual([]);
  await drainDecideWrites(500, 'exit');
  expect(a.receipts).toEqual(['buffered']);
  expect(b.receipts).toEqual(Array(200).fill('threshold'));
});

test('a new brain can auto-flush without triggering a late handoff from a disconnected brain', async () => {
  const a = brain();
  const b = brain();
  a.charge('old');
  await drainDecideWrites(500, 'disconnect');
  for (let i = 0; i < 200; i++) b.charge(String(i));
  expect(a.spend).toEqual([]);
  expect(b.spend).toEqual(Array.from({ length: 200 }, (_, i) => String(i)));
});

test('an explicit flush waits for another brain’s disconnect and writes the live brain’s rows', async () => {
  const a = brain();
  const b = brain();
  const gate = Promise.withResolvers<void>();
  a.engine.insertDecideSpend = () => gate.promise;
  a.charge('closing');
  const active = flushDecideWrites();
  const disconnect = drainDecideWrites(500, 'disconnect');
  b.charge('live');
  const explicit = flushDecideWrites();
  expect(b.spend).toEqual([]);
  gate.resolve();
  await explicit;
  expect(b.spend).toEqual(['live']);
  await Promise.all([active, disconnect]);
});

test('salt failure settles without blocking later writes', async () => {
  const a = brain();
  const building = a.emit('error');
  a.salt.reject(new Error('unavailable'));
  await building;
  a.charge('ok');
  expect(await drainDecideWrites(500, 'exit')).toEqual({ unfinished: 0 });
  expect(a.spend).toEqual(['ok']);
  expect(a.receipts).toEqual([]);
});
