/**
 * MCP date arguments that are not dates.
 *
 * 1. Protects: they are refused as `invalid_params` naming the parameter; dates accepted today stay accepted.
 * 2. Fails when: "last week" or "2026-13-45" reaches SQL or `Date` and the tool answers `internal_error`
 *    ("Server-side failure, not a caller mistake"), so an agent does not correct the argument.
 * 3. Real seam: `dispatchToolCall` on PGLite (and Postgres with DATABASE_URL). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

/** Values for the required arguments; each call sends only those its tool declares (unknown keys are refused). */
const REQUIRED = { entity: 'people/alice-example', slug: 'people/alice-example', entity_slug: 'people/alice-example', name: 'alice', question: 'widgets', field: 'role', value: 'x', predicate: 'role', dimension: 'role', date: '2026-03-01' };

const CASES = [
  ['chronicle_day', 'date'], ['chronicle_on_this_day', 'date'], ['chronicle_since', 'date'], ['chronicle_last_seen', 'asof'],
  ['chronicle_backfill', 'since'], ['ontology_get', 'asof'], ['ontology_propose', 'valid_from'], ['ontology_propose', 'valid_to'],
  ['think', 'since'], ['think', 'until'], ['synthesize', 'since'], ['synthesize', 'until'], ['find_anomalies', 'since'],
] as const;

for (const backend of testBackends()) describe(`[${backend}] unreadable date arguments`, () => {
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

  const call = async (name: string, extra: Record<string, unknown>) => {
    const declared = operationsByName[name]!.params;
    const args = { ...Object.fromEntries(Object.entries(REQUIRED).filter(([key]) => declared[key]?.required)), ...extra };
    const res = await dispatchToolCall(engine as never, name, args, { remote: true, transport: 'stdio', sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true } as never });
    return { error: !!res.isError, text: res.content.map(c => (c as { text?: string }).text ?? '').join(' ') };
  };

  for (const [name, param] of CASES) {
    for (const value of ['last week', '2026-13-45']) {
      test(`${name}.${param} = "${value}" is the caller's mistake`, async () => {
        const out = await call(name, { [param]: value });
        expect(out.error).toBe(true);
        expect(out.text).toContain('"invalid_params"');
        expect(out.text).toContain(param);
        expect(out.text).not.toContain('internal');
      });
    }
  }

  test('dates accepted today still are', async () => {
    // PGLite hands the string to the database, which also reads words; postgres.js needs what `Date` reads.
    for (const [name, args] of [['chronicle_day', { date: backend === 'pglite' ? 'yesterday' : '2026-03-01' }], ['chronicle_since', { date: 'March 1, 2026' }], ['ontology_get', { asof: '2026-03-01T10:00:00Z' }], ['find_anomalies', { since: '2026-03-01' }]] as const) {
      expect([name, (await call(name, args)).error]).toEqual([name, false]);
    }
  });
});
