/** Migration 46: request-log params that pre-v0.31.3 servers stored as a JSON-encoded string become objects. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v046 } from '../src/core/schema-migrations/v046-mcp-request-log-params-jsonb-normalize.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
});

describe('migration 46 normalizes mcp_request_log.params', () => {
  test('lifts pre-v0.31 string-shaped rows to objects', async () => {
    // Seed a row in the broken pre-v0.31 shape: a JSON-encoded object
    // stored as a string-typed JSONB. This is what postgres.js's loose
    // template-tag typing produced when `${JSON.stringify(obj)}` was
    // bound to a JSONB column without sql.json().
    const broken = JSON.stringify({ legacy: 'shape', op: 'search' });
    await engine.executeRaw(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, params)
       VALUES ($1, $2, $3, $4, $5, to_jsonb($6::text))`,
      ['legacy-token', 'legacy-agent', 'tools/call:legacy', 8, 'success', broken],
    );
    // Confirm the seed produced the broken shape (jsonb_typeof = 'string').
    const before = await engine.executeRaw<{ kind: string }>(
      `SELECT jsonb_typeof(params) AS kind FROM mcp_request_log
       WHERE operation = 'tools/call:legacy'`,
    );
    expect(before[0].kind).toBe('string');

    await engine.executeRaw(v046.sql);

    // After: real object, ->> reads the values.
    const after = await engine.executeRaw<{ kind: string; legacy: string; op: string }>(
      `SELECT jsonb_typeof(params) AS kind,
              params->>'legacy' AS legacy,
              params->>'op' AS op
       FROM mcp_request_log
       WHERE operation = 'tools/call:legacy'`,
    );
    expect(after[0].kind).toBe('object');
    expect(after[0].legacy).toBe('shape');
    expect(after[0].op).toBe('search');
  });

  test('idempotent — re-running on already-fixed rows is a no-op', async () => {
    // Run the migration a second time. The WHERE jsonb_typeof = 'string'
    // guard means already-object rows are skipped, so this should leave
    // the legacy row unchanged.
    await engine.executeRaw(v046.sql);
    const after = await engine.executeRaw<{ kind: string; legacy: string }>(
      `SELECT jsonb_typeof(params) AS kind, params->>'legacy' AS legacy
       FROM mcp_request_log WHERE operation = 'tools/call:legacy'`,
    );
    expect(after[0].kind).toBe('object');
    expect(after[0].legacy).toBe('shape');
  });
});
