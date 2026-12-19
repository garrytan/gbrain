/**
 * F4b: a busy persistence consumer refreshes stale PGLite planner statistics
 * in its upkeep, not only when it is idle. Every write the consumer publishes
 * (put_page, put_pages, managed connector runs) used to reach
 * maybeRefreshPlannerStats only through the idle maintenance, which runs at
 * most every 5 minutes and only with no work queued, so a stream of writes
 * planned against the statistics the brain had when the stream began and each
 * page cost more as the brain grew. Slow: 800 pages through put_pages.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __testing } from '../src/core/planner-stats.ts';

const putPages = operations.find(op => op.name === 'put_pages')!;
const PAGES = 800;
let engine: PGLiteEngine;

const ctx = (): OperationContext => ({
  engine, config: { engine: 'pglite', embedding_disabled: true } as any,
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
} as OperationContext);
const page = (i: number) => ({ slug: `notes/note-${i}`, content: `---\ntype: note\ntitle: Note ${i}\n---\n\nNote ${i} is about topic ${i % 37}.\n` });

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  __testing.hooks.onAnalyzed = undefined;
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

describe('busy consumer upkeep', () => {
  test('pages written through put_pages are analyzed while the stream is still writing', async () => {
    const analyzed: Array<{ reason: string; pages: number }> = [];
    __testing.hooks.onAnalyzed = async (eng, event) => {
      if (event.table !== 'pages') return;
      const [{ n }] = await eng.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
      analyzed.push({ reason: event.reason, pages: n });
    };

    for (let start = 0; start < PAGES; start += 50) {
      const pages = Array.from({ length: 50 }, (_, k) => page(start + k));
      const result = await putPages.handler(ctx(), { request_id: randomUUID(), pages }) as any;
      expect(result.counts).toMatchObject({ committed: 50, failed: 0 });
    }

    // The idle maintenance alone never got here: the queue always had work.
    expect(analyzed.filter(a => a.pages < PAGES).map(a => a.reason)).toContain('upkeep');
    const [{ n }] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stats WHERE schemaname = 'public' AND tablename = 'pages'");
    expect(n).toBeGreaterThan(0);
  }, 600_000);
});
