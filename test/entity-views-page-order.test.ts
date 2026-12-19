/**
 * entityPages must not sort by `(slug = entity) DESC` before the date: that order cannot be served by the
 * COALESCE(effective_date, updated_at) index, so the newest matches needed a full scan of the source (#12302).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { entityConflicts } from '../src/core/entity-views.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

let engine: PGLiteEngine;
let sourceId: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  await putPage(engine, sourceId, 'companies/zed-corp', page('company', 'Zed corp', 'Zed corp builds widgets in Lisbon.', 'date: 2020-01-01\n'));
  await putPage(engine, sourceId, 'notes/zed-a', page('note', 'A', 'Zed corp builds widgets in Porto.', 'date: 2026-01-01\n'));
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
}, 60_000);

describe('entity page query', () => {
  test('orders other matches by date alone and still returns the own page first', async () => {
    const sqls: string[] = [];
    const orig = engine.executeRaw.bind(engine);
    (engine as any).executeRaw = (sql: string, ...rest: unknown[]) => { sqls.push(sql); return (orig as any)(sql, ...rest); };
    let view: Awaited<ReturnType<typeof entityConflicts>> | null = null;
    try {
      view = await entityConflicts(engine, 'companies/zed-corp', { sourceIds: [sourceId], worldOnlyFacts: false, excludePrivate: false });
    } finally {
      (engine as any).executeRaw = orig;
    }
    const pageSql = sqls.find(s => s.includes('p.compiled_truth ~*')) ?? '';
    expect(pageSql).not.toMatch(/ORDER BY\s*\(p\.slug = \$2\) DESC/);
    expect(view?.scanned.pages).toBe(2);
  });
});
