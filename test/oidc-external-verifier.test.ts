/**
 * External OIDC token validation (src/core/oidc/): who the caller is and which client mapping applies.
 *
 * Protects: only a JWT signed by the configured issuer's published asymmetric key, naming that exact issuer and a
 * configured audience, inside its validity window, is accepted; `none`/HS256/forged/expired/foreign-audience tokens
 * and ID tokens are refused; an unknown kid refetches the key set once, rate-limited; groups come from the token
 * (string list, nested path, Zitadel's object-map role claim) or from userinfo (subject-checked, cached); the first
 * mapping in configured order wins and no match is a 403; configuration mistakes refuse to start.
 * Regression it catches: any validation step skipped or loosened (token confusion across apps on one IdP, alg
 * downgrade, key-rotation lockout or a refetch storm). No network: the issuer is a local fake (helpers/oidc-issuer.ts).
 */
import { describe, expect, test } from 'bun:test';
import { InsufficientScopeError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { parseOidcConfig, OidcConfigError, loadOidcConfig } from '../src/core/oidc/config.ts';
import { ExternalOidcVerifier, groupsFromClaims, issuerHash, matchMapping } from '../src/core/oidc/verifier.ts';
import { MIN_REFETCH_MS } from '../src/core/oidc/discovery.ts';
import { FakeIssuer, ISSUER, RESOURCE, claims, ecKey, hs256, rsaKey, sign, unsigned } from './helpers/oidc-issuer.ts';

const resourceUrl = new URL(RESOURCE);
const baseConfig = { issuer: ISSUER, mappings: [{ group: 'brain-admins', client: 'client-admin' }, { group: 'brain-readers', client: 'client-read' }] };
const quiet = () => {};

function setup(over: Record<string, unknown> = {}, issuer = new FakeIssuer()) {
  let clock = Date.now();
  const verifier = new ExternalOidcVerifier(parseOidcConfig({ ...baseConfig, ...over }, resourceUrl), { fetchJson: (u, h) => issuer.fetchJson(u, h), now: () => clock, log: quiet });
  return { verifier, issuer, key: issuer.keys[0], advance: (ms: number) => { clock += ms; } };
}

describe('token validation', () => {
  test('a valid token maps to the first matching client and carries the oidc actor id', async () => {
    const { verifier, key } = setup();
    const id = await verifier.verify(sign(key, claims()));
    expect(id).toMatchObject({ clientId: 'client-read', matchedGroup: 'brain-readers', subject: 'user-alice-example', email: 'alice@example.com',
      actor: `oidc:${issuerHash(ISSUER)}:user-alice-example`, issuer: ISSUER });
    expect(issuerHash(ISSUER)).toMatch(/^[0-9a-f]{8}$/);
  });

  test('claims() routes only JWTs whose iss is the configured issuer', () => {
    const { verifier, key } = setup();
    expect(verifier.claims(sign(key, claims()))).toBe(true);
    expect(verifier.claims(sign(key, claims({ iss: 'https://other.example.com' })))).toBe(false);
    expect(verifier.claims('gbrain_' + 'a'.repeat(64))).toBe(false);
  });

  const refusals: Array<[string, (k: ReturnType<typeof setup>['key']) => string]> = [
    ['bad signature', k => { const t = sign(k, claims()); return t.slice(0, -4) + (t.endsWith('AAAA') ? 'BBBB' : 'AAAA'); }],
    ['payload swapped under a valid signature', k => { const [h, , s] = sign(k, claims()).split('.'); return `${h}.${Buffer.from(JSON.stringify(claims({ groups: ['brain-admins'] }))).toString('base64url')}.${s}`; }],
    ['signed by a key the issuer never published', () => sign(rsaKey('k1'), claims())],
    ['wrong issuer', k => sign(k, claims({ iss: 'https://evil.example.com' }))],
    ['audience of another app (token confusion)', k => sign(k, claims({ aud: ['photos-app-client', ISSUER] }))],
    ['no audience', k => sign(k, claims({ aud: undefined }))],
    ['expired beyond the skew', k => sign(k, claims({ exp: Math.floor(Date.now() / 1000) - 120 }))],
    ['no exp', k => sign(k, claims({ exp: undefined }))],
    ['not yet valid', k => sign(k, claims({ nbf: Math.floor(Date.now() / 1000) + 600 }))],
    ['issued in the future', k => sign(k, claims({ iat: Math.floor(Date.now() / 1000) + 600 }))],
    ['alg none', () => unsigned(claims())],
    ['HS256 keyed with the public modulus', k => hs256(String(k.jwk.n), claims(), k.kid)],
    ['an ID token (Pocket ID type claim)', k => sign(k, claims({ type: 'id-token' }))],
    ['an ID token (nonce)', k => sign(k, claims({ nonce: 'n-1' }))],
    ['missing sub', k => sign(k, claims({ sub: undefined }))],
    ['header alg differs from the key alg', k => sign({ ...k, alg: 'RS512' }, claims())],
  ];
  for (const [name, make] of refusals) {
    test(`refuses: ${name}`, async () => {
      const { verifier, key } = setup();
      await expect(verifier.verify(make(key))).rejects.toBeInstanceOf(InvalidTokenError);
    });
  }

  test('clock skew: a token expired 30 s ago passes with the default 60 s skew, not with 0', async () => {
    const exp = Math.floor(Date.now() / 1000) - 30;
    const lenient = setup();
    expect((await lenient.verifier.verify(sign(lenient.key, claims({ exp })))).clientId).toBe('client-read');
    const strict = setup({ clock_skew_seconds: 0 });
    await expect(strict.verifier.verify(sign(strict.key, claims({ exp })))).rejects.toBeInstanceOf(InvalidTokenError);
  });

  test('the configured audience list replaces the default resource URL', async () => {
    const { verifier, key } = setup({ audiences: ['gbrain-client-id'] });
    expect((await verifier.verify(sign(key, claims({ aud: 'gbrain-client-id' })))).clientId).toBe('client-read');
    await expect(verifier.verify(sign(key, claims({ aud: RESOURCE })))).rejects.toBeInstanceOf(InvalidTokenError);
  });

  test('required_azp: only the named client may present tokens', async () => {
    const { verifier, key } = setup({ required_azp: ['mcp-public-client'] });
    expect((await verifier.verify(sign(key, claims({ azp: 'mcp-public-client' })))).clientId).toBe('client-read');
    await expect(verifier.verify(sign(key, claims({ azp: 'photos-app' })))).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(verifier.verify(sign(key, claims()))).rejects.toBeInstanceOf(InvalidTokenError);
  });

  test('algorithm allow-list narrows the accepted keys', async () => {
    const ec = ecKey('ec1');
    const { verifier } = setup({ algorithms: ['ES256'] }, new FakeIssuer([rsaKey('k1'), ec]));
    expect((await verifier.verify(sign(ec, claims()))).clientId).toBe('client-read');
    const rsaOnly = setup({ algorithms: ['RS256'] }, new FakeIssuer([ec]));
    await expect(rsaOnly.verifier.verify(sign(ec, claims()))).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('key rotation', () => {
  test('an unknown kid refetches the key set once; repeated unknown kids inside the window do not refetch', async () => {
    const issuer = new FakeIssuer([rsaKey('old')]);
    const { verifier, advance } = setup({}, issuer);
    await verifier.verify(sign(issuer.keys[0], claims()));
    expect(issuer.jwksFetches).toBe(1);
    advance(MIN_REFETCH_MS + 1);
    const rotated = rsaKey('new');
    issuer.keys = [issuer.keys[0], rotated];
    expect((await verifier.verify(sign(rotated, claims()))).clientId).toBe('client-read');
    expect(issuer.jwksFetches).toBe(2);
    const forged = rsaKey('forged');
    await expect(verifier.verify(sign(forged, claims()))).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(verifier.verify(sign(forged, claims()))).rejects.toBeInstanceOf(InvalidTokenError);
    expect(issuer.jwksFetches).toBe(2);
  });

  test('an unreachable issuer with no keys yet is a server error, not an accepted token', async () => {
    const issuer = new FakeIssuer();
    const { verifier, key } = setup({}, issuer);
    issuer.fetchJson = async () => { throw new Error('connect ECONNREFUSED'); };
    await expect(verifier.verify(sign(key, claims()))).rejects.toBeInstanceOf(ServerError);
  });

  test('discovery naming another issuer is refused', async () => {
    const issuer = new FakeIssuer();
    issuer.discovery = { ...issuer.discovery, issuer: 'https://evil.example.com' };
    const { verifier, key } = setup({}, issuer);
    await expect(verifier.verify(sign(key, claims()))).rejects.toBeInstanceOf(ServerError);
  });
});

describe('groups and mappings', () => {
  test('no matching group is a 403 (InsufficientScopeError), not a token error', async () => {
    const { verifier, key } = setup();
    await expect(verifier.verify(sign(key, claims({ groups: ['other'] })))).rejects.toBeInstanceOf(InsufficientScopeError);
    await expect(verifier.verify(sign(key, claims({ groups: undefined })))).rejects.toBeInstanceOf(InsufficientScopeError);
  });

  test('first mapping in configured order wins; * matches anyone', async () => {
    const { verifier, key } = setup();
    expect((await verifier.verify(sign(key, claims({ groups: ['brain-readers', 'brain-admins'] })))).clientId).toBe('client-admin');
    expect(matchMapping({ mappings: [{ group: 'brain-readers', client: 'a' }, { group: 'brain-admins', client: 'b' }] }, ['brain-admins', 'brain-readers'])?.client).toBe('a');
    const any = setup({ mappings: [{ group: 'brain-admins', client: 'client-admin' }, { group: '*', client: 'client-guest' }] });
    expect((await any.verifier.verify(sign(any.key, claims({ groups: [] })))).clientId).toBe('client-guest');
  });

  test('Zitadel project role maps (with and without project id) and nested paths', async () => {
    const zitadel = {
      'urn:zitadel:iam:org:project:roles': { 'brain-admins': { '123': 'acme-example.zitadel.cloud' } },
      'urn:zitadel:iam:org:project:987:roles': { 'brain-readers': { '123': 'acme-example.zitadel.cloud' } },
      realm_access: { roles: ['kc-role'] },
      'https://example.com/groups': ['namespaced'],
    };
    expect(groupsFromClaims(zitadel, ['urn:zitadel:iam:org:project:roles']).sort()).toEqual(['brain-admins']);
    expect(groupsFromClaims(zitadel, ['urn:zitadel:iam:org:project:*roles']).sort()).toEqual(['brain-admins', 'brain-readers']);
    expect(groupsFromClaims(zitadel, ['realm_access.roles', 'https://example.com/groups']).sort()).toEqual(['kc-role', 'namespaced']);
    const { verifier, key } = setup({ group_claims: ['urn:zitadel:iam:org:project:*roles'] });
    const { groups: _g, ...rest } = claims();
    expect((await verifier.verify(sign(key, { ...rest, ...zitadel }))).clientId).toBe('client-admin');
  });

  test('groups_from userinfo: groups come from userinfo, cached per token, and a subject mismatch is refused', async () => {
    const issuer = new FakeIssuer();
    issuer.userinfo = { sub: 'user-alice-example', groups: ['brain-admins'], email: 'alice@example.com' };
    const { verifier, key } = setup({ groups_from: 'userinfo' }, issuer);
    const token = sign(key, claims({ groups: undefined, email: undefined }));
    expect(await verifier.verify(token)).toMatchObject({ clientId: 'client-admin', email: 'alice@example.com' });
    await verifier.verify(token);
    expect(issuer.userinfoFetches).toBe(1);
    issuer.userinfo = { sub: 'someone-else', groups: ['brain-admins'] };
    await expect(verifier.verify(sign(key, claims({ groups: undefined, jti: 'other' })))).rejects.toBeInstanceOf(InvalidTokenError);
    issuer.userinfo = () => ({ status: 401, body: { error: 'invalid_token' } });
    await expect(verifier.verify(sign(key, claims({ groups: undefined, jti: 'third' })))).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('configuration', () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ['http issuer', { issuer: 'http://idp.example.com' }],
    ['symmetric algorithm', { algorithms: ['HS256'] }],
    ['alg none', { algorithms: ['none'] }],
    ['no mappings', { mappings: [] }],
    ['mapping without client', { mappings: [{ group: 'x' }] }],
    ['unknown key (typo)', { audience: 'x' }],
    ['clock skew too large', { clock_skew_seconds: 3600 }],
    ['shim without advertise', { advertise: false, shim: { public_client_id: 'x' } }],
    ['groups_from typo', { groups_from: 'id_token' }],
  ];
  for (const [name, over] of bad) {
    test(`refuses: ${name}`, () => {
      expect(() => parseOidcConfig({ ...baseConfig, ...over }, resourceUrl)).toThrow(OidcConfigError);
    });
  }

  test('defaults: audience is the /mcp resource URL, asymmetric algorithms only, advertised, no shim', () => {
    const c = parseOidcConfig(baseConfig, resourceUrl);
    expect(c).toMatchObject({ audiences: [RESOURCE], advertise: true, shim: null, groupsFrom: 'token', groupClaims: ['groups'], clockSkewSeconds: 60 });
    expect(c.algorithms).not.toContain('HS256');
    expect(c.algorithms).not.toContain('none');
  });

  test('unset env is off; inline JSON and invalid JSON', () => {
    expect(loadOidcConfig({}, resourceUrl)).toBeNull();
    expect(loadOidcConfig({ GBRAIN_OIDC_CONFIG: '  ' }, resourceUrl)).toBeNull();
    expect(loadOidcConfig({ GBRAIN_OIDC_CONFIG: JSON.stringify(baseConfig) }, resourceUrl)?.issuer).toBe(ISSUER);
    expect(() => loadOidcConfig({ GBRAIN_OIDC_CONFIG: '{not json' }, resourceUrl)).toThrow(OidcConfigError);
    expect(() => loadOidcConfig({ GBRAIN_OIDC_CONFIG: '/nonexistent/oidc.json' }, resourceUrl, () => { throw new Error('ENOENT'); })).toThrow(OidcConfigError);
    expect(loadOidcConfig({ GBRAIN_OIDC_CONFIG: '/etc/gbrain/oidc.json' }, resourceUrl, () => JSON.stringify(baseConfig))?.issuer).toBe(ISSUER);
  });
});
