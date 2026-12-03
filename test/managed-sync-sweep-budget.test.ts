/**
 * #10644: a small managed sync costs the same number of the statements the issue named whether the host owns 2 sources
 * or 26 and whether the synced source holds 10 pages or 60 (PGLite). Before the fix the resident segment sweep that
 * every sync's consumer runs swept each owned source in its own coordinated write: a managed-mode read, a transaction,
 * the write context and two manifest deletes per source, so a 4-file sync on a host owning hundreds of sources made
 * thousands of round trips.
 * Fails when: any of those statements grows with the owned sources or the source's pages.
 * Seams: the PGLite statement counter (test/helpers/statement-counter.ts).
 * Postgres twin: test/e2e/managed-sync-sweep-budget.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { countPgliteStatements } from './helpers/statement-counter.ts';
import { namedCounts, prepareOwnedSources } from './helpers/managed-sync-sweep-budget.ts';
import { withEnv } from './helpers/with-env.ts';

const SHAPES = { small: { sources: 2, pages: 10 }, large: { sources: 26, pages: 60 } } as const;
type Shape = keyof typeof SHAPES;

const home = mkdtempSync(join(tmpdir(), 'gbrain-sweep-budget-'));
const engines = new Map<Shape, PGLiteEngine>();
beforeAll(async () => {
  for (const shape of Object.keys(SHAPES) as Shape[]) {
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    engines.set(shape, engine);
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines.values()) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  rmSync(home, { recursive: true, force: true });
});

async function measure(shape: Shape): Promise<Record<string, number>> {
  return withEnv({ GBRAIN_HOME: join(home, `home-${shape}`) }, async () => {
    const engine = engines.get(shape)!;
    const run = await prepareOwnedSources(engine, join(home, shape), SHAPES[shape]);
    const counter = countPgliteStatements(engine);
    try {
      const result = await run();
      expect(result.status).toBe('synced');
      expect(result.modified).toBe(2);
      await disposePersistenceConsumer(engine);
    } finally { counter.stop(); }
    return namedCounts(counter.records);
  });
}

describe('managed sync statement count against owned sources (PGLite)', () => {
  test('a two-file sync runs the named statements as often at 26 owned sources and 60 pages as at 2 and 10', async () => {
    const small = await measure('small');
    const large = await measure('large');
    expect(small.manifest_sweep).toBeGreaterThan(0);
    const grown = Object.keys(small).filter(name => large[name]! > small[name]!).map(name => ({ name, small: small[name], large: large[name] }));
    expect(grown).toEqual([]);
  }, 300_000);
});
