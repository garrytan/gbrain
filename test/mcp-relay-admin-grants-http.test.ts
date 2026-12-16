import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { closeRelayResources } from '../src/commands/serve-http-relay-admin.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  createRelayAuditSink,
  createSqliteAuditWriter,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
  type RelayAuditRecord,
  type RelayAuditSink,
} from '../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  type RelayStore,
} from '../src/mcp/relay-store.ts';
import { generateOpaqueId128, SCOPED_MAX_HTTP_BODY_BYTES } from '../src/mcp/scope-middleware.ts';

const L1_PREFIX = 'gbrain_l1_';
let engine: PGLiteEngine;
const servers: Server[] = [];
const stores: RelayStore[] = [];
const auditSinks: RelayAuditSink[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-relay-grants-http-'));
  tmpDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  for (const s of ['synth-botany', 'synth-rail']) {
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
  }
  await engine.executeRaw(
    'INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING',
    ['synth-owner-only', JSON.stringify({ owner_only: true })],
  );
  await engine.executeRaw(
    "INSERT INTO sources (id, name, archived, archived_at) VALUES ('synth-archived', 'synth-archived', true, NOW()) ON CONFLICT (id) DO NOTHING",
  );

  await engine.putPage('botany/fern-guide', {
    type: 'note',
    title: 'Fern Care Protocol',
    compiled_truth: 'Botany fact: fern fronds require 65 percent humidity and indirect morning light.',
    timeline: '',
    frontmatter: { visibility: 'public' },
  }, { sourceId: 'synth-botany' });
  await engine.putPage('botany/private-ledger', {
    type: 'note',
    title: 'Private Botany Ledger',
    compiled_truth: 'TOP SECRET BOTANY PRIVATE DATA DO NOT LEAK',
    timeline: '',
    frontmatter: { visibility: 'private' },
  }, { sourceId: 'synth-botany' });
  await engine.putPage('rail/timetable-north', {
    type: 'note',
    title: 'North Line Timetable',
    compiled_truth: 'Rail fact: North Line express departs platform 4 at 07:15 UTC on weekdays.',
    timeline: '',
    frontmatter: { visibility: 'public' },
  }, { sourceId: 'synth-rail' });
  await engine.putPage('rail/quarantined-bulletin', {
    type: 'note',
    title: 'Quarantined Rail Bulletin',
    compiled_truth: 'QUARANTINED RAIL SECRET MUST NEVER LEAK',
    timeline: '',
    frontmatter: { visibility: 'public', quarantine: true },
  }, { sourceId: 'synth-rail' });
});

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    s.closeAllConnections?.();
    s.close();
  }
  while (stores.length > 0) {
    try { stores.pop()!.close(); } catch {}
  }
  while (auditSinks.length > 0) {
    try { await auditSinks.pop()!.close(); } catch {}
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await engine.disconnect();
});

async function startServer(opts: {
  withRelayStore?: boolean;
  relayAdminToken?: string;
  hmacSecret?: string;
  publicUrl?: string;
  trustProxy?: boolean | number;
  engineOverride?: PGLiteEngine;
  onRequest?: (req: express.Request, res: express.Response) => void;
} = {}) {
  const dir = makeTmpDir();
  const auditDbPath = join(dir, 'audit.sqlite');
  const relayDbPath = join(dir, 'relay-l1.sqlite');
  const hmacSecret = opts.hmacSecret ?? randomBytes(32).toString('hex');
  const relayAdminToken = opts.relayAdminToken ?? `l1_adm_${randomBytes(24).toString('hex')}`;
  const auditSink = opts.withRelayStore === false
    ? undefined
    : createRelayAuditSink({
        writer: createSqliteAuditWriter(auditDbPath),
        maxBatchSize: 1,
        flushIntervalMs: 10,
        hmacSecret,
      });
  if (auditSink) auditSinks.push(auditSink);
  const relayStore = opts.withRelayStore === false
    ? undefined
    : createRelayStore({
        dbPath: relayDbPath,
        auditSink,
      });
  if (relayStore) stores.push(relayStore);

  const app = express();
  if (opts.onRequest) app.use((req, res, next) => { opts.onRequest!(req, res); next(); });
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP port');
  const base = `http://127.0.0.1:${address.port}`;
  const built = await buildServeHttpApp(app, opts.engineOverride ?? engine, {
    port: address.port,
    tokenTtl: 3600,
    enableDcr: false,
    publicUrl: opts.publicUrl ?? base,
    ...(relayStore ? { relayStore } : {}),
    ...(opts.relayAdminToken !== '' ? { relayAdminToken } : {}),
  });
  if (opts.trustProxy !== undefined) app.set('trust proxy', opts.trustProxy);
  return { base, bootstrap: built.bootstrapToken, relayAdminToken, relayStore, auditSink, auditDbPath, hmacSecret };
}

