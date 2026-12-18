/**
 * MCP numeric arguments the database or the date arithmetic cannot take (huge, fractional ids).
 *
 * 1. Protects: they are refused as `invalid_params` naming the parameter, and values accepted today stay accepted.
 * 2. Fails when: they reach SQL or `Date` and the tool answers `internal_error` ("Server-side failure, not a caller
 *    mistake") with "invalid input syntax for type bigint" / "out of range" / "Invalid Date".
 * 3. Real seam: `dispatchToolCall` on PGLite (and Postgres with DATABASE_URL). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { findInvalidParam } from '../src/mcp/validate-params.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

test('every numeric parameter of every operation refuses 1e21', () => {
  const accepted = operations.flatMap(op => Object.entries(op.params)
    .filter(([, def]) => (def.type === 'number' || def.type === 'integer') && !def.anyOf)
    .filter(([key]) => findInvalidParam({ ...op, params: { [key]: op.params[key]! } }, { [key]: 1e21 }) === null)
    .map(([key]) => `${op.name}.${key}`));
  expect(accepted).toEqual([]);
});

for (const backend of testBackends()) describe(`[${backend}] numeric tool arguments`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') {
      const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = pg.engine;
      close = pg.close;
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice.' });
  }, 120_000);
  afterAll(async () => { await close(); });

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await dispatchToolCall(engine as never, name, args, { remote: true, transport: 'stdio', sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true } as never });
    return { error: !!res.isError, text: res.content.map(c => (c as { text?: string }).text ?? '').join(' ') };
  };
  const slug = 'people/alice-example';

  for (const [name, param, args] of [
    ['list_pages', 'offset', { offset: 1e21 }],
    ['get_timeline', 'limit', { slug, limit: 1e21 }],
    ['traverse_graph', 'depth', { slug, depth: 1.5 }],
    ['get_job', 'id', { id: 1.5 }],
    ['cancel_job', 'id', { id: 3_000_000_000 }],
    ['search_exact', 'after', { phrase: 'Alice', after: 3_000_000_000 }],
    ['get_chunks', 'from_index', { slug, from_index: 3_000_000_000 }],
    ['get_write_attribution', 'take', { slug, take: 3_000_000_000 }],
    ['get_page', 'around_chunk_id', { slug, around_chunk_id: 3_000_000_000 }],
    ['get_recent_salience', 'days', { days: 3_000_000_000 }],
    ['find_anomalies', 'lookback_days', { lookback_days: 3_000_000_000 }],
    ['volunteer_chronicle', 'days', { days: 3_000_000_000 }],
    ['volunteer_chronicle', 'limit', { limit: 1.5 }],
  ] as const) {
    test(`${name}.${param} is refused as the caller's mistake`, async () => {
      const out = await call(name, args);
      expect(out.error).toBe(true);
      expect(out.text).toContain('"invalid_params"');
      expect(out.text).toContain(param);
      expect(out.text).not.toContain('internal_error');
    });
  }

  test('fractions that work today still work', async () => {
    for (const [name, args] of [['list_pages', { offset: 1.5 }], ['takes_list', { offset: 1.5 }], ['get_recent_salience', { days: 1.5 }], ['find_anomalies', { lookback_days: 1.5 }], ['volunteer_chronicle', { days: 1.5 }]] as const) {
      expect([name, (await call(name, args)).error]).toEqual([name, false]);
    }
  });
});
