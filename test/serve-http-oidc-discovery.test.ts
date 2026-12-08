/**
 * External OIDC discovery (mountExternalOidc in src/commands/serve-http-oidc.ts).
 *
 * Protects: with OIDC advertised, protected-resource metadata names the external issuer itself first (never a
 * gbrain-hosted alias, which would fail the MCP client's RFC 9207 `iss` check) and keeps gbrain's own issuer; with
 * OIDC off or not advertised the SDK document is unchanged and no /oidc route exists. No network: the IdP is a fake.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { parseOidcConfig } from '../src/core/oidc/config.ts';
import { ExternalOidcVerifier } from '../src/core/oidc/verifier.ts';
import { mountExternalOidc, type ExternalOidc } from '../src/commands/serve-http-oidc.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { FakeIssuer, ISSUER, RESOURCE } from './helpers/oidc-issuer.ts';

const PRM_PATH = '/.well-known/oauth-protected-resource/mcp';
const SDK_DOC = { resource: RESOURCE, authorization_servers: ['https://brain.example.com/'], scopes_supported: ['read', 'write'] };
let server: Server | null = null;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>(r => server ? server.close(() => r()) : r());
  server = null;
});

async function start(configOver: Record<string, unknown> | null) {
  const issuer = new FakeIssuer();
  let externalOidc: ExternalOidc | null = null;
  if (configOver) {
    const config = parseOidcConfig({ issuer: ISSUER, mappings: [{ group: 'g', client: 'c' }], ...configOver }, new URL(RESOURCE));
    externalOidc = { config, verifier: new ExternalOidcVerifier(config, { fetchJson: (u, h) => issuer.fetchJson(u, h), log: () => {} }) };
  }
  const app = express();
  mountExternalOidc(app, { externalOidc, resourceMetadataUrl: `https://brain.example.com${PRM_PATH}` } as unknown as ServeHttpContext);
  // Stand-in for the MCP SDK's protected-resource metadata handler.
  app.get(PRM_PATH, (_req, res) => { res.json(SDK_DOC); });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server!.once('listening', () => r()));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

describe('protected-resource metadata', () => {
  test('off: the SDK document is unchanged and no /oidc route exists', async () => {
    const base = await start(null);
    expect(await (await fetch(base + PRM_PATH)).json()).toEqual(SDK_DOC);
    expect((await fetch(base + '/.well-known/oauth-authorization-server/oidc')).status).toBe(404);
  });

  test('advertise: false changes nothing', async () => {
    const base = await start({ advertise: false });
    expect(await (await fetch(base + PRM_PATH)).json()).toEqual(SDK_DOC);
  });

  test('advertised: the issuer itself comes first, gbrain stays listed, OIDC scopes are advertised, nothing under /oidc', async () => {
    const base = await start({});
    const doc = await (await fetch(base + PRM_PATH)).json();
    expect(doc.authorization_servers).toEqual([ISSUER, 'https://brain.example.com/']);
    expect(doc.scopes_supported).toEqual(['openid', 'profile', 'email', 'groups', 'offline_access']);
    for (const path of ['/oidc/register', '/oidc/token']) expect((await fetch(base + path, { method: 'POST' })).status).toBe(404);
    expect((await fetch(base + '/.well-known/oauth-authorization-server/oidc')).status).toBe(404);
  });

  test('configured scopes replace the defaults', async () => {
    const base = await start({ scopes: ['openid', 'offline_access', 'urn:zitadel:iam:org:projects:roles'] });
    expect((await (await fetch(base + PRM_PATH)).json()).scopes_supported).toEqual(['openid', 'offline_access', 'urn:zitadel:iam:org:projects:roles']);
  });
});
