/**
 * An engine whose first connect fails leaves the chat-usage sink stack as it found it; a connected engine keeps its
 * entry across a failed reconnect and gives it up on disconnect.
 *
 * createEngine puts every engine's usage sink on a module-level stack (#4218, #4480) and took it off only in
 * engine.disconnect(). connectEngine, a degraded serve's reconnect attempts and a mount's open never disconnect an
 * engine whose connect threw, so every failed attempt left its engine on the stack for the life of the process: a
 * serve whose database refused its password held one more engine every few seconds while clients kept calling.
 *
 * Regression that fails it on the base branch: the engines whose connect failed stay on the stack.
 *
 * Serial: mock.module replaces the engine constructor.
 */
import { describe, expect, mock, test } from 'bun:test';
import * as realConstruct from '../src/core/engine-construct.ts';
import { __chatUsageSinkCountForTests } from '../src/core/ai/chat-usage.ts';

/** How the next connect calls of the fake engine end, in order; an empty plan connects. */
let plan: Array<'ok' | 'fail'> = [];
const passthrough = { ...realConstruct };
mock.module('../src/core/engine-construct.ts', () => ({
  ...passthrough,
  constructEngine: async () => ({
    kind: 'postgres',
    connect: async () => {
      if ((plan.shift() ?? 'ok') === 'fail') throw new Error('password authentication failed for user "lab"');
    },
    disconnect: async () => {},
    executeRaw: async () => [],
    getConfig: async () => null,
  }),
}));
const { createEngine } = await import('../src/core/engine-factory.ts');
const config = { engine: 'postgres', database_url: 'postgres://lab@192.0.2.1:5432/gbrain_synthetic_test' } as const;

describe('createEngine and the chat-usage sink stack', () => {
  test('an engine whose connect fails is taken off the stack', async () => {
    const before = __chatUsageSinkCountForTests();
    plan = ['fail'];
    const engine = await createEngine(config);
    await expect(engine.connect(config)).rejects.toThrow('password authentication failed');
    expect(__chatUsageSinkCountForTests()).toBe(before);
  });

  test('fifty failed reconnect attempts, each with a new engine, leave none of them on the stack', async () => {
    const before = __chatUsageSinkCountForTests();
    for (let i = 0; i < 50; i++) {
      plan = ['fail'];
      const engine = await createEngine(config);
      await engine.connect(config).catch(() => {});
    }
    expect(__chatUsageSinkCountForTests()).toBe(before);
  });

  test('a retry that connects holds one entry until disconnect', async () => {
    const before = __chatUsageSinkCountForTests();
    plan = ['fail', 'ok'];
    const engine = await createEngine(config);
    await engine.connect(config).catch(() => {});
    await engine.connect(config);
    expect(__chatUsageSinkCountForTests()).toBe(before + 1);
    await engine.disconnect();
    expect(__chatUsageSinkCountForTests()).toBe(before);
  });

  test('a connected engine keeps its entry across a failed reconnect', async () => {
    const before = __chatUsageSinkCountForTests();
    plan = ['ok', 'fail'];
    const engine = await createEngine(config);
    await engine.connect(config);
    await expect(engine.connect(config)).rejects.toThrow();
    expect(__chatUsageSinkCountForTests()).toBe(before + 1);
    await engine.disconnect();
    expect(__chatUsageSinkCountForTests()).toBe(before);
  });
});
