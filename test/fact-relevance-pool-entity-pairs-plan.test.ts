import { describe, test, expect } from 'bun:test';
import { poolEntityPairs } from '../src/core/search/fact-relevance.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('poolEntityPairs plan', () => {
  test('runs under a custom plan with jit off, like the other pool arms', async () => {
    const calls: Array<{ sql: string; opts?: unknown }> = [];
    const tx = {
      executeRaw: async (sql: string, _p?: unknown[], opts?: unknown) => { calls.push({ sql, opts }); return []; },
    };
    const engine = {
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      executeRaw: async (sql: string, _p?: unknown[], opts?: unknown) => { calls.push({ sql, opts }); return []; },
    } as unknown as BrainEngine;
    await poolEntityPairs(engine, { sourceIds: ['default'], excludePrivate: true } as never, {});
    expect(calls.some(c => /force_custom_plan/.test(c.sql))).toBe(true);
    const select = calls.find(c => /SELECT DISTINCT f\.source_id/.test(c.sql));
    expect(select?.opts).toEqual({ jitOff: true });
  });
});
