/**
 * #10644: the Postgres twin of test/managed-sync-sweep-budget.test.ts. A small managed sync runs the statements the issue
 * named as often when the host owns 26 sources and the synced source holds 60 pages as at 2 and 10, counted at the
 * socket by the env-gated wire trace (src/core/sql-trace.ts). Before the fix the resident segment sweep every sync's
 * consumer runs swept each owned source in its own coordinated write (a managed-mode read, a transaction, the write
 * context and two manifest deletes per source).
 * Fails when: any of those statements grows with the owned sources or the source's pages.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { readSqlTrace } from '../helpers/statement-counter.ts';
import { namedCounts, prepareOwnedSources } from '../helpers/managed-sync-sweep-budget.ts';
import { withEnv } from '../helpers/with-env.ts';

const SHAPES = { small: { sources: 2, pages: 10 }, large: { sources: 26, pages: 60 } } as const;
type Shape = keyof typeof SHAPES;

const home = mkdtempSync(join(tmpdir(), 'gbrain-sweep-budget-pg-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function measure(shape: Shape): Promise<Record<string, number>> {
  const trace = join(home, `trace-${shape}.jsonl`);
  return withEnv({ GBRAIN_SQL_TRACE: trace, GBRAIN_SQL_TRACE_LABEL: 'sweep-budget', GBRAIN_HOME: join(home, `home-${shape}`) }, async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 6);
    try {
      const run = await prepareOwnedSources(pg.engine, join(home, shape), SHAPES[shape]);
      const started = performance.timeOrigin + performance.now();
      const result = await run();
      expect(result.status).toBe('synced');
      expect(result.modified).toBe(2);
      await disposePersistenceConsumer(pg.engine);
      const ended = performance.timeOrigin + performance.now();
      // The trace flushes every second: read until two reads a flush apart agree.
      let counts = namedCounts([]);
      for (let i = 0; i < 20; i++) {
        await Bun.sleep(1100);
        const next = namedCounts(readSqlTrace(trace).filter(record => record.t >= started && record.t <= ended));
        if (i > 0 && JSON.stringify(next) === JSON.stringify(counts)) break;
        counts = next;
      }
      return counts;
    } finally {
      await disposePersistenceConsumer(pg.engine);
      await pg.close();
    }
  });
}

const d = hasDatabase() ? describe : describe.skip;
d('managed sync statement count against owned sources (Postgres)', () => {
  test('a two-file sync runs the named statements as often at 26 owned sources and 60 pages as at 2 and 10', async () => {
    const small = await measure('small');
    const large = await measure('large');
    expect(small.manifest_sweep).toBeGreaterThan(0);
    const grown = Object.keys(small).filter(name => large[name]! > small[name]!).map(name => ({ name, small: small[name], large: large[name] }));
    expect(grown).toEqual([]);
  }, 300_000);
});
