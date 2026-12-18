/**
 * #11991: schema step 46 normalizes every convertible legacy request log row
 * and leaves an unconvertible one as it is.
 *
 * Protects: v046 lifts `mcp_request_log.params` stored as a JSON string that
 * holds an object (`"{...}"`) to the object itself. Its filter admits every
 * string starting with `{`, including ones the jsonb cast rejects: a `\u0000`
 * escape (22P05) or malformed text (22P02). Such a string stays verbatim, its
 * convertible neighbours are converted, and a second pass changes nothing.
 * Fails when: one such string aborts the whole UPDATE (master: SQLSTATE 22P05,
 * the valid neighbour stays a string and the upgrade stops at step 46).
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL. The runner
 * case replays the migrations from version 45 on PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { v046 } from '../src/core/schema-migrations/v046-mcp-request-log-params-jsonb-normalize.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const NUL_ESCAPE = '{"q":"a\\u0000b"}';
const MALFORMED = '{not json';
const VALID = '{"op":"search","limit":3}';

async function seed(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('DELETE FROM mcp_request_log');
  for (const [operation, text] of [['nul', NUL_ESCAPE], ['malformed', MALFORMED], ['valid', VALID]]) {
    await engine.executeRaw('INSERT INTO mcp_request_log (operation, params) VALUES ($1, to_jsonb($2::text))', [operation, text]);
  }
}

async function rows(engine: BrainEngine): Promise<Record<string, { kind: string; text: string }>> {
  const out = await engine.executeRaw<{ operation: string; kind: string; text: string }>(
    `SELECT operation, jsonb_typeof(params) AS kind, CASE WHEN jsonb_typeof(params) = 'string' THEN params #>> '{}' ELSE params::text END AS text
       FROM mcp_request_log ORDER BY operation`);
  return Object.fromEntries(out.map(r => [r.operation, { kind: r.kind, text: r.text }]));
}

const EXPECTED = {
  malformed: { kind: 'string', text: MALFORMED },
  nul: { kind: 'string', text: NUL_ESCAPE },
  valid: { kind: 'object', text: '{"op": "search", "limit": 3}' },
};

for (const kind of testBackends()) describe(`#11991 v046 keeps unconvertible params and converts the rest (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const pgl = new PGLiteEngine();
      await pgl.connect({});
      await pgl.initSchema();
      engine = pgl;
      close = async () => { await pgl.disconnect(); };
    }
  }, 120_000);

  afterAll(async () => { await close(); }, 60_000);
  beforeEach(async () => { await seed(engine); });

  test('the step converts the valid string, leaves the \\u0000 and malformed ones verbatim, and a second pass changes nothing', async () => {
    await engine.transaction(tx => tx.executeRaw(v046.sql));
    expect(await rows(engine)).toEqual(EXPECTED);
    await engine.transaction(tx => tx.executeRaw(v046.sql));
    expect(await rows(engine)).toEqual(EXPECTED);
  }, 60_000);

  if (kind === 'pglite') {
    test('the runner, replaying from version 45, passes step 46 and reaches the latest version', async () => {
      await engine.setConfig('version', '45');
      await runMigrations(engine);
      expect(Number(await engine.getConfig('version'))).toBeGreaterThan(46);
      expect(await rows(engine)).toEqual(EXPECTED);
    }, 300_000);
  }
});