async function loginCookie(base: string, bootstrap: string): Promise<string> {
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: bootstrap }),
  });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function callMcp(base: string, token: string, method: string, params?: unknown) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    const dataLine = text.split('\n').find(l => l.startsWith('data:'));
    parsed = JSON.parse(dataLine ? dataLine.slice('data:'.length) : text);
  } catch {}
  return { status: res.status, headers: res.headers, text, parsed };
}

describe('/admin/grants authentication, scoped MCP enforcement, and fail-closed invariants (PGLite)', () => {
  test('enforces strict admin auth, rejects query/worker tokens, blocks GBRAIN_ADMIN_TOKEN on /mcp, and returns 503 when unconfigured', async () => {
    const srv = await startServer();
    const ns = generateOpaqueId128();

    const noAuth = await fetch(`${srv.base}/admin/grants`);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('cache-control')).toBe('no-store');

    const queryTok = await fetch(`${srv.base}/admin/grants?token=${srv.relayAdminToken}`);
    expect(queryTok.status).toBe(401);

    const cookie = await loginCookie(srv.base, srv.bootstrap);
    const listCookie = await fetch(`${srv.base}/admin/grants`, { headers: { Cookie: cookie } });
    expect(listCookie.status).toBe(200);

    // Wrong Bearer + valid cookie fails closed 401 (no silent cookie fallback)
    const badBearerPlusCookie = await fetch(`${srv.base}/admin/grants`, {
      headers: { Cookie: cookie, Authorization: `Bearer ${randomBytes(16).toString('hex')}` },
    });
    expect(badBearerPlusCookie.status).toBe(401);

    // Issue grant with GBRAIN_ADMIN_TOKEN Bearer
    const issueRes = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.relayAdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        namespace_id: ns,
        agent_id: 'worker-auth-test',
        allowed_source_ids: ['synth-botany'],
        run_id: 'run-auth',
        assignment_id: 'asgn-auth',
      }),
    });
    expect(issueRes.status).toBe(201);
    expect(issueRes.headers.get('cache-control')).toBe('no-store');
    const issued = await issueRes.json() as { token: string; grant: { grant_id: string } };
    expect(issued.token).toMatch(/^gbrain_l1_[0-9a-f]{64}$/);

    // Worker token cannot access /admin/grants
    const workerOnAdmin = await fetch(`${srv.base}/admin/grants`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    expect(workerOnAdmin.status).toBe(401);

    // GBRAIN_ADMIN_TOKEN is NEVER accepted on /mcp (including malformed multi-segment Bearer headers, with or without relayStore)
    expect((await callMcp(srv.base, srv.relayAdminToken, 'tools/list')).status).toBe(401);
    expect((await callMcp(srv.base, `${srv.relayAdminToken} extra`, 'tools/list')).status).toBe(401);

    // Weak explicit token throws at startup
    await expect(startServer({ relayAdminToken: 'weak-short' })).rejects.toThrow();

    // Unconfigured relayStore: unauth -> 401, authed -> 503 RELAY_UNAVAILABLE, admin token on /mcp -> 401
    const disabled = await startServer({ withRelayStore: false });
    expect((await fetch(`${disabled.base}/admin/grants`)).status).toBe(401);
    const disabledAdmin = await fetch(`${disabled.base}/admin/grants`, {
      headers: { Authorization: `Bearer ${disabled.relayAdminToken}` },
    });
    expect(disabledAdmin.status).toBe(503);
    expect(((await disabledAdmin.json()) as { code: string }).code).toBe('RELAY_UNAVAILABLE');
    expect((await callMcp(disabled.base, disabled.relayAdminToken, 'tools/list')).status).toBe(401);
    expect((await callMcp(disabled.base, `${disabled.relayAdminToken} extra`, 'tools/list')).status).toBe(401);
  });

  test('validates live sources under strictScopedPrivacy, records gbrain_source_id in HMAC audit, revokes immediately on /mcp, and trims 256 KiB lists', async () => {
    await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
      const srv = await startServer();
      const ns = generateOpaqueId128();
      const authHeaders = { Authorization: `Bearer ${srv.relayAdminToken}`, 'Content-Type': 'application/json' };

      // Owner-only, archived, nonexistent, 5th tools, read_only: false rejected 403
      for (const badBody of [
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['synth-owner-only'] },
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['synth-archived'] },
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['does-not-exist'] },
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['__all__'] },
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['synth-botany'], allowed_tools: ['search', 'resolve_skills'] },
        { namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['synth-botany'], read_only: false },
      ]) {
        const r = await fetch(`${srv.base}/admin/grants`, { method: 'POST', headers: authHeaders, body: JSON.stringify(badBody) });
        expect(r.status).toBe(403);
      }

      // Oversized body > 256 KiB rejected 413
      const hugeRes = await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          namespace_id: ns,
          agent_id: 'w-huge',
          allowed_source_ids: ['synth-botany'],
          pad: 'x'.repeat(SCOPED_MAX_HTTP_BODY_BYTES + 1024),
        }),
      });
      expect(hugeRes.status).toBe(413);

      // Issue grants A (botany) and B (rail)
      const gA = await (await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          namespace_id: ns,
          agent_id: 'worker-a',
          worker_id: 'worker-a',
          run_id: 'run-pglite-1',
          assignment_id: 'asgn-a',
          allowed_source_ids: ['synth-botany'],
        }),
      })).json() as { token: string; grant: { grant_id: string } };

      const gB = await (await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          namespace_id: ns,
          agent_id: 'worker-b',
          worker_id: 'worker-b',
          run_id: 'run-pglite-1',
          assignment_id: 'asgn-b',
          allowed_source_ids: ['synth-rail'],
        }),
      })).json() as { token: string; grant: { grant_id: string } };

      // Worker A reads botany public page, denied on private and rail
      const readOk = await callMcp(srv.base, gA.token, 'tools/call', {
        name: 'get_page',
        arguments: { slug: 'botany/fern-guide', source_id: 'synth-botany' },
      });
      expect(readOk.status).toBe(200);
      expect(readOk.text).toContain('65 percent humidity');

      const readPriv = await callMcp(srv.base, gA.token, 'tools/call', {
        name: 'get_page',
        arguments: { slug: 'botany/private-ledger', source_id: 'synth-botany' },
      });
      expect(readPriv.text).not.toContain('TOP SECRET');
      expect(readPriv.text).toContain('DENIED');

      const readQuar = await callMcp(srv.base, gB.token, 'tools/call', {
        name: 'get_page',
        arguments: { slug: 'rail/quarantined-bulletin', source_id: 'synth-rail' },
      });
      expect(readQuar.text).not.toContain('QUARANTINED RAIL SECRET');
      expect(readQuar.text).toContain('DENIED');

      // Revoke A via POST /revoke (empty body, no Content-Type allowed with Bearer) -> immediate 401 REVOKED on /mcp
      const revA = await fetch(`${srv.base}/admin/grants/${gA.grant.grant_id}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      });
      expect(revA.status).toBe(200);
      const afterRevA = await callMcp(srv.base, gA.token, 'tools/call', {
        name: 'get_page',
        arguments: { slug: 'botany/fern-guide', source_id: 'synth-botany' },
      });
      expect(afterRevA.status).toBe(401);
      expect(afterRevA.parsed.code).toBe('REVOKED');

      // Revoke B via DELETE -> immediate 401 REVOKED on /mcp
      const revB = await fetch(`${srv.base}/admin/grants/${gB.grant.grant_id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      });
      expect(revB.status).toBe(200);
      expect((await callMcp(srv.base, gB.token, 'tools/list')).status).toBe(401);

      // GET /admin/grants/:grantId and GET /admin/grants never leak raw tokens
      const getA = await fetch(`${srv.base}/admin/grants/${gA.grant.grant_id}`, {
        headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      });
      expect(getA.status).toBe(200);
      expect(await getA.text()).not.toContain(gA.token);

      await srv.auditSink!.flush();
      const rows = readSqliteAuditRecords(srv.auditDbPath, { runId: 'run-pglite-1' });
      expect(verifyAuditReceiptChain(rows, { hmacSecret: srv.hmacSecret }).ok).toBe(true);
      expect(rows.some(r => r.tool === 'get_page' && r.outcome === 'allow' && r.gbrain_source_id === 'synth-botany')).toBe(true);

      // Dynamic 256 KiB response trimming on GET /admin/grants with many wide grants
      const trimNs = generateOpaqueId128();
      const wideSources = Array.from({ length: 120 }, (_, i) => `src-wide-${String(i).padStart(3, '0')}-${'x'.repeat(20)}`);
      for (let i = 0; i < 90; i++) {
        srv.relayStore!.issueGrant({
          namespace_id: trimNs,
          agent_id: `wide-worker-${i}`,
          allowed_source_ids: wideSources,
        });
      }
      const trimmedRes = await fetch(`${srv.base}/admin/grants?namespace_id=${trimNs}&limit=200`, {
        headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      });
      expect(trimmedRes.status).toBe(200);
      const trimmedBody = await trimmedRes.json() as { grants: unknown[]; count: number; has_more: boolean; next_cursor: string | null };
      expect(trimmedBody.grants.length).toBeGreaterThan(0);
      expect(trimmedBody.grants.length).toBeLessThan(90);
      expect(trimmedBody.has_more).toBe(true);
      expect(trimmedBody.next_cursor).toBeTruthy();
      expect(Buffer.byteLength(JSON.stringify(trimmedBody), 'utf8')).toBeLessThanOrEqual(SCOPED_MAX_HTTP_BODY_BYTES);
    });
  });

  test('B3: 401/403 admin audit records log parameterized route template, never raw req.path tokens', async () => {
    const srv = await startServer();
    const fakeL1 = L1_PREFIX + 'c'.repeat(64);

    for (const [method, suffix] of [
      ['GET', `/admin/grants/${fakeL1}`],
      ['POST', `/admin/grants/${fakeL1}/revoke`],
      ['DELETE', `/admin/grants/${fakeL1}`],
    ] as const) {
      const resp = await fetch(`${srv.base}${suffix}`, { method });
      expect(resp.status).toBe(401);
    }

    await srv.auditSink!.flush();
    const allRows = readSqliteAuditRecords(srv.auditDbPath);
    const dump = JSON.stringify(allRows);
    expect(dump).not.toContain(fakeL1);
    expect(allRows.some(r => r.tool === 'http:GET /admin/grants/:grantId' && r.status === 401)).toBe(true);
    expect(allRows.some(r => r.tool === 'http:POST /admin/grants/:grantId/revoke' && r.status === 401)).toBe(true);
    expect(allRows.some(r => r.tool === 'http:DELETE /admin/grants/:grantId' && r.status === 401)).toBe(true);
  });

  test('B5: cookie-auth state-changing /admin/grants routes block cross-origin/text-plain CSRF and allow valid same-origin JSON', async () => {
    const srv = await startServer();
    const ns = generateOpaqueId128();
    const cookie = await loginCookie(srv.base, srv.bootstrap);

    const payload = JSON.stringify({
      namespace_id: ns,
      agent_id: 'csrf-worker',
      allowed_source_ids: ['synth-botany'],
    });

    // 1. Cross-port text/plain cookie CSRF -> 403 DENIED
    const crossPortText = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'text/plain',
        Origin: 'http://127.0.0.1:9999',
        'Sec-Fetch-Site': 'same-site',
      },
      body: payload,
    });
    expect(crossPortText.status).toBe(403);

    // 2. Cross-port application/json cookie CSRF -> 403 DENIED
    const crossPortJson = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:9999',
      },
      body: payload,
    });
    expect(crossPortJson.status).toBe(403);

    // 3. Conflicting Sec-Fetch-Site: cross-site even with matching Origin -> 403 DENIED
    const conflictingFetchSite = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: srv.base,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: payload,
    });
    expect(conflictingFetchSite.status).toBe(403);

    // 4. Origin: null -> 403 DENIED
    const nullOrigin = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'null',
      },
      body: payload,
    });
    expect(nullOrigin.status).toBe(403);

    // 5. Missing BOTH Origin and Sec-Fetch-Site on cookie mutation -> 403 DENIED
    const missingHeaders = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: payload,
    });
    expect(missingHeaders.status).toBe(403);

    // 6. Same-origin cookie with Content-Type: text/plain -> 415 UNSUPPORTED_MEDIA_TYPE
    const sameOriginText = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'text/plain',
        Origin: srv.base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: payload,
    });
    expect(sameOriginText.status).toBe(415);

    // 7. Bearer auth with Content-Type: text/plain or missing Content-Type -> 415 UNSUPPORTED_MEDIA_TYPE
    const bearerText = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${srv.relayAdminToken}`,
        'Content-Type': 'text/plain',
      },
      body: payload,
    });
    expect(bearerText.status).toBe(415);

    const bearerNoCt = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      body: payload,
    });
    expect(bearerNoCt.status).toBe(415);

    // 8. Valid same-origin cookie + application/json succeeds (201)
    const validCookiePost = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json; charset=utf-8',
        Origin: srv.base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: payload,
    });
    expect(validCookiePost.status).toBe(201);
    const created = await validCookiePost.json() as { grant: { grant_id: string } };

    // 9. Cross-origin cookie DELETE and POST /revoke blocked 403
    const crossDelete = await fetch(`${srv.base}/admin/grants/${created.grant.grant_id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:9999', 'Sec-Fetch-Site': 'same-site' },
    });
    expect(crossDelete.status).toBe(403);

    const crossRevoke = await fetch(`${srv.base}/admin/grants/${created.grant.grant_id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain', Origin: 'http://127.0.0.1:9999', 'Sec-Fetch-Site': 'same-site' },
      body: JSON.stringify({ reason: 'csrf' }),
    });
    expect(crossRevoke.status).toBe(403);

    // 10. Same-origin cookie POST /revoke with text/plain rejected 415; with application/json succeeds 200
    const sameOriginTextRevoke = await fetch(`${srv.base}/admin/grants/${created.grant.grant_id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain', Origin: srv.base, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ reason: 'bad-ct' }),
    });
    expect(sameOriginTextRevoke.status).toBe(415);

    const sameOriginOkRevoke = await fetch(`${srv.base}/admin/grants/${created.grant.grant_id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: srv.base, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ reason: 'same-origin-ok' }),
    });
    expect(sameOriginOkRevoke.status).toBe(200);
  });

  test('closeRelayResources survives throwing relayStore.close() and closes distinct audit sinks', async () => {
    const events: string[] = [];
    const sinkA = createRelayAuditSink({
      writer: { writeBatch: () => {}, close: () => { events.push('sinkA'); } },
    });
    const sinkB = createRelayAuditSink({
      writer: { writeBatch: () => {}, close: () => { events.push('sinkB'); } },
    });
    const fakeStore = {
      auditSink: sinkB,
      close: () => {
        events.push('store-throw');
        throw new Error('simulated close failure');
      },
    } as unknown as RelayStore;

    await closeRelayResources(fakeStore, sinkA);
    expect(events).toEqual(['store-throw', 'sinkA', 'sinkB']);
  });

  test('trusted reverse proxy HTTPS cookie CSRF allows https Origin and rejects plaintext http Origin', async () => {
    const srv = await startServer({ trustProxy: 1 });
    const loginRes = await fetch(`${srv.base}/admin/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        Host: 'brain.tail.ts.net',
      },
      body: JSON.stringify({ token: srv.bootstrap }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const ns = generateOpaqueId128();
    const payload = JSON.stringify({
      namespace_id: ns,
      agent_id: 'proxy-worker',
      allowed_source_ids: ['synth-botany'],
    });

    // Plaintext http:// origin must be rejected when req.secure is true behind trusted proxy
    const httpRejected = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        Host: 'brain.tail.ts.net',
        Origin: 'http://brain.tail.ts.net',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: payload,
    });
    expect(httpRejected.status).toBe(403);

    // Matching https:// origin succeeds
    const httpsAllowed = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        Host: 'brain.tail.ts.net',
        Origin: 'https://brain.tail.ts.net',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: payload,
    });
    expect(httpsAllowed.status).toBe(201);
  });

  test('GET /admin/grants rejects duplicate query keys and invalid booleans while accepting uppercase booleans, and POST rejects unsafe grant_id', async () => {
    const srv = await startServer();
    const authHeaders = {
      Authorization: `Bearer ${srv.relayAdminToken}`,
      'Content-Type': 'application/json',
    };
    const ns = generateOpaqueId128();

    // Duplicate query keys -> 400 INVALID_INPUT
    const dupNs = await fetch(`${srv.base}/admin/grants?namespace_id=${ns}&namespace_id=${ns}`, {
      headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
    });
    expect(dupNs.status).toBe(400);

    const dupLimit = await fetch(`${srv.base}/admin/grants?limit=5&limit=10`, {
      headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
    });
    expect(dupLimit.status).toBe(400);

    // Invalid boolean -> 400 INVALID_INPUT
    const badBool = await fetch(`${srv.base}/admin/grants?include_revoked=maybe`, {
      headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
    });
    expect(badBool.status).toBe(400);

    // Case-insensitive boolean -> 200 OK
    const upperBool = await fetch(`${srv.base}/admin/grants?include_revoked=FALSE`, {
      headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
    });
    expect(upperBool.status).toBe(200);

    // Dot-segments and slashes in grant_id rejected 400
    for (const grant_id of ['.', '..', 'team/grant-1']) {
      const badGrant = await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ namespace_id: ns, agent_id: 'w1', allowed_source_ids: ['synth-botany'], grant_id }),
      });
      expect(badGrant.status).toBe(400);
    }
  });

  test('rate-limits >10 failed auth attempts on /admin/grants with 429 while exempting valid authenticated calls', async () => {
    const srv = await startServer();
    for (let i = 0; i < 12; i++) {
      const ok = await fetch(`${srv.base}/admin/grants`, {
        headers: { Authorization: `Bearer ${srv.relayAdminToken}` },
      });
      expect(ok.status).toBe(200);
    }
    for (let i = 0; i < 10; i++) {
      const denied = await fetch(`${srv.base}/admin/grants`);
      expect(denied.status).toBe(401);
    }
    const limited = await fetch(`${srv.base}/admin/grants`);
    expect(limited.status).toBe(429);
  });

  test('POST /admin/grants aborts without minting grant or burning idempotency_key when client disconnects during eligibility check', async () => {
    let releaseConfig!: () => void;
    let enteredConfig!: () => void;
    const enteredPromise = new Promise<void>(r => { enteredConfig = r; });
    const configGate = new Promise<void>(r => { releaseConfig = r; });

    const slowEngine = Object.create(engine) as PGLiteEngine;
    let gatedOnce = false;
    slowEngine.getConfig = async (key: string, opts?: { timeoutMs?: number }) => {
      if (key === 'visibility.honor_aliases' && !gatedOnce) {
        gatedOnce = true;
        enteredConfig();
        await configGate;
      }
      return engine.getConfig(key, opts);
    };

    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>(r => { resolveServerClosed = r; });
    let resolveEligibilityReturned!: () => void;
    const eligibilityReturned = new Promise<void>(r => { resolveEligibilityReturned = r; });
    const origListActive = engine.listActiveSourceConfigs.bind(engine);
    slowEngine.listActiveSourceConfigs = async (...args) => {
      try {
        return await origListActive(...args);
      } finally {
        resolveEligibilityReturned();
      }
    };

    let sawFirst = false;
    const srv = await startServer({
      engineOverride: slowEngine,
      onRequest: (_req, res) => {
        if (!sawFirst) {
          sawFirst = true;
          res.once('close', () => resolveServerClosed());
        }
      },
    });
    const ns = generateOpaqueId128();
    const idemKey = 'idem-dc-1';
    const ac = new AbortController();
    const reqPromise = fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        Authorization: `Bearer ${srv.relayAdminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        namespace_id: ns,
        agent_id: 'disconnect-worker',
        allowed_source_ids: ['synth-botany'],
        idempotency_key: idemKey,
      }),
    }).catch(() => null);

    await enteredPromise;
    ac.abort();
    await Promise.all([reqPromise, serverClosed]);
    releaseConfig();
    await eligibilityReturned;

    // Zero grants minted and idempotency_key NOT consumed, so a fresh retry gets 201 with live token
    expect(srv.relayStore!.listGrants({ namespace_id: ns })).toHaveLength(0);
    const retryRes = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${srv.relayAdminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        namespace_id: ns,
        agent_id: 'disconnect-worker',
        allowed_source_ids: ['synth-botany'],
        idempotency_key: idemKey,
      }),
    });
    expect(retryRes.status).toBe(201);
    const retryBody = await retryRes.json() as { token: string | null; idempotent_replay: boolean };
    expect(retryBody.idempotent_replay).toBe(false);
    expect(retryBody.token).toMatch(/^gbrain_l1_/);
  });

  test('trustProxy=false ignores spoofed X-Forwarded-Proto: https on cookie CSRF', async () => {
    const srv = await startServer({ trustProxy: false });
    const cookie = await loginCookie(srv.base, srv.bootstrap);
    const ns = generateOpaqueId128();
    const payload = JSON.stringify({
      namespace_id: ns,
      agent_id: 'spoof-proto-worker',
      allowed_source_ids: ['synth-botany'],
    });

    // Spoofed X-Forwarded-Proto: https with https:// Origin must be rejected 403 when trust proxy is false
    const spoofed = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        Host: 'brain.tail.ts.net',
        Origin: 'https://brain.tail.ts.net',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: payload,
    });
    expect(spoofed.status).toBe(403);
  });

  test('POST /admin/grants maps source-eligibility backend error to 503 and hang to 504 TIMEOUT without minting grants', async () => {
    // 503 on source-eligibility DB failure
    const failingEngine = Object.create(engine) as PGLiteEngine;
    failingEngine.listActiveSourceConfigs = async () => {
      throw new Error('simulated_source_db_failure');
    };
    const failSrv = await startServer({ engineOverride: failingEngine });
    const ns1 = generateOpaqueId128();
    const errRes = await fetch(`${failSrv.base}/admin/grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${failSrv.relayAdminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        namespace_id: ns1,
        agent_id: 'w-503',
        allowed_source_ids: ['synth-botany'],
      }),
    });
    expect(errRes.status).toBe(503);
    expect(((await errRes.json()) as { code: string }).code).toBe('RELAY_UNAVAILABLE');
    expect(failSrv.relayStore!.listGrants({ namespace_id: ns1 })).toHaveLength(0);

    // 504 TIMEOUT when source-eligibility check exceeds SCOPED_READ_TIMEOUT_MS
    let releaseHang!: () => void;
    const hangPromise = new Promise<void>(r => { releaseHang = r; });
    const hangingEngine = Object.create(engine) as PGLiteEngine;
    hangingEngine.listActiveSourceConfigs = async () => {
      await hangPromise;
      return [];
    };
    const hangSrv = await startServer({ engineOverride: hangingEngine });
    const ns2 = generateOpaqueId128();
    try {
      const timeoutRes = await fetch(`${hangSrv.base}/admin/grants`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hangSrv.relayAdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          namespace_id: ns2,
          agent_id: 'w-504',
          allowed_source_ids: ['synth-botany'],
        }),
      });
      expect(timeoutRes.status).toBe(504);
      expect(((await timeoutRes.json()) as { code: string }).code).toBe('TIMEOUT');
      expect(hangSrv.relayStore!.listGrants({ namespace_id: ns2 })).toHaveLength(0);
    } finally {
      releaseHang();
    }
  }, 15_000);

  test('GBRAIN_ADMIN_TOKEN env fallback accepts valid env token and fails closed on invalid env token', async () => {
    const validEnvToken = `adm_env_${randomBytes(24).toString('hex')}`;
    await withEnv({ GBRAIN_ADMIN_TOKEN: validEnvToken }, async () => {
      const envSrv = await startServer({ relayAdminToken: '' });
      const okRes = await fetch(`${envSrv.base}/admin/grants`, {
        headers: { Authorization: `Bearer ${validEnvToken}` },
      });
      expect(okRes.status).toBe(200);
    });

    await withEnv({ GBRAIN_ADMIN_TOKEN: 'too-short' }, async () => {
      const badEnvSrv = await startServer({ relayAdminToken: '' });
      const deniedRes = await fetch(`${badEnvSrv.base}/admin/grants`, {
        headers: { Authorization: 'Bearer too-short' },
      });
      expect(deniedRes.status).toBe(401);
    });
  });

  test('/admin/grants negative paths: 404 missing grantId, 200/409 idempotency, 400 malformed JSON/reason, 413 oversized reason', async () => {
    const srv = await startServer();
    const auth = { Authorization: `Bearer ${srv.relayAdminToken}`, 'Content-Type': 'application/json' };
    const ns = generateOpaqueId128();

    expect((await fetch(`${srv.base}/admin/grants/missing-id`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${srv.base}/admin/grants/missing-id`, { method: 'DELETE', headers: auth })).status).toBe(404);
    expect((await fetch(`${srv.base}/admin/grants/missing-id/revoke`, { method: 'POST', headers: auth, body: JSON.stringify({ reason: 'ok' }) })).status).toBe(404);
    expect((await fetch(`${srv.base}/admin/grants/missing-id/revoke`, { method: 'POST', headers: auth, body: JSON.stringify({ reason: 123 }) })).status).toBe(400);
    expect((await fetch(`${srv.base}/admin/grants/missing-id/revoke`, { method: 'POST', headers: auth, body: JSON.stringify({ reason: 'a'.repeat(513) }) })).status).toBe(413);
    expect((await fetch(`${srv.base}/admin/grants`, { method: 'POST', headers: auth, body: '{bad-json' })).status).toBe(400);

    const idemKey = 'http-idem-neg-1';
    const body1 = JSON.stringify({ namespace_id: ns, agent_id: 'w-idem', allowed_source_ids: ['synth-botany'], idempotency_key: idemKey });
    const first = await fetch(`${srv.base}/admin/grants`, { method: 'POST', headers: auth, body: body1 });
    expect(first.status).toBe(201);
    const replay = await fetch(`${srv.base}/admin/grants`, { method: 'POST', headers: auth, body: body1 });
    expect(replay.status).toBe(200);
    const conflict = await fetch(`${srv.base}/admin/grants`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ namespace_id: ns, agent_id: 'w-idem-diff', allowed_source_ids: ['synth-botany'], idempotency_key: idemKey }),
    });
    expect(conflict.status).toBe(409);
  });
});
