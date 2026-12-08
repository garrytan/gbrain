/**
 * readUnslottedTransitionRows must narrow to the requested (source_id, entity_slug) pairs
 * (index-backed, materialized) before the read policy's privacy anti-joins run, so a remote
 * (excludePrivate) caller never pays the anti-joins for every conversation fact in the brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readUnslottedTransitionRows } from '../src/core/search/fact-relevance.ts';

describe('readUnslottedTransitionRows entity-first plan shape', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
  });

  test('entity pairs are materialized ahead of the privacy policy', async () => {
    const seen: string[] = [];
    const spy = new Proxy(engine, {
      get(target, prop, recv) {
        if (prop === 'executeRaw') {
          return (sql: string, params?: unknown[]) => { seen.push(sql); return target.executeRaw(sql, params); };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as PGLiteEngine;
    const scope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
    const rows = await readUnslottedTransitionRows(spy, scope, [{ source_id: 'default', entity_slug: 'people/alice-example' }]);
    expect(rows).toEqual([]);
    expect(seen).toHaveLength(1);
    const sql = seen[0];
    const entityFilter = sql.search(/\(f\.source_id, f\.entity_slug\) IN \(SELECT \* FROM unnest/);
    const policy = sql.search(/NOT EXISTS|ANTI|private/i);
    expect(sql).toMatch(/AS MATERIALIZED/);
    expect(entityFilter).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf('AS MATERIALIZED')).toBeLessThan(entityFilter);
    expect(entityFilter).toBeLessThan(policy);
  });
});
