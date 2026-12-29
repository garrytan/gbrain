/**
 * #12783: an engine whose connect fails is held by nothing. createEngine puts each engine's chat-usage sink on a process
 * stack that only disconnect() cleared, and no caller disconnects an engine that never connected, so a degraded serve
 * kept every engine its reconnect attempts built, and a failed secondary engine sat on top of the live one's sink.
 */
import { expect, test } from 'bun:test';
import { __chatUsageSinkCountForTests } from '../src/core/ai/chat-usage.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { EngineConfig } from '../src/core/types.ts';

const unreachable: EngineConfig = { engine: 'postgres', database_url: 'postgres://nobody@127.0.0.1:1/gbrain_test_unreachable' };

test('engines whose connect failed leave the chat-usage sink stack', async () => {
  const before = __chatUsageSinkCountForTests();
  for (let i = 0; i < 3; i++) await expect((await createEngine(unreachable)).connect(unreachable)).rejects.toThrow();
  expect(__chatUsageSinkCountForTests()).toBe(before);
});

test('an engine that connects holds one place, and gives it up on disconnect', async () => {
  const before = __chatUsageSinkCountForTests();
  const engine = await createEngine({ engine: 'pglite' });
  await engine.connect({});
  expect(__chatUsageSinkCountForTests()).toBe(before + 1);
  await engine.disconnect();
  expect(__chatUsageSinkCountForTests()).toBe(before);
});

for (const order of ['connect first', 'disconnect first'] as const) test(`a disconnect that overlaps a connect leaves the previous sink active; a later connect takes the place back (${order})`, async () => {
  const before = __chatUsageSinkCountForTests();
  const engine = await createEngine({ engine: 'pglite' });
  if (order === 'connect first') await Promise.all([engine.connect({}), engine.disconnect()]);
  else { await engine.connect({}); await Promise.allSettled([engine.disconnect(), engine.connect({})]); }
  expect(__chatUsageSinkCountForTests()).toBe(before);
  await engine.connect({});
  expect(__chatUsageSinkCountForTests()).toBe(before + 1);
  await engine.disconnect();
  expect(__chatUsageSinkCountForTests()).toBe(before);
});

test('a disconnect that fails after an overlapping connect still leaves the previous sink active', async () => {
  const before = __chatUsageSinkCountForTests();
  const disconnect = PGLiteEngine.prototype.disconnect;
  PGLiteEngine.prototype.disconnect = async function () { await disconnect.call(this); throw new Error('the close passed its deadline'); };
  try {
    const engine = await createEngine({ engine: 'pglite' });
    const [opened, closed] = await Promise.allSettled([engine.connect({}), engine.disconnect()]);
    expect([opened.status, closed.status]).toEqual(['fulfilled', 'rejected']);
    expect(__chatUsageSinkCountForTests()).toBe(before);
  } finally { PGLiteEngine.prototype.disconnect = disconnect; }
});
