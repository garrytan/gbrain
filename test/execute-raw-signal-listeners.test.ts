/**
 * A statement that has settled leaves nothing on the signal it was given. PGLite's
 * executeRaw raced the query against an abort listener and never removed the listener,
 * so a long-lived signal (a worker's shutdown signal, or any signal combined with one)
 * kept one listener per statement, and through it that statement's result rows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const STATEMENTS = 50;

function countedSignal(): { signal: AbortSignal; attached: () => number } {
  const { signal } = new AbortController();
  const live = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    if (type === 'abort') live.add(listener);
    add(type, listener, options);
  }) as AbortSignal['addEventListener'];
  signal.removeEventListener = ((type: string, listener: EventListener) => {
    if (type === 'abort') live.delete(listener);
    remove(type, listener);
  }) as AbortSignal['removeEventListener'];
  return { signal, attached: () => live.size };
}

for (const backend of testBackends()) {
  describe(`executeRaw with a long-lived signal (${backend})`, () => {
    let engine: BrainEngine;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 2 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
    }, 120_000);

    afterAll(async () => { await engine.disconnect(); });

    test('statements that answered hold no listener on it', async () => {
      const { signal, attached } = countedSignal();
      for (let i = 0; i < STATEMENTS; i++) {
        expect(await engine.executeRaw<{ n: number }>('SELECT $1::int AS n', [i], { signal })).toEqual([{ n: i }]);
      }
      expect(attached()).toBe(0);
    }, 120_000);

    test('statements that failed hold no listener on it', async () => {
      const { signal, attached } = countedSignal();
      for (let i = 0; i < STATEMENTS; i++) {
        await expect(engine.executeRaw('SELECT 1 / $1::int', [0], { signal })).rejects.toThrow(/division by zero/);
      }
      expect(attached()).toBe(0);
    }, 120_000);
  });
}
