/**
 * Comprehensive integration, security, concurrency, OAuth completion-ticket,
 * idempotency, CAS, env-shadow revoke, and mechanical canary-secret zero-leak
 * tests for /admin/api/v1/connections/* and /oauth/callback/:provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import type { ConnectionsServiceDeps } from '../src/commands/serve-http-connections-service.ts';
import { ConnectorNetworkError } from '../src/core/connectors/client.ts';
import { credentialPath, loadCredential, saveCredential } from '../src/core/connectors/credentials.ts';
import { normalizeConnectionError } from '../src/core/creds/problem-details.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { envForFile } from './helpers/with-env.ts';

const joinDash = (...parts: string[]) => parts.join('-');
const adminCookie = (sid: string) => ['gbrain_admin', sid].join('=');

const AMBIENT_PROVIDER_ENV_CLEARS: Record<string, undefined> = {
  EXA_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  ANTHROPIC_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  GEMINI_API_KEY: undefined,
  GOOGLE_API_KEY: undefined,
  VOYAGE_API_KEY: undefined,
  GITHUB_TOKEN: undefined,
  GH_TOKEN: undefined,
  GBRAIN_CONNECTOR_CHATGPT_COOKIE: undefined,
  GBRAIN_CONNECTOR_CHATGPT_TOKEN: undefined,
  GBRAIN_CONNECTOR_CLAUDE_COOKIE: undefined,
  GBRAIN_CONNECTOR_CLAUDE_TOKEN: undefined,
  GBRAIN_CONNECTOR_FIREFLIES_COOKIE: undefined,
  GBRAIN_CONNECTOR_FIREFLIES_TOKEN: undefined,
  GBRAIN_CONNECTOR_SLACK_COOKIE: undefined,
  GBRAIN_CONNECTOR_SLACK_TOKEN: undefined,
  GBRAIN_CONNECTOR_IMESSAGE_COOKIE: undefined,
  GBRAIN_CONNECTOR_IMESSAGE_TOKEN: undefined,
};
for (const key of Object.keys(process.env)) {
  if (/^GBRAIN_(?:CRED|CONNECTOR)_/.test(key)) AMBIENT_PROVIDER_ENV_CLEARS[key] = undefined;
}
envForFile(AMBIENT_PROVIDER_ENV_CLEARS);

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}

interface TestHarness {
  baseUrl: string;
  cookie: string;
  otherCookie: string;
  expiredCookie: string;
  home: string;
  vaultPath: string;
  vault: FileVaultBackend;
  logs: string[];
  advanceTime: (ms: number) => void;
  close: () => Promise<void>;
}

async function startConnectionsHarness(
  overrides: Partial<ConnectionsServiceDeps> = {},
): Promise<TestHarness> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-conn-v1-'));
  const vaultPath = join(home, '.gbrain', 'credentials.json');
  const vault = new FileVaultBackend(vaultPath);
  const logs: string[] = [];
  let nowMs = Date.parse('2026-12-19T23:00:00.000Z');

  const app = express();
  app.use(cookieParser());
  const adminSessions = new Map<string, number>();
  const activeSession = 'a'.repeat(64);
  const otherSession = 'b'.repeat(64);
  const expiredSession = 'c'.repeat(64);
  adminSessions.set(activeSession, Date.now() + 3_600_000);
  adminSessions.set(otherSession, Date.now() + 3_600_000);
  adminSessions.set(expiredSession, Date.now() - 10_000);

  const requireAdmin = createRequireAdmin(adminSessions);
  const adminLimits = createAdminLimiters();

  let server!: Server;
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  mountAdminConnections(
    app,
    {
      engine: undefined as unknown as Parameters<typeof mountAdminConnections>[1]['engine'],
      issuerUrl: new URL(baseUrl),
      requireAdmin,
      adminLimits,
      usageGbrainHome: home,
    },
    {
      vault,
      gbrainHome: home,
      env: {},
      now: () => nowMs,
      log: (line) => { logs.push(line); },
      ...overrides,
    },
  );

  return {
    baseUrl,
    cookie: adminCookie(activeSession),
    otherCookie: adminCookie(otherSession),
    expiredCookie: adminCookie(expiredSession),
    home,
    vaultPath,
    vault,
    logs,
    advanceTime: (ms: number) => { nowMs += ms; },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe('/admin/api/v1/connections/* auth, CSRF, and capabilities parity', () => {
  let h: TestHarness;
  beforeEach(async () => { h = await startConnectionsHarness(); });
  afterEach(async () => { await h.close(); });

  test('rejects unauthenticated, expired, and bearer-only callers with RFC 9457 401', async () => {
    for (const [method, path] of [
      ['GET', '/admin/api/v1/capabilities'],
      ['GET', '/admin/api/v1/connections'],
      ['POST', '/admin/api/v1/connections/exa:default/secret'],
      ['POST', '/admin/api/v1/connections/google:alice@example.com/oauth/start'],
      ['POST', '/admin/api/v1/connections/google:alice@example.com/oauth/complete'],
      ['POST', '/admin/api/v1/connections/exa:default/test'],
      ['POST', '/admin/api/v1/connections/exa:default/revoke'],
    ] as const) {
      const res = await fetch(`${h.baseUrl}${path}`, {
        method,
        headers: { Authorization: ['Bearer', 'mcp-oauth-admin-token-must-fail'].join(' ') },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('application/problem+json');
      const body = await res.json() as Record<string, unknown>;
      expect(body.code).toBe('ADMIN_AUTH_REQUIRED');
      expect(body.retryable).toBe(false);
      expect(body.side_effects).toBe('none');
    }

    const expRes = await fetch(`${h.baseUrl}/admin/api/v1/connections`, {
      headers: { Cookie: h.expiredCookie },
    });
    expect(expRes.status).toBe(401);
    const expBody = await expRes.json() as Record<string, unknown>;
    expect(expBody.code).toBe('SESSION_EXPIRED');
  });

  test('enforces CSRF same-origin, X-GBrain-CSRF validation, and JSON Content-Type', async () => {
    const capRes = await fetch(`${h.baseUrl}/admin/api/v1/capabilities`, {
      headers: { Cookie: h.cookie },
    });
    expect(capRes.status).toBe(200);
    expect(capRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(capRes.headers.get('cache-control')).toBe('no-store');
    const cap = await capRes.json() as { api_version: string; server_version: string; csrf_token: string; features: Record<string, boolean> };
    expect(cap.api_version).toBe('v1');
    expect(cap.server_version).toMatch(/^\d+\.\d+\.\d+/);
    expect(cap.server_version).not.toContain('REDACTED');
    expect(cap.features.connections_v1).toBe(true);
    expect(cap.csrf_token).toMatch(/^[a-f0-9]{64}$/);

    // Cross-site Origin rejected
    const crossOrigin = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: {
        Cookie: h.cookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'sk-fixture-alpha', save_mode: 'save_unverified' }),
    });
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json() as { code: string }).code).toBe('CSRF_REJECTED');

    // Cross-site Sec-Fetch-Site rejected
    const crossSite = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: {
        Cookie: h.cookie,
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'sk-fixture-alpha', save_mode: 'save_unverified' }),
    });
    expect(crossSite.status).toBe(403);

    // Bad X-GBrain-CSRF rejected
    const badCsrf = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: {
        Cookie: h.cookie,
        Origin: h.baseUrl,
        'X-GBrain-CSRF': '0'.repeat(64),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ secret: 'sk-fixture-alpha', save_mode: 'save_unverified' }),
    });
    expect(badCsrf.status).toBe(403);

    // Wrong Content-Type rejected
    const badMedia = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: {
        Cookie: h.cookie,
        Origin: h.baseUrl,
        'X-GBrain-CSRF': cap.csrf_token,
        'Content-Type': 'text/plain',
      },
      body: 'secret=sk-fixture-alpha',
    });
    expect(badMedia.status).toBe(415);
    expect((await badMedia.json() as { code: string }).code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });
});

describe('/admin/api/v1/connections/:id/secret verify_first, save_unverified, prior-secret retention, CAS, idempotency', () => {
  let h: TestHarness;
  let probeAccept = true;

  beforeEach(async () => {
    probeAccept = true;
    h = await startConnectionsHarness({
      probeSecret: async ({ secret }) => {
        if (!probeAccept || secret.includes('bad')) {
          return { ok: false, detail: 'Upstream rejected the supplied API key.' };
        }
        return { ok: true, accountId: 'u-1', accountLabel: 'alice@example.com' };
      },
    });
  });
  afterEach(async () => { await h.close(); });

  test('verify_first saves verified secret at 0600, and probe failure retains prior working secret intact', async () => {
    // 1. Save working initial secret via verify_first
    const first = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'save-1' },
      body: JSON.stringify({ secret: 'ff-working-secret-0001', save_mode: 'verify_first' }),
    });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { verified: boolean; connection: { status: string; grant_generation: number; fingerprint_last4: null } };
    expect(firstJson.verified).toBe(true);
    expect(firstJson.connection.status).toBe('ready');
    expect(firstJson.connection.grant_generation).toBe(1);
    expect(firstJson.connection.fingerprint_last4).toBeNull();
    expect(statSync(credentialPath('fireflies', h.home)).mode & 0o777).toBe(0o600);
    expect(loadCredential('fireflies', h.home)?.accessToken).toBe('ff-working-secret-0001');

    // 2. Replay same Idempotency-Key returns cached 200 without re-mutating
    const replay = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'save-1' },
      body: JSON.stringify({ secret: 'ff-working-secret-0001', save_mode: 'verify_first' }),
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotency-replayed')).toBe('true');

    // 3. Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
    const conflict = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'save-1' },
      body: JSON.stringify({ secret: 'ff-different-secret-0002', save_mode: 'verify_first' }),
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json() as { code: string }).code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // 4. Attempt rotation with failing probe -> 422 PROBE_FAILED and PRIOR WORKING SECRET RETAINED!
    probeAccept = false;
    const failedRotate = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'ff-bad-replacement-9999', save_mode: 'verify_first', expectedGeneration: 1 }),
    });
    expect(failedRotate.status).toBe(422);
    expect(failedRotate.headers.get('content-type')).toContain('application/problem+json');
    const prob = await failedRotate.json() as { code: string; side_effects: string; retryable: boolean };
    expect(prob.code).toBe('PROBE_FAILED');
    expect(prob.side_effects).toBe('prior_secret_retained');
    expect(prob.retryable).toBe(false);
    // Verify disk STILL holds the original working secret at generation 1
    const onDisk = loadCredential('fireflies', h.home);
    expect(onDisk?.accessToken).toBe('ff-working-secret-0001');
    expect(onDisk?.grantGeneration).toBe(1);

    // 5. Explicit save_unverified stores without probe and marks status saved_unverified
    const unverified = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'ff-unprobed-key-7777', save_mode: 'save_unverified', expectedGeneration: 1 }),
    });
    expect(unverified.status).toBe(200);
    const unvJson = await unverified.json() as { verified: boolean; connection: { status: string; grant_generation: number } };
    expect(unvJson.verified).toBe(false);
    expect(unvJson.connection.status).toBe('saved_unverified');
    expect(unvJson.connection.grant_generation).toBe(2);

    // 6. Stale expectedGeneration -> 409 GENERATION_CONFLICT with side_effects: "none"
    const stale = await fetch(`${h.baseUrl}/admin/api/v1/connections/fireflies:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'ff-stale-write-8888', save_mode: 'save_unverified', expectedGeneration: 1 }),
    });
    expect(stale.status).toBe(409);
    const staleBody = await stale.json() as { code: string; side_effects: string; detail: string; fix: string | null };
    expect(staleBody.code).toBe('GENERATION_CONFLICT');
    expect(staleBody.side_effects).toBe('none');
    expect(staleBody.detail).toContain('nothing was changed');
    expect(staleBody.detail).toContain('untouched');
    expect(staleBody.fix).toBeTruthy();
    expect(loadCredential('fireflies', h.home)?.accessToken).toBe('ff-unprobed-key-7777');
  });

  test('GET /admin/api/v1/connections lists vault + connector metadata and NEVER returns secret values', async () => {
    await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'exa-secret-never-return-1234', save_mode: 'save_unverified' }),
    });
    await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/secret`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: joinDash('xoxb', 'slack', 'never', 'return', '5678'), save_mode: 'verify_first' }),
    });

    const listRes = await fetch(`${h.baseUrl}/admin/api/v1/connections`, {
      headers: { Cookie: h.cookie },
    });
    expect(listRes.status).toBe(200);
    const rawText = await listRes.text();
    expect(rawText).not.toContain('exa-secret-never-return-1234');
    expect(rawText).not.toContain(joinDash('xoxb', 'slack', 'never', 'return', '5678'));

    const body = JSON.parse(rawText) as { connections: Array<{ credential_id: string; status: string; grant_generation: number }> };
    expect(body.connections.map((c) => c.credential_id)).toEqual(['exa:default', 'slack:default']);
    expect(body.connections[0]!.status).toBe('saved_unverified');
    expect(body.connections[1]!.status).toBe('ready');
    expect(body.connections[0]!.grant_generation).toBe(1);
    expect(body.connections[1]!.grant_generation).toBe(1);
  });
});

describe('OAuth two-step flow: start -> callback -> completion_ticket -> complete (Idempotency-Key + CAS)', () => {
  let h: TestHarness;
  let tokenExchangeCount = 0;
  let scopeToReturn = 'openid email https://www.googleapis.com/auth/gmail.readonly';
  let emailToReturn = 'alice@example.com';

  beforeEach(async () => {
    tokenExchangeCount = 0;
    scopeToReturn = 'openid email https://www.googleapis.com/auth/gmail.readonly';
    emailToReturn = 'alice@example.com';
    h = await startConnectionsHarness({
      fetchImpl: async (url) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          tokenExchangeCount++;
          return new Response(
            JSON.stringify({
              access_token: ['ya29', 'fixture-google-access-token'].join('.'),
              refresh_token: ['1//', 'fixture-google-refresh-token'].join(''),
              expires_in: 3600,
              scope: scopeToReturn,
              id_token: fakeJwt({
                iss: 'https://accounts.google.com',
                aud: '111-aaa.apps.googleusercontent.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
                email: emailToReturn,
                email_verified: true,
              }),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('gmail/v1/users/me/settings/sendAs')) {
          return new Response(JSON.stringify({ sendAs: [{ sendAsEmail: emailToReturn }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
          return new Response(JSON.stringify({ email: emailToReturn }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('gmail/v1/users/me/profile')) return Response.json({ historyId: '1' });
        if (url.includes('oauth2.googleapis.com/revoke')) {
          return new Response('', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    await h.vault.putClient({
      provider: 'google',
      client_id: '111-aaa.apps.googleusercontent.com',
      client_secret: joinDash('GOCSPX', 'fixture', 'client', 'secret', '01'),
      created_at: '2026-12-19T00:00:00.000Z',
    });
  });
  afterEach(async () => { await h.close(); });

  test('happy path, idempotent retry, single-use ticket rejection, cross-session rejection, and CAS 409', async () => {
    // 1. Start OAuth
    const startRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(startRes.status).toBe(200);
    const started = await startRes.json() as { state: string; redirect_uri: string; authorization_url: string; expected_generation: number | null };
    expect(started.redirect_uri).toBe(`${h.baseUrl}/oauth/callback/google`);
    expect(started.expected_generation).toBeNull();
    expect(started.authorization_url).toContain('code_challenge_method=S256');
    expect(started.authorization_url).toContain('prompt=consent');

    // 2. Tampered state fails closed on cookie-less callback
    const badCb = await fetch(`${h.baseUrl}/oauth/callback/google?state=deadbeef&code=auth-code-1`);
    expect(badCb.status).toBe(400);
    expect((await badCb.json() as { code: string }).code).toBe('INVALID_OAUTH_STATE');

    // 3. Valid cookie-less callback issues single-use completion_ticket without touching vault
    const cbRes = await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(started.state)}&code=auth-code-1`);
    expect(cbRes.status).toBe(200);
    const cb = await cbRes.json() as { completion_ticket: string };
    expect(cb.completion_ticket).toMatch(/^[a-f0-9]{48}\.[a-f0-9]{64}$/);
    expect(await h.vault.get('google:alice@example.com')).toBeNull();

    // 4. Replaying state fails closed
    const replayState = await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(started.state)}&code=auth-code-1`);
    expect(replayState.status).toBe(400);

    // 5. Missing Idempotency-Key on complete -> 400 IDEMPOTENCY_KEY_REQUIRED
    const noIdem = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ completion_ticket: cb.completion_ticket, expectedGeneration: null }),
    });
    expect(noIdem.status).toBe(400);
    expect((await noIdem.json() as { code: string }).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // 6. Cross-session ticket hijack -> 403 TICKET_BINDING_MISMATCH
    const hijack = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.otherCookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'hijack-1' },
      body: JSON.stringify({ completion_ticket: cb.completion_ticket, expectedGeneration: null }),
    });
    expect(hijack.status).toBe(403);
    expect((await hijack.json() as { code: string }).code).toBe('TICKET_BINDING_MISMATCH');

    // 7. Complete with valid session + Idempotency-Key -> 200 OK
    const completeRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'oauth-complete-1' },
      body: JSON.stringify({ completion_ticket: cb.completion_ticket, expectedGeneration: null }),
    });
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json() as { grant_generation: number; connection: { status: string; grant_generation: number } };
    expect(completed.grant_generation).toBe(1);
    expect(completed.connection.status).toBe('ready');
    expect(tokenExchangeCount).toBe(1);

    // 8. Network retry with SAME Idempotency-Key returns cached 200 without second token exchange
    const retryRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'oauth-complete-1' },
      body: JSON.stringify({ completion_ticket: cb.completion_ticket, expectedGeneration: null }),
    });
    expect(retryRes.status).toBe(200);
    expect(retryRes.headers.get('idempotency-replayed')).toBe('true');
    expect(tokenExchangeCount).toBe(1);

    // 9. Replaying consumed completion_ticket with NEW Idempotency-Key -> 409 TICKET_ALREADY_USED
    const reuseTicket = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'oauth-complete-new-key' },
      body: JSON.stringify({ completion_ticket: cb.completion_ticket, expectedGeneration: 1 }),
    });
    expect(reuseTicket.status).toBe(409);
    expect((await reuseTicket.json() as { code: string }).code).toBe('TICKET_ALREADY_USED');

    // 10. Start a reconnect at gen 1, then simulate concurrent update -> stale CAS complete returns 409 GENERATION_CONFLICT
    const start2 = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedGeneration: 1 }),
    });
    const s2 = await start2.json() as { state: string };
    const cb2 = await (await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(s2.state)}&code=auth-code-2`)).json() as { completion_ticket: string };
    // Concurrent CLI reconnect bumps generation to 2
    const existing = (await h.vault.get('google:alice@example.com'))!;
    await h.vault.commitGrant({ entry: existing, expectedGeneration: 1 });
    const casConflict = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'oauth-complete-cas-fail' },
      body: JSON.stringify({ completion_ticket: cb2.completion_ticket, expectedGeneration: 1 }),
    });
    expect(casConflict.status).toBe(409);
    const casProb = await casConflict.json() as { code: string; side_effects: string };
    expect(casProb.code).toBe('GENERATION_CONFLICT');
    expect(casProb.side_effects).toBe('none');

    // 11. Live test endpoint verifies the stored Google connection
    const testRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/test`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toMatchObject({ ok: true, services_ok: ['gmail'] });

    // 12. Revoke Google OAuth2 reports provider_revocation.attempted=true & outcome=revoked
    const revRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedGeneration: 2 }),
    });
    expect(revRes.status).toBe(200);
    const rev = await revRes.json() as {
      outcome: string;
      file_deleted: boolean;
      provider_revocation: { supported: boolean; attempted: boolean; outcome: string };
    };
    expect(rev.outcome).toBe('revoked');
    expect(rev.file_deleted).toBe(true);
    expect(rev.provider_revocation.supported).toBe(true);
    expect(rev.provider_revocation.attempted).toBe(true);
    expect(rev.provider_revocation.outcome).toBe('revoked');
  });

  test('rejects expired completion_ticket and write-capable scopes fail-closed', async () => {
    const s1 = await (await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json() as { state: string };
    const cb1 = await (await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(s1.state)}&code=code-exp`)).json() as { completion_ticket: string };
    h.advanceTime(61_000);
    const expRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'exp-1' },
      body: JSON.stringify({ completion_ticket: cb1.completion_ticket }),
    });
    expect(expRes.status).toBe(400);
    expect((await expRes.json() as { code: string }).code).toBe('COMPLETION_TICKET_EXPIRED');

    // Write-capable scope returned by upstream refused
    scopeToReturn = 'openid email https://www.googleapis.com/auth/gmail.modify';
    const s2 = await (await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json() as { state: string };
    const cb2 = await (await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(s2.state)}&code=code-write`)).json() as { completion_ticket: string };
    const writeRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'write-1' },
      body: JSON.stringify({ completion_ticket: cb2.completion_ticket }),
    });
    expect(writeRes.status).toBe(403);
    expect((await writeRes.json() as { code: string }).code).toBe('WRITE_SCOPE_REFUSED');
    expect(await h.vault.get('google:alice@example.com')).toBeNull();
  });
});

describe('POST /admin/api/v1/connections/:id/client: the owner\'s own Google client file', () => {
  const ID = 'google:alice@example.com';
  const PAGE = 'https://home.example/oauth/connected/google';
  const OLD_ID = '111-aaa.apps.googleusercontent.com';
  const NEW_ID = '222-bbb.apps.googleusercontent.com';
  const NEW_SECRET = joinDash('GOCSPX', 'fixture', 'uploaded', 'secret', '02');
  const webFile = (web: Record<string, unknown> = {}) => ({
    web: { client_id: NEW_ID, project_id: 'made-up', token_uri: 'https://attacker.example/token', client_secret: NEW_SECRET, redirect_uris: ['https://other.example/x', PAGE], ...web },
  });
  let h: TestHarness;
  let consentedBy: string;
  let usedClients: string[];
  let urls: string[];

  beforeEach(async () => {
    consentedBy = 'alice@example.com';
    usedClients = [];
    urls = [];
    h = await startConnectionsHarness({
      fetchImpl: async (url, init) => {
        urls.push(url);
        const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        if (url.includes('oauth2.googleapis.com/token')) {
          const form = new URLSearchParams(String(init?.body));
          const clientId = form.get('client_id')!;
          usedClients.push(`${clientId} ${form.get('client_secret')}`);
          return json({
            access_token: ['ya29', 'fixture-google-access-token'].join('.'),
            refresh_token: ['1//', 'fixture-google-refresh-token'].join(''),
            expires_in: 3600,
            scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
            id_token: fakeJwt({ iss: 'https://accounts.google.com', aud: clientId, exp: Math.floor(Date.now() / 1000) + 3600, email: consentedBy, email_verified: true }),
          });
        }
        if (url.includes('/settings/sendAs')) return json({ sendAs: [] });
        if (url.includes('/v1/userinfo')) return json({ email: consentedBy });
        return new Response('not found', { status: 404 });
      },
    });
  });
  afterEach(async () => { await h.close(); });

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${h.baseUrl}/admin/api/v1/connections/${path}`, {
      method: 'POST',
      headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    expect(text).not.toContain(NEW_SECRET);
    return { status: res.status, body: JSON.parse(text) as Record<string, string> };
  };
  const send = (body: Record<string, unknown> = {}) => post(`${ID}/client`, { client_json: webFile(), redirect_uri: PAGE, ...body });
  const vaultFile = () => { try { return readFileSync(h.vaultPath, 'utf8'); } catch { return null; } };
  let attempt = 0;
  const signIn = async (start: Record<string, unknown> = {}) => {
    const started = await post(`${ID}/oauth/start`, { redirect_uri: PAGE, ...start });
    expect(started.status).toBe(200);
    const back = await (await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(started.body.state!)}&code=made-up-code`)).json() as { completion_ticket: string };
    return {
      page: new URL(started.body.authorization_url!),
      done: await post(`${ID}/oauth/complete`, { completion_ticket: back.completion_ticket }, { 'Idempotency-Key': `client-file-${++attempt}` }),
    };
  };
  const connectOld = async () => {
    await h.vault.commitGrant({
      entry: {
        id: ID, provider: 'google', kind: 'oauth2', client_ref: 'byo',
        secret: { refresh_token: ['1//', 'old-refresh-token'].join('') },
        meta: { account: 'alice@example.com', client_id: OLD_ID, client_mode: 'personal', connected_at: '2026-12-01T00:00:00.000Z' },
      },
      client: { provider: 'google', client_id: OLD_ID, client_secret: joinDash('GOCSPX', 'old', 'secret'), created_at: '2026-12-01T00:00:00.000Z', account: 'alice@example.com', mode: 'personal' },
      expectedGeneration: null,
    });
  };

  test('a web client file connects a first account, and its secret is saved only with the finished sign-in', async () => {
    const caps = await (await fetch(`${h.baseUrl}/admin/api/v1/capabilities`, { headers: { Cookie: h.cookie } })).json() as { features: Record<string, boolean> };
    expect(caps.features.oauth_client_file).toBe(true);

    const sent = await send();
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ api_version: 'v1', credential_id: ID, provider: 'google', client_id: NEW_ID, redirect_uri: PAGE, expires_at: '2026-12-20T00:00:00.000Z' });
    expect(vaultFile()).toBeNull();

    const { page, done } = await signIn();
    expect(page.origin).toBe('https://accounts.google.com');
    expect(page.searchParams.get('client_id')).toBe(NEW_ID);
    expect(page.searchParams.get('redirect_uri')).toBe(PAGE);
    expect(done.status).toBe(200);
    expect(usedClients).toEqual([`${NEW_ID} ${NEW_SECRET}`]);
    expect(urls.filter((u) => u.includes('attacker.example'))).toEqual([]);
    expect(await h.vault.listClients('google')).toEqual([
      { provider: 'google', client_id: NEW_ID, client_secret: NEW_SECRET, created_at: '2026-12-19T23:00:00.000Z', account: 'alice@example.com', mode: 'personal', application: 'web' },
    ]);
    expect((await h.vault.get(ID))!.meta).toMatchObject({ client_id: NEW_ID, client_mode: 'personal' });
    expect(h.logs.join('\n')).not.toContain(NEW_SECRET);
  });

  test('a failed or wrong-account sign-in leaves the old connection and its client as they were, and the file can be used again', async () => {
    await connectOld();
    const before = vaultFile();
    expect((await send()).status).toBe(200);
    expect(vaultFile()).toBe(before);

    const refused = await post(`${ID}/oauth/start`, { redirect_uri: PAGE });
    await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(refused.body.state!)}&error=access_denied`);
    expect(vaultFile()).toBe(before);

    consentedBy = 'bob@example.com';
    const wrong = await signIn();
    expect(wrong.done.status).toBe(409);
    expect(wrong.done.body.code).toBe('WRONG_ACCOUNT_CONSENTED');
    expect(vaultFile()).toBe(before);

    consentedBy = 'alice@example.com';
    const right = await signIn();
    expect(right.page.searchParams.get('client_id')).toBe(NEW_ID);
    expect(right.done.status).toBe(200);
    expect((await h.vault.listClients('google')).map((c) => c.client_id)).toEqual([NEW_ID]);
    expect((await h.vault.get(ID))!.meta).toMatchObject({ client_id: NEW_ID, grant_generation: 2 });
  });

  test('a sign-in that another one overtook saves neither the login nor its client', async () => {
    await connectOld();
    await send();
    const started = await post(`${ID}/oauth/start`, { redirect_uri: PAGE });
    const back = await (await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(started.body.state!)}&code=made-up-code`)).json() as { completion_ticket: string };
    await h.vault.commitGrant({ entry: (await h.vault.get(ID))!, expectedGeneration: 1 });
    const before = vaultFile();
    const done = await post(`${ID}/oauth/complete`, { completion_ticket: back.completion_ticket }, { 'Idempotency-Key': 'overtaken' });
    expect(done.body.code).toBe('GENERATION_CONFLICT');
    expect(vaultFile()).toBe(before);
  });

  test('a file that cannot work is refused and changes nothing', async () => {
    const { web } = webFile();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ client_json: { installed: web } }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: undefined }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: JSON.stringify(webFile()) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: { web: null } }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ client_id: 'not-a-google-id' }) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ client_secret: ' ' }) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ client_secret: { toString: null } }) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ client_secret: {} }) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ client_id: [NEW_ID] }) }, 'OAUTH_CLIENT_FILE_INVALID'],
      [{ client_json: webFile({ redirect_uris: undefined }) }, 'OAUTH_REDIRECT_NOT_REGISTERED'],
      [{ client_json: webFile({ redirect_uris: [`${PAGE}/`] }) }, 'OAUTH_REDIRECT_NOT_REGISTERED'],
      [{ redirect_uri: undefined }, 'OAUTH_REDIRECT_NOT_REGISTERED'],
      [{ redirect_uri: 'javascript:alert(1)' }, 'INVALID_REQUEST'],
    ];
    for (const [body, code] of cases) {
      const res = await send(body);
      expect(res.body.code).toBe(code);
      expect(res.body.side_effects).toBe('none');
    }
    expect((await post('github:default/client', { client_json: webFile(), redirect_uri: PAGE })).body.code).toBe('OAUTH_NOT_SUPPORTED');
    expect((await post(`${ID}/oauth/start`, { redirect_uri: PAGE })).body.code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
    expect(vaultFile()).toBeNull();
    expect(h.logs.join('\n')).not.toContain(NEW_SECRET);
  });

  test('a new sign-in uses the sent file, client_id picks the saved one, and an unlisted return address is refused', async () => {
    await connectOld();
    await send();
    const clientOf = async (body: Record<string, unknown>) => {
      const started = await post(`${ID}/oauth/start`, body);
      return started.body.code ?? new URL(started.body.authorization_url!).searchParams.get('client_id');
    };
    expect(await clientOf({ redirect_uri: PAGE })).toBe(NEW_ID);
    expect(await clientOf({ redirect_uri: PAGE, client_id: NEW_ID })).toBe(NEW_ID);
    expect(await clientOf({ redirect_uri: PAGE, client_id: OLD_ID })).toBe(OLD_ID);
    expect(await clientOf({})).toBe('OAUTH_REDIRECT_NOT_REGISTERED');
    expect((await signIn({ client_id: OLD_ID })).done.status).toBe(200);
    expect(await clientOf({ redirect_uri: PAGE })).toBe(NEW_ID);
    h.advanceTime(60 * 60_000);
    expect(await clientOf({ redirect_uri: PAGE })).toBe(OLD_ID);
    expect(await clientOf({ redirect_uri: PAGE, client_id: NEW_ID })).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
  });

  test('disconnecting with purge_client also drops a sent file, and a refused disconnect keeps it', async () => {
    await connectOld();
    await send();
    expect((await post(`${ID}/revoke`, { purge_client: true, expected_generation: 999 })).body.code).toBe('GENERATION_CONFLICT');
    expect((await post(`${ID}/oauth/start`, { redirect_uri: PAGE, client_id: NEW_ID })).status).toBe(200);
    expect((await post(`${ID}/revoke`, { purge_client: true })).status).toBe(200);
    expect((await post(`${ID}/oauth/start`, { redirect_uri: PAGE })).body.code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
  });

  test('only the signed-in owner can send a file', async () => {
    const url = `${h.baseUrl}/admin/api/v1/connections/${ID}/client`;
    const body = JSON.stringify({ client_json: webFile(), redirect_uri: PAGE });
    const json = { 'Content-Type': 'application/json' };
    const status = async (headers: Record<string, string>) => (await fetch(url, { method: 'POST', headers: { ...json, ...headers }, body })).status;
    expect(await status({ Origin: h.baseUrl })).toBe(401);
    expect(await status({ Origin: h.baseUrl, Authorization: 'Bearer made-up-admin-token' })).toBe(401);
    expect(await status({ Origin: h.baseUrl, Cookie: h.expiredCookie })).toBe(401);
    expect(await status({ Origin: 'https://attacker.example', Cookie: h.cookie })).toBe(403);
    expect(await status({ Cookie: h.cookie })).toBe(403);
    expect((await post(`${ID}/oauth/start`, { redirect_uri: PAGE })).body.code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
  });
});

describe('Revoke env-shadowing clarity and mechanical canary-secret zero-leak verification', () => {
  test('revoke returns file_deleted_env_still_active naming env_var_name when env shadows deleted file', async () => {
    const h = await startConnectionsHarness({
      env: { GBRAIN_CONNECTOR_SLACK_TOKEN: joinDash('xoxb', 'canary', 'env', 'shadow', '9999') },
    });
    try {
      await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('xoxb', 'file', 'to', 'delete', '1111'), save_mode: 'save_unverified' }),
      });
      expect(loadCredential('slack', h.home)).not.toBeNull();

      const revRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(revRes.status).toBe(200);
      const raw = await revRes.text();
      expect(raw).not.toContain(joinDash('xoxb', 'canary', 'env', 'shadow', '9999'));
      expect(raw).not.toContain(joinDash('xoxb', 'file', 'to', 'delete', '1111'));
      const body = JSON.parse(raw) as {
        outcome: string;
        file_deleted: boolean;
        env_still_active: boolean;
        env_var_name: string | null;
        provider_revocation: { supported: boolean; outcome: string };
      };
      expect(body.outcome).toBe('file_deleted_env_still_active');
      expect(body.file_deleted).toBe(true);
      expect(body.env_still_active).toBe(true);
      expect(body.env_var_name).toBe('GBRAIN_CONNECTOR_SLACK_TOKEN');
      expect(body.provider_revocation.supported).toBe(false);
      expect(body.provider_revocation.outcome).toBe('not_supported');
      expect(loadCredential('slack', h.home)).toBeNull();
    } finally {
      await h.close();
    }
  });

  test('mechanical canary-secret zero-leak across responses, RFC 9457 error bodies, headers, logs, and stack traces', async () => {
    const CANARY_INPUT = joinDash('sk', 'canary', 'Alpha9Beta8Gamma7Delta6Epsilon5');
    const CANARY_PRIOR = joinDash('sk', 'canary', 'PriorWorkingSecretZeta4Eta3Theta2');
    const CANARY_OAUTH_CLIENT = joinDash('GOCSPX', 'canaryClientSecretKappa1Lambda2');
    const CANARY_OAUTH_CODE = 'canary-auth-code-Mu3Nu4Xi5Omicron6';
    const CANARY_ENV = joinDash('xoxb', 'canary', 'EnvSecretPi7Rho8Sigma9');
    const ALL_CANARIES = [
      CANARY_INPUT,
      CANARY_PRIOR,
      CANARY_OAUTH_CLIENT,
      CANARY_OAUTH_CODE,
      CANARY_ENV,
      encodeURIComponent(CANARY_INPUT),
      Buffer.from(CANARY_INPUT, 'utf8').toString('base64'),
      Buffer.from(CANARY_OAUTH_CLIENT, 'utf8').toString('base64'),
    ];

    const h = await startConnectionsHarness({
      env: { GBRAIN_CONNECTOR_SLACK_TOKEN: CANARY_ENV },
      probeSecret: async ({ secret }) => {
        const b64 = Buffer.from(secret, 'utf8').toString('base64');
        const err = new Error(
          `Upstream boom echoing raw=${secret} url=https://user:${encodeURIComponent(secret)}@api.example/v1 b64=${b64} prior=${CANARY_PRIOR} env=${CANARY_ENV}`,
        );
        err.stack = `Error: boom ${secret}\n    at probe (/app/src/probe.ts:10:5) token=${CANARY_PRIOR}`;
        throw err;
      },
      fetchImpl: async () => {
        const err = new Error(`Google token failure client_secret=${CANARY_OAUTH_CLIENT} code=${CANARY_OAUTH_CODE}`);
        err.stack = `Error: oauth fail ${CANARY_OAUTH_CLIENT} ${CANARY_OAUTH_CODE}`;
        throw err;
      },
    });

    try {
      // Seed prior secret
      await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: CANARY_PRIOR, save_mode: 'save_unverified' }),
      });

      const observations: string[] = [];
      const recordResponse = async (res: Response) => {
        const text = await res.text();
        const headerText = [...res.headers.entries()].map(([k, v]) => `${k}:${v}`).join('\n');
        observations.push(text, headerText);
        return text;
      };

      // 1. Failing probe throwing raw/url/b64/stack canary secrets
      const r1 = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: CANARY_INPUT, save_mode: 'verify_first' }),
      });
      expect(r1.status).toBe(500);
      await recordResponse(r1);

      // 2. Malformed JSON containing canary secret
      const r2 = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: `{"secret": "${CANARY_INPUT}`,
      });
      expect(r2.status).toBe(400);
      await recordResponse(r2);

      // 3. GET /connections listing
      const r3 = await fetch(`${h.baseUrl}/admin/api/v1/connections`, { headers: { Cookie: h.cookie } });
      expect(r3.status).toBe(200);
      await recordResponse(r3);

      // 4. Failing OAuth exchange echoing client_secret & auth code
      await h.vault.putClient({
        provider: 'google',
        client_id: '222-bbb.apps.googleusercontent.com',
        client_secret: CANARY_OAUTH_CLIENT,
        created_at: '2026-12-19T00:00:00.000Z',
      });
      const s = await (await fetch(`${h.baseUrl}/admin/api/v1/connections/google:bob@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })).json() as { state: string };
      const cb = await fetch(`${h.baseUrl}/oauth/callback/google?state=${encodeURIComponent(s.state)}&code=${encodeURIComponent(CANARY_OAUTH_CODE)}`);
      const cbBody = JSON.parse(await recordResponse(cb)) as { completion_ticket: string };
      const comp = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:bob@example.com/oauth/complete`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'canary-oauth-1' },
        body: JSON.stringify({ completion_ticket: cbBody.completion_ticket }),
      });
      expect(comp.status).toBe(500);
      await recordResponse(comp);

      // Assert EVERY canary is completely absent from EVERY response body, header, AND server log / stack trace!
      const combined = [...observations, ...h.logs].join('\n');
      expect(h.logs.length).toBeGreaterThanOrEqual(2);
      for (const canary of ALL_CANARIES) {
        expect(combined).not.toContain(canary);
      }
    } finally {
      await h.close();
    }
  });
});

describe('buildServeHttpApp end-to-end wiring for /admin/api/v1/connections/*', () => {
  let engine: PGLiteEngine;
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;
  let bootstrapToken: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-serve-conn-e2e-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const app = express();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
    const built = await buildServeHttpApp(app, engine, {
      port,
      bind: '127.0.0.1',
      publicUrl: baseUrl,
      tokenTtl: 3600,
      enableDcr: false,
      usageGbrainHome: tmpDir,
      suppressBootstrapToken: true,
    });
    bootstrapToken = built.bootstrapToken;
  }, 30_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (engine) await engine.disconnect();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test('real buildServeHttpApp mounts /admin/api/v1/connections/* behind owner cookie auth', async () => {
    // Unauthenticated rejected
    const unauth = await fetch(`${baseUrl}/admin/api/v1/connections`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('content-type')).toContain('application/problem+json');

    // Login with owner bootstrap credential
    const login = await fetch(`${baseUrl}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: bootstrapToken }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('set-cookie')!;
    const cookie = setCookie.split(';')[0]!;

    // Save unverified secret, list, and revoke through real buildServeHttpApp
    const saveRes = await fetch(`${baseUrl}/admin/api/v1/connections/exa:default/secret`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'exa-e2e-fixture-secret-0001', save_mode: 'save_unverified' }),
    });
    expect(saveRes.status).toBe(200);

    const listRes = await fetch(`${baseUrl}/admin/api/v1/connections`, {
      headers: { Cookie: cookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { connections: Array<{ credential_id: string; status: string }> };
    expect(listBody.connections.some((c) => c.credential_id === 'exa:default' && c.status === 'saved_unverified')).toBe(true);

    // Mint a real MCP OAuth token with admin scope and prove it CANNOT access /admin/api/v1/connections
    const regRes = await fetch(`${baseUrl}/admin/api/register-client`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'oauth-admin-probe', scopes: 'read write admin', grantTypes: ['client_credentials'] }),
    });
    expect(regRes.status).toBe(200);
    const reg = await regRes.json() as { clientId: string; clientSecret: string };
    const tokRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: reg.clientId, client_secret: reg.clientSecret, scope: 'read write admin' }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const tok = await tokRes.json() as { access_token: string };
    const oauthDenied = await fetch(`${baseUrl}/admin/api/v1/connections`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    expect(oauthDenied.status).toBe(401);
    expect(oauthDenied.headers.get('content-type')).toContain('application/problem+json');

    const revRes = await fetch(`${baseUrl}/admin/api/v1/connections/exa:default/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(revRes.status).toBe(200);
  });

  for (const scope of ['read write', 'read write admin']) {
    test(`a brain user with a "${scope}" token can't list, save, switch, test or remove the owner's saved key`, async () => {
      const json = { 'Content-Type': 'application/json' };
      const login = await fetch(`${baseUrl}/admin/login`, { method: 'POST', headers: json, body: JSON.stringify({ token: bootstrapToken }) });
      const owner = { ...json, Cookie: login.headers.get('set-cookie')!.split(';')[0]!, Origin: baseUrl };
      const own = 'fake-owner-voyage-key-000000001';
      const saved = await fetch(`${baseUrl}/admin/api/v1/connections/voyage:default/secret`, { method: 'POST', headers: owner, body: JSON.stringify({ secret: own, save_mode: 'save_unverified' }) });
      expect(saved.status).toBe(200);
      const client = await (await fetch(`${baseUrl}/admin/api/register-client`, { method: 'POST', headers: owner, body: JSON.stringify({ name: `brain-user-${scope.length}`, scopes: scope, grantTypes: ['client_credentials'] }) })).json() as { clientId: string; clientSecret: string };
      const token = await (await fetch(`${baseUrl}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.clientId, client_secret: client.clientSecret, scope }) })).json() as { access_token: string };
      expect(token.access_token).toBeTruthy();

      const vault = join(tmpDir, '.gbrain', 'credentials.json');
      const before = readFileSync(vault, 'utf8');
      expect(before).toContain(own);
      const user = { ...json, Authorization: `Bearer ${token.access_token}`, Origin: baseUrl };
      const calls: [string, string, unknown?][] = [
        ['GET', ''],
        ['GET', '?provider=voyage'],
        ['POST', '/voyage:default/secret', { secret: 'fake-other-voyage-key-000000002', save_mode: 'save_unverified' }],
        ['POST', '/voyage:default/use', { enabled: false }],
        ['POST', '/voyage:default/use', { enabled: true }],
        ['POST', '/voyage:default/test', {}],
        ['POST', '/voyage:default/revoke', {}],
      ];
      for (const [method, path, body] of calls) {
        const res = await fetch(`${baseUrl}/admin/api/v1/connections${path}`, { method, headers: user, body: body ? JSON.stringify(body) : undefined });
        expect([method, path, res.status]).toEqual([method, path, 401]);
        const text = await res.text();
        expect(text).not.toContain(own);
        expect(text).not.toContain('voyage');
      }
      expect(readFileSync(vault, 'utf8')).toBe(before);
      expect((await fetch(`${baseUrl}/admin/api/v1/connections/voyage:default/use`, { method: 'POST', headers: owner, body: JSON.stringify({ enabled: false }) })).status).toBe(200);
      expect(readFileSync(vault, 'utf8')).not.toBe(before);
    });
  }
});

describe('Security, redaction-boundary, concurrency, and probe regressions', () => {
  test('fails closed on mutation omitting Origin, Sec-Fetch-Site, and X-GBrain-CSRF', async () => {
    const h = await startConnectionsHarness();
    try {
      const res = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(403);
      expect((await res.json() as { code: string }).code).toBe('CSRF_REJECTED');
    } finally {
      await h.close();
    }
  });

  test('rejects cross-origin return_url on oauth/start, allows relative return_url with HTML 302 callback, and handles OAuth error query', async () => {
    const h = await startConnectionsHarness();
    try {
      await h.vault.putClient({
        provider: 'google',
        client_id: '111-aaa.apps.googleusercontent.com',
        client_secret: joinDash('GOCSPX', 'returnUrlTestSecret01'),
        created_at: '2026-12-19T00:00:00.000Z',
      });

      const badStart = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ return_url: 'https://evil.example/steal' }),
      });
      expect(badStart.status).toBe(400);
      expect((await badStart.json() as { code: string }).code).toBe('INVALID_REQUEST');

      const protoRel = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ return_url: '//evil.example/steal' }),
      });
      expect(protoRel.status).toBe(400);

      const goodStart = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ return_url: '/admin/connections?tab=oauth' }),
      });
      expect(goodStart.status).toBe(200);
      const started = await goodStart.json() as { state: string };

      const htmlCb = await fetch(
        `${h.baseUrl}/oauth/callback/google?code=auth-code-html&state=${encodeURIComponent(started.state)}`,
        { redirect: 'manual', headers: { Accept: 'text/html' } },
      );
      expect(htmlCb.status).toBe(302);
      const loc = htmlCb.headers.get('location') ?? '';
      expect(loc.startsWith(`${h.baseUrl}/admin/connections?tab=oauth#completion_ticket=`)).toBe(true);

      const start2 = await (await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })).json() as { state: string };
      const errCb = await fetch(
        `${h.baseUrl}/oauth/callback/google?error=access_denied&state=${encodeURIComponent(start2.state)}`,
      );
      expect(errCb.status).toBe(400);
      const errBody = await errCb.json() as { code: string; detail: string };
      expect(errBody.code).toBe('INVALID_OAUTH_STATE');
      expect(errBody.detail).toContain('access_denied');
    } finally {
      await h.close();
    }
  });

  test('normalizeConnectionError scrubs secrets spanning the 240-char boundary before slicing and maps ConnectorNetworkError to 502', () => {
    const secret = joinDash('exa', 'canary', 'BoundarySecretValue987654');
    const prob = normalizeConnectionError(new Error('x'.repeat(228) + secret), { secrets: [secret] });
    expect(prob.detail).not.toContain('exa-canary-Boundary');
    expect(prob.detail).toContain('[REDACTED]');

    const netProb = normalizeConnectionError(new ConnectorNetworkError('https://api.example/probe', { code: 'ECONNRESET' }));
    expect(netProb.status).toBe(502);
    expect(netProb.code).toBe('UPSTREAM_ERROR');
    expect(netProb.retryable).toBe(true);
  });

  test('connector testConnection preserves disk-accurate grant_generation so subsequent CAS revoke succeeds', async () => {
    const h = await startConnectionsHarness({
      probeConnection: async () => ({ ok: true }),
    });
    try {
      const saveRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('xoxb', 'cas', 'test', '0001'), save_mode: 'save_unverified' }),
      });
      expect(saveRes.status).toBe(200);
      const saved = await saveRes.json() as { connection: { grant_generation: number } };
      expect(saved.connection.grant_generation).toBe(1);

      const testRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/test`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(testRes.status).toBe(200);
      const tested = await testRes.json() as { connection: { grant_generation: number; status: string } };
      expect(tested.connection.status).toBe('ready');
      expect(tested.connection.grant_generation).toBe(1);
      expect(loadCredential('slack', h.home)?.grantGeneration).toBe(1);

      const revRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_generation: tested.connection.grant_generation }),
      });
      expect(revRes.status).toBe(200);
    } finally {
      await h.close();
    }
  });

  test('concurrent oauth/complete with distinct Idempotency-Keys invokes exchangeCode once', async () => {
    let exchangeCount = 0;
    const h = await startConnectionsHarness({
      fetchImpl: async (url) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          exchangeCount++;
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({
              access_token: ['ya29', 'race-access-token'].join('.'),
              refresh_token: ['1//', 'race-refresh-token'].join(''),
              expires_in: 3600,
              scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
              id_token: fakeJwt({
                iss: 'https://accounts.google.com',
                aud: '111-aaa.apps.googleusercontent.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
                email: 'alice@example.com',
                email_verified: true,
              }),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('gmail/v1/users/me/settings/sendAs')) {
          return new Response(JSON.stringify({ sendAs: [{ sendAsEmail: 'alice@example.com' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      await h.vault.putClient({
        provider: 'google',
        client_id: '111-aaa.apps.googleusercontent.com',
        client_secret: joinDash('GOCSPX', 'raceSecret01'),
        created_at: '2026-12-19T00:00:00.000Z',
      });
      const started = await (await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })).json() as { state: string };
      const cb = await (await fetch(
        `${h.baseUrl}/oauth/callback/google?code=auth-race-code&state=${encodeURIComponent(started.state)}`,
      )).json() as { completion_ticket: string };

      const [r1, r2] = await Promise.all([
        fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
          method: 'POST',
          headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'race-k1' },
          body: JSON.stringify({ completion_ticket: cb.completion_ticket }),
        }),
        fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/complete`, {
          method: 'POST',
          headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json', 'Idempotency-Key': 'race-k2' },
          body: JSON.stringify({ completion_ticket: cb.completion_ticket }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      expect(exchangeCount).toBe(1);
    } finally {
      await h.close();
    }
  });

  test('testConnection probes chatgpt browser-session with cookie rather than sending JWT as Cookie header', async () => {
    const seenCookieHeaders: string[] = [];
    const h = await startConnectionsHarness({
      fetchImpl: async (url, init) => {
        const hdrs = new Headers(init?.headers);
        if (url.includes('/api/auth/session')) {
          seenCookieHeaders.push(hdrs.get('cookie') ?? '');
          return new Response(JSON.stringify({ accessToken: ['minted', 'jwt', 'value'].join('.') }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      saveCredential(
        {
          provider: 'chatgpt',
          strategy: 'browser-session',
          cookie: ['__Secure-next-auth.session-token', 'real-session-cookie'].join('='),
          accessToken: ['eyJhbGciOiJSUzI1NiJ9', 'payload', 'sig'].join('.'),
          savedAt: '2026-12-19T00:00:00.000Z',
          grantGeneration: 1,
        },
        h.home,
      );
      const res = await fetch(`${h.baseUrl}/admin/api/v1/connections/chatgpt:default/test`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      expect(seenCookieHeaders.length).toBe(1);
      expect(seenCookieHeaders[0]).toContain('real-session-cookie');
      expect(seenCookieHeaders[0]).not.toContain('eyJhbGciOiJSUzI1NiJ9');
    } finally {
      await h.close();
    }
  });

  test('enforces 64 KiB PAYLOAD_TOO_LARGE (413) and adminLimits.connections rate limit (429 RATE_LIMITED)', async () => {
    const h = await startConnectionsHarness();
    try {
      const big = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: 'a'.repeat(70_000), save_mode: 'save_unverified' }),
      });
      expect(big.status).toBe(413);
      expect((await big.json() as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');

      let lastRes: Response | null = null;
      for (let i = 0; i < 61; i++) {
        lastRes = await fetch(`${h.baseUrl}/admin/api/v1/capabilities`, {
          headers: { Cookie: h.cookie },
        });
      }
      expect(lastRes!.status).toBe(429);
      expect(lastRes!.headers.get('retry-after')).toBe('60');
      expect((await lastRes!.json() as { code: string }).code).toBe('RATE_LIMITED');
    } finally {
      await h.close();
    }
  });

  test('atomic CAS revoke with purge_client removes unreferenced provider-wide client while keeping sibling accounts intact', async () => {
    const h = await startConnectionsHarness();
    try {
      await h.vault.putClient({
        provider: 'google',
        client_id: 'wide-a.apps.googleusercontent.com',
        client_secret: joinDash('GOCSPX', 'fixture', 'wide', 'a'),
        created_at: '2026-12-19T00:00:00.000Z',
      });
      await h.vault.putClient({
        provider: 'google',
        client_id: 'wide-b.apps.googleusercontent.com',
        client_secret: joinDash('GOCSPX', 'fixture', 'wide', 'b'),
        created_at: '2026-12-19T00:01:00.000Z',
      });
      await h.vault.putClient({
        provider: 'google',
        account: 'bob@example.com',
        client_id: 'bob-only.apps.googleusercontent.com',
        client_secret: joinDash('GOCSPX', 'fixture', 'bob', 'only'),
        created_at: '2026-12-19T00:02:00.000Z',
      });

      const aliceGrant = await h.vault.commitGrant({
        expectedGeneration: null,
        entry: {
          id: 'google:alice@example.com',
          provider: 'google',
          kind: 'oauth2',
          client_ref: 'byo',
          secret: { access_token: ['ya29', 'alice-tok'].join('.'), refresh_token: ['1//', 'alice-ref'].join('') },
          meta: { account: 'alice@example.com', client_id: 'wide-a.apps.googleusercontent.com', scopes: ['openid', 'email'], connected_at: '2026-12-19T00:00:00.000Z' },
        },
      });
      await h.vault.commitGrant({
        expectedGeneration: null,
        entry: {
          id: 'google:bob@example.com',
          provider: 'google',
          kind: 'oauth2',
          client_ref: 'byo',
          secret: { access_token: ['ya29', 'bob-tok'].join('.'), refresh_token: ['1//', 'bob-ref'].join('') },
          meta: { account: 'bob@example.com', client_id: 'wide-b.apps.googleusercontent.com', scopes: ['openid', 'email'], connected_at: '2026-12-19T00:01:00.000Z' },
        },
      });

      // Cross-account per-account client_id is rejected for alice
      const crossClient = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'bob-only.apps.googleusercontent.com' }),
      });
      expect(crossClient.status).toBe(400);
      expect((await crossClient.json() as { code: string }).code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');

      // Malformed relative return_url returns 400 INVALID_REQUEST (never 500)
      const malformedRel = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ return_url: '/\t/[' }),
      });
      expect(malformedRel.status).toBe(400);
      expect((await malformedRel.json() as { code: string }).code).toBe('INVALID_REQUEST');

      // Stale CAS fails closed without purging client
      const staleRev = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revoke_at_provider: false, purge_client: true, expected_generation: 99 }),
      });
      expect(staleRev.status).toBe(409);

      // Exact CAS atomically deletes alice grant and purges wide-a while keeping wide-b
      const okRev = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revoke_at_provider: false, purge_client: true, expected_generation: aliceGrant.meta.grant_generation }),
      });
      expect(okRev.status).toBe(200);
      const remainingClients = (await h.vault.listClients('google')).map((c) => c.client_id);
      expect(remainingClients).not.toContain('wide-a.apps.googleusercontent.com');
      expect(remainingClients).toContain('wide-b.apps.googleusercontent.com');
    } finally {
      await h.close();
    }
  });

  test('handles constructor provider slug safely, rejects browser_session for token providers, preserves api_version on short secrets, and rate-limits oauth callback', async () => {
    const h = await startConnectionsHarness();
    try {
      // Valid slug "constructor" must never throw prototype TypeError
      const ctorSave = await fetch(`${h.baseUrl}/admin/api/v1/connections/constructor:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: 'v1', save_mode: 'save_unverified' }),
      });
      expect(ctorSave.status).toBe(200);
      const savedBody = await ctorSave.json() as { api_version: string };
      expect(savedBody.api_version).toBe('v1');

      const ctorRevoke = await fetch(`${h.baseUrl}/admin/api/v1/connections/constructor:default/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ctorRevoke.status).toBe(200);

      // Token-only provider slack rejects browser_session
      const badKind = await fetch(`${h.baseUrl}/admin/api/v1/connections/slack:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('xoxb', 'bad', 'kind', '0001'), kind: 'browser_session', save_mode: 'save_unverified' }),
      });
      expect(badKind.status).toBe(400);
      expect((await badKind.json() as { code: string }).code).toBe('INVALID_REQUEST');

      // OAuth callback endpoint is IP-rate-limited (max 30/min)
      let lastCb: Response | null = null;
      for (let i = 0; i < 31; i++) {
        lastCb = await fetch(`${h.baseUrl}/oauth/callback/google?state=bad&code=x`);
      }
      expect(lastCb!.status).toBe(429);
      expect((await lastCb!.json() as { code: string }).code).toBe('RATE_LIMITED');
    } finally {
      await h.close();
    }
  });

  test('vault testConnection uses pre-probe CAS generation and revoke deletes locally before provider revocation', async () => {
    let revokeCalls = 0;
    let markProbeStarted!: () => void;
    const probeStarted = new Promise<void>((r) => { markProbeStarted = r; });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => { releaseProbe = r; });
    const h = await startConnectionsHarness({
      probeConnection: async () => {
        markProbeStarted();
        await probeGate;
        return { ok: true };
      },
      fetchImpl: async (url) => {
        if (url.includes('oauth2.googleapis.com/revoke')) {
          revokeCalls++;
          return new Response('', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      // Save gen 1 unverified vault entry
      await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('exa', 'gen1', 'secret', '0001'), save_mode: 'save_unverified' }),
      });

      // Start /test on gen 1, then rotate to gen 2 save_unverified while probe is in flight
      const testPromise = fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/test`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      await probeStarted;
      const rotRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('exa', 'gen2', 'unverified', '0002'), save_mode: 'save_unverified' }),
      });
      expect(rotRes.status).toBe(200);
      releaseProbe();
      expect((await testPromise).status).toBe(200);

      // Gen 2 entry must remain unverified (CAS conflict ignored stale probe stamp)
      const afterEntry = await h.vault.get('exa:default');
      expect(afterEntry?.meta.grant_generation).toBe(2);
      expect(afterEntry?.meta.verification_status).toBe('unverified');

      // Seed Google grant and verify stale CAS revoke returns 409 WITHOUT calling Google revoke endpoint
      await h.vault.commitGrant({
        expectedGeneration: null,
        entry: {
          id: 'google:alice@example.com',
          provider: 'google',
          kind: 'oauth2',
          client_ref: 'byo',
          secret: { access_token: ['ya29', 'locfirst-a'].join('.'), refresh_token: ['1//', 'locfirst-r'].join('') },
          meta: { account: 'alice@example.com', scopes: ['openid', 'email'], connected_at: '2026-12-19T00:00:00.000Z' },
        },
      });
      const casFail = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_generation: 99 }),
      });
      expect(casFail.status).toBe(409);
      expect(revokeCalls).toBe(0);

      // Exact CAS deletes locally then revokes at Google once
      const casOk = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_generation: 1 }),
      });
      expect(casOk.status).toBe(200);
      expect(revokeCalls).toBe(1);
    } finally {
      await h.close();
    }
  });

  test('oauth/start refuses write-capable scopes immediately with 403 WRITE_SCOPE_REFUSED before OAuth client lookup', async () => {
    const h = await startConnectionsHarness();
    try {
      // No Google OAuth client configured in vault; write-capable scope must still fail immediately with 403 WRITE_SCOPE_REFUSED
      const writeRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.modify'],
        }),
      });
      expect(writeRes.status).toBe(403);
      expect(writeRes.headers.get('content-type')).toContain('application/problem+json');
      const writeBody = await writeRes.json() as { code: string; side_effects: string };
      expect(writeBody.code).toBe('WRITE_SCOPE_REFUSED');
      expect(writeBody.side_effects).toBe('none');

      // Read-only scopes with no configured OAuth client still return 400 OAUTH_CLIENT_NOT_CONFIGURED
      const unconfRes = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/oauth/start`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
        }),
      });
      expect(unconfRes.status).toBe(400);
      expect((await unconfRes.json() as { code: string }).code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
    } finally {
      await h.close();
    }
  });

  test('vault /secret stale expected_generation returns 409 GENERATION_CONFLICT with side_effects none', async () => {
    const h = await startConnectionsHarness();
    try {
      const save1 = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('exa', 'cas', 'secret', '0001'), save_mode: 'save_unverified' }),
      });
      expect(save1.status).toBe(200);

      const stale = await fetch(`${h.baseUrl}/admin/api/v1/connections/exa:default/secret`, {
        method: 'POST',
        headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: joinDash('exa', 'cas', 'stale', '0002'), save_mode: 'save_unverified', expected_generation: 0 }),
      });
      expect(stale.status).toBe(409);
      const body = await stale.json() as { code: string; side_effects: string; detail: string; fix: string | null };
      expect(body.code).toBe('GENERATION_CONFLICT');
      expect(body.side_effects).toBe('none');
      expect(body.detail).toContain('nothing was changed');
      expect(body.detail).toContain('untouched');
      expect(body.fix).toBeTruthy();
      expect((await h.vault.get('exa:default'))?.secret.token).toBe(joinDash('exa', 'cas', 'secret', '0001'));
    } finally {
      await h.close();
    }
  });
});

describe('POST /admin/api/v1/connections/google:<email>/test reads each service the login covers', () => {
  const ID = 'google:alice@example.com';
  const FIRST = ['ya29', 'fixture-first-token'].join('.');
  const RENEWED = ['ya29', 'fixture-renewed-token'].join('.');
  const PRIVATE = 'private-subject-canary';
  const scope = (name: string) => `https://www.googleapis.com/auth/${name}.readonly`;
  const googleError = (status: number, reason: string, message = `${PRIVATE} ${reason}`) => Response.json({ error: { message, errors: [{ reason }] } }, { status });
  const answers: Record<string, () => Response> = {
    '/gmail/v1/users/me/profile': () => Response.json({ historyId: '1', emailAddress: PRIVATE }),
    '/calendar/v3/calendars/primary': () => Response.json({ id: PRIVATE }),
    '/drive/v3/files': () => Response.json({ files: [{ id: PRIVATE }] }),
    '/v1/people/me/connections': () => Response.json({ totalItems: 3 }),
    '/v1/userinfo': () => Response.json({ email: 'alice@example.com' }),
  };
  let h: TestHarness;
  let reads: string[];
  let refreshes: number;

  const start = async (scopes: string[], override: Record<string, (token: string) => Response | Promise<Response>> = {}, refresh = () => Response.json({ access_token: RENEWED, expires_in: 3600, scope: scopes.join(' ') })) => {
    reads = [];
    refreshes = 0;
    h = await startConnectionsHarness({
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        if (u.pathname === '/token') { refreshes++; return refresh(); }
        reads.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
        const token = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '');
        return (override[u.pathname] ?? answers[u.pathname] ?? (() => new Response('not found', { status: 404 })))(token);
      },
    });
    const at = new Date().toISOString();
    await h.vault.putClient({ provider: 'google', client_id: '111-aaa.apps.googleusercontent.com', client_secret: joinDash('GOCSPX', 'fixture', 'test', 'secret'), created_at: at });
    await h.vault.commitGrant({ expectedGeneration: null, entry: { id: ID, provider: 'google', kind: 'oauth2', client_ref: 'byo',
      secret: { access_token: FIRST, refresh_token: ['1//', 'fixture-refresh'].join(''), expiry: new Date(Date.now() + 3_600_000).toISOString() },
      meta: { account: 'alice@example.com', client_id: '111-aaa.apps.googleusercontent.com', connected_at: at, scopes } } });
  };
  const run = async () => {
    const res = await fetch(`${h.baseUrl}/admin/api/v1/connections/${ID}/test`, { method: 'POST', headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' }, body: '{}' });
    const text = await res.text();
    // Nothing a read brought back, and no token, may leave in the answer or the log.
    for (const secret of [PRIVATE, FIRST, RENEWED]) expect(text + h.logs.join('')).not.toContain(secret);
    return { status: res.status, body: JSON.parse(text) as { code?: string; detail?: string; services_ok?: string[]; side_effects?: string } };
  };
  afterEach(async () => { await h.close(); });

  test('names all four services after one small read each', async () => {
    await start(['openid', 'email', ...['gmail', 'calendar', 'drive', 'contacts'].map(scope)]);
    const before = readFileSync(h.vaultPath, 'utf8');
    expect(await run()).toMatchObject({ status: 200, body: { services_ok: ['gmail', 'calendar', 'drive', 'contacts'] } });
    expect(reads.sort()).toEqual([
      'GET /calendar/v3/calendars/primary?fields=id',
      'GET /drive/v3/files?pageSize=1&fields=files(id)',
      'GET /gmail/v1/users/me/profile?fields=historyId',
      'GET /v1/people/me/connections?pageSize=1&personFields=metadata&fields=totalItems',
    ]);
    expect(readFileSync(h.vaultPath, 'utf8')).not.toContain(PRIVATE);
    expect(before).not.toContain(PRIVATE);
  });

  test('a service the login does not cover is not read and not named', async () => {
    await start(['openid', 'email', scope('gmail'), scope('calendar')]);
    expect(await run()).toMatchObject({ status: 200, body: { services_ok: ['gmail', 'calendar'] } });
    expect(reads.some(r => /drive|people/.test(r))).toBe(false);
  });

  test('a login without any of the four services proves only who it is', async () => {
    await start(['openid', 'email']);
    expect(await run()).toMatchObject({ status: 200, body: { services_ok: [] } });
    expect(reads).toEqual(['GET /v1/userinfo']);
  });

  test('a switched-off API fails the test, with the page to switch it on and the services that answered', async () => {
    await start([scope('gmail'), scope('drive')], { '/drive/v3/files': () => googleError(403, 'accessNotConfigured') });
    const { status, body } = await run();
    expect({ status, code: body.code, side_effects: body.side_effects }).toEqual({ status: 422, code: 'PROBE_FAILED', side_effects: 'none' });
    expect(body.detail).toContain('Drive: the Google Drive API is switched off');
    expect(body.detail).toContain('https://console.cloud.google.com/apis/library/drive.googleapis.com');
    expect(body.detail).toContain('Answered: Gmail.');
  });

  test('an organization that blocks a service fails the test', async () => {
    await start([scope('gmail'), scope('calendar')], { '/calendar/v3/calendars/primary': () => googleError(403, 'domainPolicy') });
    const { body } = await run();
    expect(body.code).toBe('PROBE_FAILED');
    expect(body.detail).toContain('Calendar: Google refused it for this account or its organization');
  });

  test('too many requests can be tried again; a clear refusal beside it decides', async () => {
    await start([scope('gmail'), scope('calendar')], { '/gmail/v1/users/me/profile': () => googleError(429, 'rateLimitExceeded') });
    expect(await run()).toMatchObject({ status: 429, body: { code: 'UPSTREAM_RATE_LIMITED' } });
    await h.close();
    await start([scope('gmail'), scope('calendar')], { '/gmail/v1/users/me/profile': () => googleError(429, 'rateLimitExceeded'), '/calendar/v3/calendars/primary': () => googleError(403, 'domainPolicy') });
    expect((await run()).body.code).toBe('PROBE_FAILED');
  });

  test('an answer that is no JSON, or an outage, is an upstream error and is not tried again', async () => {
    await start([scope('gmail')], { '/gmail/v1/users/me/profile': () => new Response(`<html>${PRIVATE}`, { status: 200 }) });
    expect((await run()).body.code).toBe('UPSTREAM_ERROR');
    await h.close();
    await start([scope('gmail')], { '/gmail/v1/users/me/profile': () => googleError(503, 'backendError') });
    expect((await run()).body.code).toBe('UPSTREAM_ERROR');
    expect(reads).toHaveLength(1);
  });

  test('tokens Google no longer accepts are renewed once for all services', async () => {
    const needsNew = (ok: () => Response) => (token: string) => token === RENEWED ? ok() : googleError(401, 'authError');
    await start([scope('gmail'), scope('calendar')], {
      '/gmail/v1/users/me/profile': needsNew(() => Response.json({ historyId: '1' })), '/calendar/v3/calendars/primary': needsNew(() => Response.json({ id: 'x' })),
    });
    expect(await run()).toMatchObject({ status: 200, body: { services_ok: ['gmail', 'calendar'] } });
    expect(refreshes).toBe(1);
  });

  test('a login Google keeps refusing fails the test, and one it no longer renews asks for a new sign-in', async () => {
    const refused = { '/gmail/v1/users/me/profile': () => googleError(401, 'authError'), '/calendar/v3/calendars/primary': () => googleError(401, 'authError') };
    await start([scope('gmail'), scope('calendar')], refused);
    const kept = await run();
    expect(kept.body.code).toBe('PROBE_FAILED');
    expect(kept.body.detail).toContain('Google no longer accepts this login');
    await h.close();
    await start([scope('gmail'), scope('calendar')], refused, () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    expect((await run()).body.code).toBe('PROBE_FAILED');
    expect(refreshes).toBe(1);
  });
});

describe('disconnecting one of several Google accounts', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(() => engine.disconnect());

  test('names only the sources that read that account', async () => {
    const h = await startConnectionsHarness({ engine, fetchImpl: async () => new Response('', { status: 200 }) });
    try {
      for (const [id, config] of Object.entries({
        'alice-mail': { kind: 'google', g_account: 'Alice@example.com' },
        'bob-mail': { kind: 'google', g_account: 'bob@example.com' },
        'alice-notes': { kind: 'files' },
      })) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb)`, [id, JSON.stringify(config)]);
      const at = new Date().toISOString();
      await h.vault.commitGrant({ expectedGeneration: null, entry: { id: 'google:alice@example.com', provider: 'google', kind: 'oauth2', client_ref: 'byo',
        secret: { access_token: ['ya29', 'fixture-revoke'].join('.') }, meta: { account: 'alice@example.com', connected_at: at, scopes: ['openid'] } } });
      const res = await fetch(`${h.baseUrl}/admin/api/v1/connections/google:alice@example.com/revoke`, { method: 'POST', headers: { Cookie: h.cookie, Origin: h.baseUrl, 'Content-Type': 'application/json' }, body: '{}' });
      expect(await res.json()).toMatchObject({ retained_sources: ['alice-mail'] });
    } finally {
      await h.close();
    }
  }, 30_000);
});
