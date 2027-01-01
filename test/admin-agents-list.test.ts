/**
 * GET /admin/api/agents — grouped recent-request-count rewrite.
 *
 * Pins response parity (all columns, ordering, spend fields untouched),
 * empty-client handling (no invalid ANY('{}') query), the 24h window boundary,
 * and the single grouped query shape (one fixed cutoff timestamp, parameterized
 * text[] lookup, no correlated mcp_request_log subqueries in the list queries).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mountAdminApi } from '../src/commands/serve-http-admin-api.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let server: Server;
let base: string;
let origExecuteRaw: typeof engine.executeRaw;
const sqlCalls: Array<{ sql: string; params?: unknown[] }> = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  origExecuteRaw = engine.executeRaw.bind(engine);
  (engine as unknown as { executeRaw: typeof engine.executeRaw }).executeRaw = (async (
    sql: string,
    params?: unknown[],
    opts?: unknown,
  ) => {
    sqlCalls.push({ sql: String(sql), params });
    return (origExecuteRaw as (s: string, p?: unknown[], o?: unknown) => Promise<unknown>)(sql, params, opts);
  }) as typeof engine.executeRaw;

  const app = express();
  const ctx = {
    engine,
    config: { engine: 'pglite' },
    sql: sqlQueryForEngine(engine),
    requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
    adminSessions: new Map(),
    sseClients: new Set(),
    oauthProvider: {},
    issuerUrl: new URL('http://127.0.0.1/'),
    mcpResourceUrl: new URL('http://127.0.0.1/mcp'),
  } as unknown as ServeHttpContext;
  mountAdminApi(app, ctx);
  server = app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 120_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(r => server.close(() => r()));
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  sqlCalls.length = 0;
});

async function seedOauth(opts: {
  id: string;
  name?: string;
  scope?: string;
  createdAt?: string;
  deleted?: boolean;
  tokenTtl?: number | null;
}): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO oauth_clients
       (client_id, client_name, client_secret_hash, scope, grant_types,
        redirect_uris, token_endpoint_auth_method, created_at, deleted_at,
        source_id, federated_read, token_ttl)
     VALUES ($1, $2, 'hash', $3, ARRAY['client_credentials'],
             ARRAY[]::text[], 'client_secret_post', $4, $5,
             'default', ARRAY['default'], $6)`,
    [
      opts.id,
      opts.name ?? opts.id,
      opts.scope ?? 'read write',
      opts.createdAt ?? '2026-01-02T03:04:05.000Z',
      opts.deleted ? new Date() : null,
      opts.tokenTtl ?? null,
    ],
  );
}

async function seedKey(opts: {
  name: string;
  scopes?: string[] | null;
  createdAt?: string;
  revoked?: boolean;
  lastUsedAt?: string | null;
}): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO access_tokens (name, token_hash, scopes, created_at, revoked_at, last_used_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      opts.name,
      `hash-${opts.name}`,
      opts.scopes ?? null,
      opts.createdAt ?? '2026-01-02T03:04:05.000Z',
      opts.revoked ? new Date() : null,
      opts.lastUsedAt ?? null,
    ],
  );
}

async function seedLog(tokenName: string, sqlInterval: string, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await engine.executeRaw(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, created_at)
       VALUES ($1, $1, 'query', 5, 'success', now() - (${sqlInterval}::interval))`,
      [tokenName],
    );
  }
}

const getAgents = async () => {
  const res = await fetch(`${base}/admin/api/agents`);
  return { status: res.status, body: await res.json() as any[] };
};

describe('GET /admin/api/agents grouped recent counts', () => {
  test('preserves exact response shape, ordering, fields, and counts for OAuth clients and legacy keys', async () => {
    await seedOauth({ id: 'oauth-active', name: 'Alpha', createdAt: '2026-01-03T00:00:00.000Z', tokenTtl: 3600 });
    await seedOauth({ id: 'oauth-revoked', name: 'Beta', createdAt: '2026-01-01T00:00:00.000Z', deleted: true });
    await seedKey({ name: 'key-active', createdAt: '2026-01-02T00:00:00.000Z' });
    await seedKey({ name: 'key-revoked', scopes: ['read'], createdAt: '2026-01-01T00:00:00.000Z', revoked: true });

    await seedLog('oauth-active', "'1 hour'", 2);
    await seedLog('oauth-active', "'25 hours'", 1);
    await seedLog('oauth-revoked', "'2 hours'", 1);
    await seedLog('key-active', "'3 hours'", 3);
    await seedLog('key-active', "'30 hours'", 1);
    await seedLog('unknown-token', "'1 hour'", 5);

    const { status, body } = await getAgents();
    expect(status).toBe(200);
    expect(body.map(r => r.name)).toEqual(['Alpha', 'Beta', 'key-active', 'key-revoked']);

    const oauthKeys = ['id', 'name', 'auth_type', 'grant_types', 'scope', 'source_id', 'federated_read', 'created_at', 'token_ttl', 'status', 'requests_today', 'last_used_at', 'total_requests'];
    const legacyKeys = ['id', 'name', 'auth_type', 'grant_types', 'created_at', 'token_ttl', 'status', 'last_used_at', 'requests_today', 'total_requests', 'scope', 'source_id', 'federated_read'];
    expect(Object.keys(body[0])).toEqual(oauthKeys);
    expect(Object.keys(body[1])).toEqual(oauthKeys);
    expect(Object.keys(body[2])).toEqual(legacyKeys);
    expect(Object.keys(body[3])).toEqual(legacyKeys);

    expect(body[0]).toMatchObject({
      id: 'oauth-active', name: 'Alpha', auth_type: 'oauth',
      grant_types: ['client_credentials'], scope: 'read write', source_id: 'default',
      federated_read: ['default'], created_at: '2026-01-03T00:00:00.000Z', token_ttl: 3600,
      status: 'active', requests_today: 2, total_requests: 3,
    });
    expect(typeof body[0].last_used_at).toBe('string');
    expect(body[1]).toMatchObject({
      id: 'oauth-revoked', name: 'Beta', auth_type: 'oauth', status: 'revoked',
      requests_today: 1, total_requests: 1,
    });
    expect(body[2]).toMatchObject({
      name: 'key-active', auth_type: 'api_key', grant_types: '{"bearer"}',
      created_at: '2026-01-02T00:00:00.000Z', token_ttl: null, status: 'active',
      requests_today: 3, total_requests: 4, scope: 'read write admin',
      source_id: null, federated_read: [],
    });
    expect(body[2].scopes).toBeUndefined();
    expect(body[3]).toMatchObject({
      name: 'key-revoked', status: 'revoked', requests_today: 0, total_requests: 0,
      scope: 'read', source_id: null, federated_read: [],
    });
  });

  test('returns [] for an empty client list without issuing an empty ANY array query', async () => {
    sqlCalls.length = 0;
    const { status, body } = await getAgents();
    expect(status).toBe(200);
    expect(body).toEqual([]);
    const recentCalls = sqlCalls.filter(c => c.sql.includes('WITH window_cutoff'));
    expect(recentCalls).toEqual([]);
    expect(sqlCalls.some(c => Array.isArray(c.params?.[0]) && (c.params[0] as unknown[]).length === 0)).toBe(false);
  });

  test('uses one fixed 24h cutoff for both client kinds and enforces the strict boundary', async () => {
    await seedOauth({ id: 'edge-client', createdAt: '2026-01-03T00:00:00.000Z' });
    await seedKey({ name: 'edge-key', createdAt: '2026-01-02T00:00:00.000Z' });

    for (const token of ['edge-client', 'edge-key']) {
      await seedLog(token, "'23 hours 59 minutes'", 1); // inside window
      await seedLog(token, "'1 hour'", 1); // inside window
      await seedLog(token, "'24 hours 1 minute'", 1); // outside window
      await seedLog(token, "'48 hours'", 1); // outside window
    }
    await seedLog('not-a-listed-token', "'1 minute'", 4);

    sqlCalls.length = 0;
    const { status, body } = await getAgents();
    expect(status).toBe(200);
    expect(body.map(r => [r.name, r.requests_today, r.total_requests])).toEqual([
      ['edge-client', 2, 4],
      ['edge-key', 2, 4],
    ]);

    const recentCalls = sqlCalls.filter(c => c.sql.includes('WITH window_cutoff'));
    expect(recentCalls.length).toBe(1);
    const query = recentCalls[0];
    expect(query.params).toEqual([['edge-client', 'edge-key']]);
    expect(query.sql).toContain('ANY($1::text[])');
    expect(query.sql).toContain('GROUP BY token_name');
    expect(query.sql).toMatch(/WITH window_cutoff AS \(SELECT now\(\) - interval '24 hours' AS since\)/);
    expect((query.sql.match(/now\(\)/g) ?? []).length).toBe(1);
    expect((query.sql.match(/interval '24 hours'/g) ?? []).length).toBe(1);
    // The per-kind list queries no longer carry correlated log subqueries.
    const oauthCall = sqlCalls.find(c => c.sql.includes('FROM oauth_clients c'));
    const keyCall = sqlCalls.find(c => c.sql.includes('FROM access_tokens a'));
    expect(oauthCall?.sql).not.toContain('mcp_request_log');
    expect(keyCall?.sql).not.toContain('mcp_request_log');
    expect(oauthCall?.sql).not.toContain('requests_today');
    expect(keyCall?.sql).not.toContain('requests_today');
  });
});
