import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v046 } from '../src/core/schema-migrations/v046-mcp-request-log-params-jsonb-normalize.ts';

let db: PGLiteEngine;
beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({});
  await db.initSchema();
});
afterAll(async () => { await db.disconnect(); });

test('v46 keeps unconvertible params text and normalizes neighbors', async () => {
  const values = [String.raw`{"label":"\u0000"}`, '{"label":"fern"}', '{', 'plain'];
  for (const value of values) {
    await db.executeRaw("INSERT INTO mcp_request_log(operation,params) VALUES ('list',to_jsonb($1::text))", [value]);
  }
  const run = () => db.executeRaw(v046.sql as string).then(() => null, (e: any) => e?.code ?? String(e?.message ?? e));
  const first = await run();
  const rows = await db.executeRaw('SELECT params FROM mcp_request_log ORDER BY id');
  expect(first).toBeNull();
  expect(rows.map((r: any) => r.params)).toEqual([values[0], { label: 'fern' }, '{', 'plain']);
  expect(await run()).toBeNull();
  const again = await db.executeRaw('SELECT params FROM mcp_request_log ORDER BY id');
  expect(again.map((r: any) => r.params)).toEqual(rows.map((r: any) => r.params));
});
