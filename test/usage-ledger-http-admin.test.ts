/**
 * Wave 1B (GST-5756): Loopback-only admin HTTP routes for usage ledger
 * (/admin/api/usage/{summary,sessions,sessions/:id,sessions/:id/timeseries,cache-health,runs,status})
 * reusing requireAdmin / GBRAIN_ADMIN_BOOTSTRAP_TOKEN unchanged.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { ingestUsageRecords, resolveUsageDbPath } from '../src/core/usage-ledger/index.ts';
import { WAVE1B_FIXTURES as FIXTURES } from './fixtures/usage-ledger/wave1b-contract-v1.fixtures.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-http-'));
const USAGE_HOME = join(ROOT, 'usage-home');
const BAD_SCHEMA_HOME = join(ROOT, 'bad-schema-home');

let engine: PGLiteEngine;
let loopbackServer: Server;
let loopbackBase: string;
let adminCookie: string;
let oauthToken: string;

let nonLoopbackServer: Server;
let nonLoopbackBase: string;
let nonLoopbackCookie: string;

let badSchemaServer: Server;
let badSchemaBase: string;
let badSchemaCookie: string;

beforeAll(async () => {
  mkdirSync(USAGE_HOME, { recursive: true });
  mkdirSync(join(BAD_SCHEMA_HOME, '.gbrain'), { recursive: true, mode: 0o700 });

  const nowTs = Date.now();
  const ocRunRef = 'openclaw:oc-run-101';
  const ocSessRef = 'agent:main:ghome:direct:owner';
  ingestUsageRecords([
    { ...FIXTURES.pricing_cases[0].event, timestamp_ms: nowTs - 60_000 },
    { ...FIXTURES.pricing_cases[3].event, timestamp_ms: nowTs - 30_000 },
    {
      contract_version: 'v1',
      record_type: 'agent_run',
      run_key: ocRunRef,
      harness: 'openclaw',
      client: 'ghome',
      agent_id: 'main',
      session_key: ocSessRef,
      trigger_kind: 'chat',
      status: 'completed',
      started_at_ms: nowTs - 65_000,
      ended_at_ms: nowTs - 60_000,
      duration_ms: 5000,
      error_code: null,
      input_tokens: 10000,
      output_tokens: 2000,
    },
  ], { gbrainHome: USAGE_HOME });

  // Create a too-new schema DB to verify 503 degraded response
  const badDb = new Database(resolveUsageDbPath({ gbrainHome: BAD_SCHEMA_HOME }));
  badDb.exec('PRAGMA user_version = 99;');
  badDb.close();

  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  // 1. Default loopback server (bind: 127.0.0.1)
  const app1 = express();
  loopbackServer = await new Promise(resolve => { const s = app1.listen(0, '127.0.0.1', () => resolve(s)); });
  const port1 = (loopbackServer.address() as { port: number }).port;
  loopbackBase = `http://127.0.0.1:${port1}`;
  const built1 = await buildServeHttpApp(app1, engine, {
    port: port1,
    bind: '127.0.0.1',
    tokenTtl: 3600,
    enableDcr: false,
    publicUrl: loopbackBase,
    usageGbrainHome: USAGE_HOME,
  });
  const login1 = await fetch(`${loopbackBase}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: built1.bootstrapToken }),
  });
  expect(login1.status).toBe(200);
  adminCookie = login1.headers.get('set-cookie')!.split(';')[0];

  // Register an OAuth client to verify OAuth bearer tokens are refused on /admin/api/usage/*
  const regRes = await fetch(`${loopbackBase}/admin/api/register-client`, {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'usage-oauth-test', scopes: 'read', grantTypes: ['client_credentials'] }),
  });
  const reg = await regRes.json() as { clientId: string; clientSecret: string };
  const tokRes = await fetch(`${loopbackBase}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: reg.clientId, client_secret: reg.clientSecret, scope: 'read' }),
  });
  oauthToken = ((await tokRes.json()) as { access_token: string }).access_token;

  // 2. Non-loopback configured server (bind: 0.0.0.0) — usage routes must refuse even with admin cookie
  const app2 = express();
  nonLoopbackServer = await new Promise(resolve => { const s = app2.listen(0, '127.0.0.1', () => resolve(s)); });
  const port2 = (nonLoopbackServer.address() as { port: number }).port;
  nonLoopbackBase = `http://127.0.0.1:${port2}`;
  const built2 = await buildServeHttpApp(app2, engine, {
    port: port2,
    bind: '0.0.0.0',
    tokenTtl: 3600,
    enableDcr: false,
    publicUrl: nonLoopbackBase,
    usageGbrainHome: USAGE_HOME,
  });
  const login2 = await fetch(`${nonLoopbackBase}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: built2.bootstrapToken }),
  });
  nonLoopbackCookie = login2.headers.get('set-cookie')!.split(';')[0];

  // 3. Loopback server pointing at too-new schema DB -> must return 503 degraded, never 200/$0.00
  const app3 = express();
  badSchemaServer = await new Promise(resolve => { const s = app3.listen(0, '127.0.0.1', () => resolve(s)); });
  const port3 = (badSchemaServer.address() as { port: number }).port;
  badSchemaBase = `http://127.0.0.1:${port3}`;
  const built3 = await buildServeHttpApp(app3, engine, {
    port: port3,
    bind: '127.0.0.1',
    tokenTtl: 3600,
    enableDcr: false,
    publicUrl: badSchemaBase,
    usageGbrainHome: BAD_SCHEMA_HOME,
  });
  const login3 = await fetch(`${badSchemaBase}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: built3.bootstrapToken }),
  });
  badSchemaCookie = login3.headers.get('set-cookie')!.split(';')[0];
}, 120_000);

afterAll(async () => {
  for (const s of [loopbackServer, nonLoopbackServer, badSchemaServer]) {
    await new Promise<void>(resolve => { s?.closeAllConnections?.(); s?.close(() => resolve()); });
  }
  await engine?.disconnect();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('Wave 1B loopback admin HTTP routes', () => {
  const routes = [
    '/admin/api/usage/summary',
    '/admin/api/usage/sessions',
    '/admin/api/usage/sessions/agent%3Amain%3Aghome%3Adirect%3Aowner',
    '/admin/api/usage/sessions/agent%3Amain%3Aghome%3Adirect%3Aowner/timeseries',
    '/admin/api/usage/cache-health',
    '/admin/api/usage/runs',
    '/admin/api/usage/status',
  ];

  test('unauthenticated and OAuth-bearer requests are refused with 401 on every usage admin route', async () => {
    for (const route of routes) {
      const unauth = await fetch(`${loopbackBase}${route}`);
      expect(unauth.status, `unauth ${route}`).toBe(401);

      const withOauth = await fetch(`${loopbackBase}${route}`, {
        headers: { Authorization: `Bearer ${oauthToken}` },
      });
      expect(withOauth.status, `oauth ${route}`).toBe(401);
    }
  });

  test('authenticated admin cookie on loopback returns exact --contract v1 JSON payloads', async () => {
    const summaryRes = await fetch(`${loopbackBase}/admin/api/usage/summary?days=30&tz=UTC`, { headers: { Cookie: adminCookie } });
    expect(summaryRes.status).toBe(200);
    const summaryJson = await summaryRes.json() as Record<string, any>;
    expect(summaryJson.ok).toBe(true);
    expect(summaryJson.contract_version).toBe('v1');
    expect(summaryJson.pricing_version).toBe('2026-12-09.v1');
    expect(summaryJson.summary.totals.hasUnknownPricing).toBe(true);
    expect(summaryJson.summary.totals.costUsd).toBeNull();
    expect(Math.abs(summaryJson.summary.totals.knownCostUsd - 0.121)).toBeLessThan(1e-9);

    const sessionsRes = await fetch(`${loopbackBase}/admin/api/usage/sessions?limit=10`, { headers: { Cookie: adminCookie } });
    expect(sessionsRes.status).toBe(200);
    const sessionsJson = await sessionsRes.json() as Record<string, any>;
    expect(sessionsJson.sessions).toHaveLength(2);

    const tsRes = await fetch(`${loopbackBase}/admin/api/usage/sessions/agent%3Amain%3Aghome%3Adirect%3Aowner/timeseries?maxPoints=50`, { headers: { Cookie: adminCookie } });
    expect(tsRes.status).toBe(200);
    const tsJson = await tsRes.json() as Record<string, any>;
    expect(tsJson.series.points).toHaveLength(1);

    const chRes = await fetch(`${loopbackBase}/admin/api/usage/cache-health?days=30`, { headers: { Cookie: adminCookie } });
    expect(chRes.status).toBe(200);
    expect(((await chRes.json()) as Record<string, any>).cache_health.measured_events).toBe(2);

    const runsRes = await fetch(`${loopbackBase}/admin/api/usage/runs?limit=10`, { headers: { Cookie: adminCookie } });
    expect(runsRes.status).toBe(200);
    expect(((await runsRes.json()) as Record<string, any>).runs).toHaveLength(1);

    const statusRes = await fetch(`${loopbackBase}/admin/api/usage/status`, { headers: { Cookie: adminCookie } });
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as Record<string, any>).schema_version).toBe(1);
  });

  test('proxied/forwarded headers (X-Forwarded-For, Forwarded) are refused with 403 on loopback /admin/api/usage/*', async () => {
    const headerCases: Array<Record<string, string>> = [
      { Cookie: adminCookie, 'X-Forwarded-For': '10.0.0.10' },
      { Cookie: adminCookie, 'X-Forwarded-For': '' },
      { Cookie: adminCookie, 'X-Forwarded-Proto': 'https' },
      { Cookie: adminCookie, Forwarded: 'for=10.0.0.10' },
      { Cookie: adminCookie, 'CF-Connecting-IP': '10.0.0.10' },
    ];
    for (const headers of headerCases) {
      const res = await fetch(`${loopbackBase}/admin/api/usage/summary`, { headers });
      expect(res.status).toBe(403);
      const body = await res.json() as Record<string, any>;
      expect(body).toMatchObject({
        ok: false,
        contract_version: 'v1',
        degraded: true,
        code: 'usage_ledger_unavailable',
      });
    }
  });

  test('non-loopback bind (0.0.0.0) refuses /admin/api/usage/* with 403 even with valid admin cookie', async () => {
    const res = await fetch(`${nonLoopbackBase}/admin/api/usage/summary`, { headers: { Cookie: nonLoopbackCookie } });
    expect(res.status).toBe(403);
    const body = await res.json() as Record<string, any>;
    expect(body).toMatchObject({
      ok: false,
      contract_version: 'v1',
      degraded: true,
      code: 'usage_ledger_unavailable',
    });
  });

  test('too-new schema returns 503 with usage_schema_too_new degraded envelope (never 200/$0.00)', async () => {
    const res = await fetch(`${badSchemaBase}/admin/api/usage/summary`, { headers: { Cookie: badSchemaCookie } });
    expect(res.status).toBe(503);
    const body = await res.json() as Record<string, any>;
    expect(body).toMatchObject({
      ok: false,
      contract_version: 'v1',
      degraded: true,
      code: 'usage_schema_too_new',
    });
  });
});
