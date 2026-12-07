/**
 * External OIDC → existing OAuth client grant (GBrainOAuthProvider.verifyMappedClient, serve-http-oidc.ts).
 *
 * Protects: a verified IdP identity gets exactly the mapped client's live grant (scopes, sources, fence, surface,
 * takes holders), the same projection as that client's own token, plus the identity as metadata; never the attest
 * right; a deleted mapped client refuses; the client's token TTL caps the IdP token's lifetime; tokens that are not
 * from the configured issuer still go to gbrain's own verifier unchanged; startup refuses a mapping to a client that
 * does not exist.
 * Regression it catches: a second authorization path drifting from the client grant model, or OIDC routing
 * swallowing gbrain's own tokens.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { readClientGrant, rescopeClientGrant } from '../src/core/grants/service.ts';
import { OidcConfigError } from '../src/core/oidc/config.ts';
import { createExternalOidc, withExternalOidc } from '../src/commands/serve-http-oidc.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { FakeIssuer, ISSUER, RESOURCE, claims, sign } from './helpers/oidc-issuer.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources(id,name) VALUES('team','team') ON CONFLICT DO NOTHING");
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

const sql = () => sqlQueryForEngine(engine);
const provider = () => new GBrainOAuthProvider({ sql: sql(), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))), tokenTtl: 3600 });
const quiet = () => {};

async function client(scopes: string, sourceId = 'team', federated = ['team', 'default']) {
  const p = provider();
  const { clientId, clientSecret } = await p.registerClientManual(`oidc-map-${randomUUID().slice(0, 8)}`, ['client_credentials'], scopes, [], sourceId, federated);
  const own = (await p.exchangeClientCredentials(clientId, clientSecret!)).access_token;
  return { clientId, own };
}

async function oidcFor(mappings: Array<{ group: string; client: string }>, issuer = new FakeIssuer()) {
  const oidc = await createExternalOidc(sql(), new URL(RESOURCE), { GBRAIN_OIDC_CONFIG: JSON.stringify({ issuer: ISSUER, mappings }) },
    { fetchJson: (u, h) => issuer.fetchJson(u, h), log: quiet });
  return { oidc: oidc!, issuer };
}

const GRANT_FIELDS = ['clientId', 'clientName', 'principal', 'scopes', 'sourceId', 'allowedSources', 'boundSlugPrefixes', 'takesHoldersAllowList',
  'allowedOperations', 'grantRevision', 'surface', 'member', 'minTrust'] as const;
const pick = (a: AuthInfo) => Object.fromEntries(GRANT_FIELDS.map(f => [f, (a as unknown as Record<string, unknown>)[f]]));

describe('verifyMappedClient', () => {
  test('applies the mapped client grant exactly as its own token does, plus the identity, without the attest right', async () => {
    const c = await client('read write');
    const p = provider();
    const { oidc, issuer } = await oidcFor([{ group: 'brain-readers', client: c.clientId }]);
    const base = { verifyAccessToken: (t: string) => p.verifyAccessToken(t) };
    const verifier = withExternalOidc(base, oidc, p);
    const viaOidc = await verifier.verifyAccessToken(sign(issuer.keys[0], claims())) as unknown as AuthInfo;
    const viaOwn = await p.verifyAccessToken(c.own) as unknown as AuthInfo;
    expect(pick(viaOidc)).toEqual(pick(viaOwn));
    expect(viaOidc).toMatchObject({ principal: { kind: 'oauth_client', id: c.clientId }, scopes: ['read', 'write'], sourceId: 'team', attest: null });
    expect(viaOidc.externalIdentity).toMatchObject({ issuer: ISSUER, subject: 'user-alice-example', matchedGroup: 'brain-readers', email: 'alice@example.com' });
    expect(viaOidc.externalIdentity?.actor).toMatch(/^oidc:[0-9a-f]{8}:user-alice-example$/);
    // gbrain's own token still verifies through the wrapped verifier, untouched by OIDC.
    expect(pick(await verifier.verifyAccessToken(c.own) as unknown as AuthInfo)).toEqual(pick(viaOwn));
  });

  test('a rescope of the mapped client takes effect on the next request (live grant, no copy)', async () => {
    const c = await client('read write');
    const p = provider();
    const { oidc, issuer } = await oidcFor([{ group: 'brain-readers', client: c.clientId }]);
    const verifier = withExternalOidc({ verifyAccessToken: t => p.verifyAccessToken(t) }, oidc, p);
    const token = sign(issuer.keys[0], claims());
    await rescopeClientGrant(engine, c.clientId, { scopes: ['read'] }, { actor: 'test', expectedRevision: (await readClientGrant(engine, c.clientId)).revision });
    expect(((await verifier.verifyAccessToken(token)) as unknown as AuthInfo).scopes).toEqual(['read']);
  });

  test('a deleted mapped client refuses', async () => {
    const c = await client('read');
    const p = provider();
    const { oidc, issuer } = await oidcFor([{ group: 'brain-readers', client: c.clientId }]);
    await p.revokeClient(c.clientId);
    const verifier = withExternalOidc({ verifyAccessToken: t => p.verifyAccessToken(t) }, oidc, p);
    await expect(verifier.verifyAccessToken(sign(issuer.keys[0], claims()))).rejects.toBeInstanceOf(InvalidTokenError);
  });

  test("the client's token TTL caps an IdP token's lifetime from iat", async () => {
    const c = await client('read');
    await rescopeClientGrant(engine, c.clientId, { tokenTtlSeconds: 120 }, { actor: 'test', expectedRevision: (await readClientGrant(engine, c.clientId)).revision });
    const p = provider();
    const { oidc, issuer } = await oidcFor([{ group: 'brain-readers', client: c.clientId }]);
    const verifier = withExternalOidc({ verifyAccessToken: t => p.verifyAccessToken(t) }, oidc, p);
    const now = Math.floor(Date.now() / 1000);
    const fresh = await verifier.verifyAccessToken(sign(issuer.keys[0], claims({ iat: now - 10, exp: now + 3000 })));
    expect(fresh.expiresAt).toBe(now - 10 + 120);
    await expect(verifier.verifyAccessToken(sign(issuer.keys[0], claims({ iat: now - 600, exp: now + 3000 })))).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('bearer middleware outcomes', () => {
  test('valid mapped identity 200, unmapped identity 403, forged token 401 with the resource metadata challenge', async () => {
    const c = await client('read');
    const p = provider();
    const { oidc, issuer } = await oidcFor([{ group: 'brain-readers', client: c.clientId }]);
    const app = express();
    app.post('/mcp', requireBearerAuth({ verifier: withExternalOidc({ verifyAccessToken: t => p.verifyAccessToken(t) }, oidc, p), resourceMetadataUrl: 'https://brain.example.com/.well-known/oauth-protected-resource/mcp' }),
      (req, res) => { res.json({ client: ((req as unknown as { auth: AuthInfo }).auth).clientId }); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => server.once('listening', () => r()));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
      const call = (token: string) => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const ok = await call(sign(issuer.keys[0], claims()));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ client: c.clientId });
      expect((await call(sign(issuer.keys[0], claims({ groups: ['strangers'] })))).status).toBe(403);
      const forged = await call(sign(issuer.keys[0], claims({ aud: 'photos-app' })));
      expect(forged.status).toBe(401);
      expect(forged.headers.get('www-authenticate')).toContain('resource_metadata=');
      expect((await call(c.own)).status).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});

describe('createExternalOidc', () => {
  test('unset configuration is off: the verifier is returned unwrapped', async () => {
    expect(await createExternalOidc(sql(), new URL(RESOURCE), {})).toBeNull();
    const base = { verifyAccessToken: async () => { throw new Error('base'); } };
    expect(withExternalOidc(base, null, provider())).toBe(base);
  });

  test('a mapping to a missing client refuses to start', async () => {
    await expect(oidcFor([{ group: 'g', client: 'no-such-client' }])).rejects.toBeInstanceOf(OidcConfigError);
  });

  test('discovery naming another issuer refuses to start; an unreachable issuer only warns', async () => {
    const c = await client('read');
    const wrong = new FakeIssuer();
    wrong.discovery = { ...wrong.discovery, issuer: 'https://evil.example.com' };
    await expect(oidcFor([{ group: 'g', client: c.clientId }], wrong)).rejects.toBeInstanceOf(OidcConfigError);
    const down = new FakeIssuer();
    down.fetchJson = async () => { throw new Error('ECONNREFUSED'); };
    expect(await oidcFor([{ group: 'g', client: c.clientId }], down)).toBeTruthy();
  });
});
