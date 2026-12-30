// `delta` promises what changed since the last wake, and `context_pack` takes the same `since`. A timeline entry is dated by its
// day, held as midnight UTC, so it is before any cursor taken later that day: only its save time tells that it is new.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) describe(kind, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const op = (name: string) => operations.find((o) => o.name === name)!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, params: Record<string, unknown>) => (await op(name).handler({
    engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default',
  } as OperationContext, params)) as Record<string, any>;
  const texts = (threads: Array<{ text: string }>) => threads.map((t) => t.text);
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  /** An instant with clear milliseconds on both sides, so a save before it and one after it never share its timestamp. */
  const between = async () => {
    await Bun.sleep(5);
    const at = new Date().toISOString();
    await Bun.sleep(5);
    return at;
  };

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); resetGateway(); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM session_context_state'); __resetHotMemoryCacheForTests(); });

  describe('an open-thread event saved after the cursor', () => {
    test('reaches the next wake of a session, dated today or some days back', async () => {
      const entities = 'people/alice-example';
      await call('put_page', { slug: entities, content: '# Alice Example\n\nRuns the pilot.' });
      await call('add_timeline_entry', { slug: entities, date: day(-1), summary: 'Asked for a quote' });
      await between();
      await call('delta', { session_id: 'heartbeat', entities }); // the first wake sets the cursor at now
      await between();
      await call('add_timeline_entry', { slug: entities, date: day(0), summary: 'Signed the pilot agreement' });
      await call('add_timeline_entry', { slug: entities, date: day(-3), summary: 'Visited the lab' });
      const wake = await call('delta', { session_id: 'heartbeat', entities });
      expect(texts(wake.threads)).toEqual(['Signed the pilot agreement', 'Visited the lab']);
      expect(wake.text).toContain('Signed the pilot agreement');
      expect(wake.text).not.toContain('Asked for a quote');
    });

    test('is not repeated once the cursor is past its save', async () => {
      const entities = 'people/charlie-example';
      await call('put_page', { slug: entities, content: '# Charlie Example\n\nRuns the shop.' });
      const before = await between();
      await call('add_timeline_entry', { slug: entities, date: day(0), summary: 'Opened the shop' });
      const after = await between();
      expect(texts((await call('delta', { since: before, entities })).threads)).toEqual(['Opened the shop']);
      expect(texts((await call('delta', { since: after, entities })).threads)).toEqual([]);
    });

    test('is in a context_pack asked for what is new since earlier today, with and without a budget', async () => {
      const entities = 'people/bob-example';
      await call('put_page', { slug: entities, content: '# Bob Example\n\nRuns the lab.' });
      await call('add_timeline_entry', { slug: entities, date: day(-1), summary: 'Opened the lab' });
      const since = await between();
      await call('add_timeline_entry', { slug: entities, date: day(0), summary: 'Moved the launch' });
      for (const budget of [{}, { budget_tokens: 4000 }]) {
        const pack = await call('context_pack', { entities, since, ...budget });
        expect(texts(pack.open_threads)).toEqual(['Moved the launch']);
        expect(pack.text).toContain('Moved the launch');
        expect(pack.text).not.toContain('Opened the lab');
      }
    });
  });

  describe('isThreadAfter', () => {
    const since = '2026-03-10T15:00:00Z';
    test('an event after the cursor or saved after it counts; one before it on both does not', async () => {
      const { isThreadAfter } = await import('../src/core/context/turn-context.ts');
      expect(isThreadAfter({ date: '2026-03-11T00:00:00.000Z' }, since)).toBe(true);
      expect(isThreadAfter({ date: '2026-03-10T00:00:00.000Z', recorded_at: '2026-03-10T15:01:00.000Z' }, since)).toBe(true);
      expect(isThreadAfter({ date: '2026-03-10T00:00:00.000Z', recorded_at: '2026-03-10T14:59:00.000Z' }, since)).toBe(false);
      expect(isThreadAfter({ date: '2026-03-10T00:00:00.000Z' }, since)).toBe(false);
      expect(isThreadAfter({ date: null, recorded_at: null }, since)).toBe(false);
    });
  });
});
