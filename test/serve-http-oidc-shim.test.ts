/**
 * External OIDC discovery and shim routes (mountExternalOidc in src/commands/serve-http-oidc.ts).
 *
 * Protects: with OIDC advertised, protected-resource metadata names the external issuer (or this server's /oidc
 * shim) first and keeps gbrain's own issuer; the shim publishes path-based AS metadata built from the issuer's
 * endpoints, hands out the one pre-registered public client on /oidc/register, and passes /oidc/token through,
 * answering a dead grant's `invalid_request` as `invalid_grant` while leaving every other answer untouched. With OIDC
 * off (or not advertised) nothing is mounted. No network: the IdP is a local fake.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import express, { type RequestHandler } from 'express';
import type { Server } from 'node:http';
import { parseOidcConfig } from '../src/core/oidc/config.ts';
import { ExternalOidcVerifier } from '../src/core/oidc/verifier.ts';
import { asInvalidGrant, mountExternalOidc, type ExternalOidc } from '../src/commands/serve-http-oidc.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { FakeIssuer, ISSUER, RESOURCE } from './helpers/oidc-issuer.ts';

const PRM_PATH = '/.well-known/oauth-protected-resource/mcp';
const passThrough: RequestHandler = (_req, _res, next) => next();
let server: Server | null = null;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>(r => server ? server.close(() => r()) : r());
  server = null;
});

interface TokenCall { url: string; body: string; headers: Record<string, string> }

async function start(configOver: Record<string, unknown> | null, upstream: (call: TokenCall) => Response = () => Response.json({ access_token: 'x' })) {
  const calls: TokenCall[] = [];
  const issuer = new FakeIssuer();
  let externalOidc: ExternalOidc | null = null;
  if (configOver) {
    const config = parseOidcConfig({ issuer: ISSUER, mappings: [{ group: 'g', client: 'c' }], ...configOver }, new URL(RESOURCE));
    externalOidc = {
      config,
      verifier: new ExternalOidcVerifier(config, { fetchJson: (u, h) => issuer.fetchJson(u, h), log: () => {} }),
      shimIssuer: config.shim ? 'https://brain.example.com/oidc' : null,
      fetch: (async (url: string, init: RequestInit) => {
        const call = { url, body: Buffer.from(init.body as Uint8Array).toString('utf8'), headers: init.headers as Record<string, string> };
        calls.push(call);
        return upstream(call);
      }) as unknown as typeof fetch,
    };
  }
  const app = express();
  const ctx = { externalOidc, resourceMetadataUrl: `https://brain.example.com${PRM_PATH}`, ccRateLimiter: passThrough } as unknown as ServeHttpContext;
  mountExternalOidc(app, ctx, passThrough);
  // Stand-in for the MCP SDK's protected-resource metadata handler.
  app.get(PRM_PATH, (_req, res) => { res.json({ resource: RESOURCE, authorization_servers: ['https://brain.example.com/'], scopes_supported: ['read', 'write'] }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server!.once('listening', () => r()));
  return { base: `http://127.0.0.1:${(server!.address() as { port: number }).port}`, calls };
}

const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

describe('protected-resource metadata', () => {
  test('off: the SDK document is unchanged and no /oidc route exists', async () => {
    const { base } = await start(null);
    expect(await (await fetch(base + PRM_PATH)).json()).toEqual({ resource: RESOURCE, authorization_servers: ['https://brain.example.com/'], scopes_supported: ['read', 'write'] });
    expect((await fetch(base + '/.well-known/oauth-authorization-server/oidc')).status).toBe(404);
  });

  test('advertise: false changes nothing', async () => {
    const { base } = await start({ advertise: false });
    expect((await (await fetch(base + PRM_PATH)).json()).authorization_servers).toEqual(['https://brain.example.com/']);
  });

  test('advertised without shim: the external issuer comes first, gbrain stays listed, OIDC scopes are advertised', async () => {
    const { base } = await start({});
    const doc = await (await fetch(base + PRM_PATH)).json();
    expect(doc.authorization_servers).toEqual([ISSUER, 'https://brain.example.com/']);
    expect(doc.scopes_supported).toEqual(['openid', 'profile', 'email', 'groups', 'offline_access']);
    expect((await fetch(base + '/oidc/register', { method: 'POST' })).status).toBe(404);
  });
});

describe('/oidc shim', () => {
  const shim = { shim: { public_client_id: 'mcp-public-client', token_proxy: true } };

  test('metadata names the shim issuer, the IdP authorize endpoint, the proxy and the registration shim', async () => {
    const { base } = await start(shim);
    expect((await (await fetch(base + PRM_PATH)).json()).authorization_servers[0]).toBe('https://brain.example.com/oidc');
    for (const path of ['/.well-known/oauth-authorization-server/oidc', '/.well-known/openid-configuration/oidc', '/oidc/.well-known/openid-configuration']) {
      const doc = await (await fetch(base + path)).json();
      expect(doc).toMatchObject({
        issuer: 'https://brain.example.com/oidc',
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: 'https://brain.example.com/oidc/token',
        registration_endpoint: 'https://brain.example.com/oidc/register',
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
  });

  test('without token_proxy the metadata points at the IdP token endpoint and /oidc/token is absent', async () => {
    const { base } = await start({ shim: { public_client_id: 'mcp-public-client' } });
    expect((await (await fetch(base + '/.well-known/oauth-authorization-server/oidc')).json()).token_endpoint).toBe(`${ISSUER}/api/oidc/token`);
    expect((await fetch(base + '/oidc/token', form({ grant_type: 'refresh_token' }))).status).toBe(404);
  });

  test('registration hands out the pre-registered public client and issues no secret', async () => {
    const { base } = await start(shim);
    const res = await fetch(base + '/oidc/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: ['http://localhost:33418/callback'], token_endpoint_auth_method: 'client_secret_post' }) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ client_id: 'mcp-public-client', token_endpoint_auth_method: 'none', redirect_uris: ['http://localhost:33418/callback'] });
    expect(body.client_secret).toBeUndefined();
  });

  test('token proxy forwards the request unchanged and rewrites only a dead grant to invalid_grant', async () => {
    let answer: { status: number; body: Record<string, unknown> } = { status: 400, body: { error: 'invalid_request', error_description: 'Errors.OIDCSession.RefreshTokenInvalid' } };
    const { base, calls } = await start(shim, () => Response.json(answer.body, { status: answer.status }));
    const res = await fetch(base + '/oidc/token', form({ grant_type: 'refresh_token', refresh_token: 'rt-1', client_id: 'mcp-public-client' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_grant' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(calls[0].url).toBe(`${ISSUER}/api/oidc/token`);
    expect(new URLSearchParams(calls[0].body).get('refresh_token')).toBe('rt-1');

    answer = { status: 400, body: { error: 'invalid_request', error_description: 'missing redirect_uri' } };
    expect(await (await fetch(base + '/oidc/token', form({ grant_type: 'authorization_code', code: 'c' }))).json()).toMatchObject({ error: 'invalid_request' });
    answer = { status: 200, body: { access_token: 'at', token_type: 'Bearer' } };
    const ok = await fetch(base + '/oidc/token', form({ grant_type: 'authorization_code', code: 'c' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ access_token: 'at', token_type: 'Bearer' });
  });

  test('rewrite_invalid_grant: false passes the IdP answer through', async () => {
    const { base } = await start({ shim: { public_client_id: 'x', token_proxy: true, rewrite_invalid_grant: false } },
      () => Response.json({ error: 'invalid_request', error_description: 'refresh token invalid' }, { status: 400 }));
    expect((await (await fetch(base + '/oidc/token', form({ grant_type: 'refresh_token' }))).json()).error).toBe('invalid_request');
  });

  test('an unreachable IdP is a 503, not a hang or a 500', async () => {
    const { base } = await start(shim, () => { throw new Error('ECONNREFUSED'); });
    const res = await fetch(base + '/oidc/token', form({ grant_type: 'refresh_token' }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('temporarily_unavailable');
  });
});

test('asInvalidGrant only rewrites invalid_request for a dead code or refresh token', () => {
  expect(asInvalidGrant('refresh_token', 400, { error: 'invalid_request', error_description: 'Errors.User.RefreshToken.Invalid' })?.error).toBe('invalid_grant');
  expect(asInvalidGrant('authorization_code', 400, { error: 'invalid_request', error_description: 'Errors.AuthRequest.NotFound' })?.error).toBe('invalid_grant');
  expect(asInvalidGrant('refresh_token', 401, { error: 'invalid_request', error_description: 'refresh token' })).toBeNull();
  expect(asInvalidGrant('client_credentials', 400, { error: 'invalid_request', error_description: 'refresh token' })).toBeNull();
  expect(asInvalidGrant(null, 400, { error: 'invalid_request', error_description: 'refresh token' })).toBeNull();
  expect(asInvalidGrant('refresh_token', 400, { error: 'invalid_client' })).toBeNull();
});
