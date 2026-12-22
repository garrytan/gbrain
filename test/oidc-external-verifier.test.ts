import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OIDC_ALLOWED_ALGORITHMS, validateOidcConfigObject } from '../src/core/oidc/config.ts';
import { OidcDiscoveryCache } from '../src/core/oidc/discovery.ts';
import {
  OIDC_TOKEN_REJECTED_MESSAGE, OidcAccessDeniedError, OidcConfigError, OidcProviderUnavailableError,
} from '../src/core/oidc/errors.ts';
import { compileJwkSigningKey, parseUnverifiedJwt } from '../src/core/oidc/jwt.ts';
import {
  computeOidcActorTag, computeOidcSubjectKey, ExternalOidcVerifier, extractGroupsFromObject, matchWildcardLinear,
} from '../src/core/oidc/verifier.ts';
import {
  defaults, encode, FakeOidcIssuer, issuer, json, jwt, metadata, nowSec, payload, resource, signingPair, subject,
} from './helpers/oidc-issuer.ts';

const ed = signingPair('EdDSA');
const rsa = signingPair('RS256');
const fake = () => new FakeOidcIssuer('EdDSA', ed);

function setup(overrides = {}, idp = fake()) {
  const config = validateOidcConfigObject({ ...defaults, ...overrides }, { mcpResourceUrl: resource });
  const diagnostics: string[] = [];
  const opts = { config, now: idp.now, fetchHttps: idp.fetchHttps, onDiagnostic: (msg: string) => diagnostics.push(msg) };
  const discovery = new OidcDiscoveryCache(opts);
  const verifier = new ExternalOidcVerifier({ ...opts, discovery });
  return { idp, verifier, discovery, diagnostics };
}

async function invalid(result: Promise<unknown>) {
  await expect(result).rejects.toBeInstanceOf(InvalidTokenError);
  await expect(result).rejects.toThrow(OIDC_TOKEN_REJECTED_MESSAGE);
}

for (const alg of OIDC_ALLOWED_ALGORITHMS) {
  test(`real ${alg} signature, stable pseudonyms, and tamper refusal`, async () => {
    const pair = alg.startsWith('ES') ? signingPair(alg) : alg === 'EdDSA' ? ed : rsa;
    const { idp, verifier } = setup({}, new FakeOidcIssuer(alg, pair));
    const token = idp.token();
    expect(verifier.claims(token)).toBe(true);
    expect(await verifier.verifyIdentity(token)).toEqual({
      issuer, subject, subjectKey: computeOidcSubjectKey(issuer, subject), actorTag: computeOidcActorTag(issuer, subject),
      matchedGroup: 'readers', clientId: 'read-client', issuedAt: payload.iat, expiresAt: payload.exp,
    });
    const [header, , signature] = token.split('.');
    await invalid(verifier.verifyIdentity(`${header}.${encode({ ...payload, sub: 'bob-example' })}.${signature}`));
  });
}

test('subject keys separate issuer and subject and have bounded ASCII forms', () => {
  expect(computeOidcSubjectKey(issuer, subject)).toMatch(/^oidc:[0-9a-f]{32}$/);
  expect(computeOidcActorTag(issuer, subject)).toMatch(/^oidc:[0-9a-f]{8}:[0-9a-f]{12}$/);
  expect(computeOidcSubjectKey('ab', 'c')).not.toBe(computeOidcSubjectKey('a', 'bc'));
});

test('routing requires exact issuer, strict UTF-8 objects and three canonical segments within the cap', () => {
  const { idp, verifier } = setup();
  const [header, body, sig] = idp.token().split('.');
  const badJson = Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]).toString('base64url');
  expect(verifier.claims(idp.token({ iss: issuer.slice(0, -1) }))).toBe(false);
  for (const input of [
    `${header}.${body}.AB`, `${header}.${body}.AA==`, `${header}.${body}.a`, `${header}.${body}.+A`,
    `${header}.${body}.`, `.${body}.${sig}`, `x.${header}.${body}.${sig}`, `${badJson}.${body}.${sig}`,
    `${header}.${badJson}.${sig}`, `${encode([])}.${body}.${sig}`, `${header}.${encode(null)}.${sig}`,
    `${header}.${body}.${'A'.repeat(16384)}`,
  ]) {
    expect(parseUnverifiedJwt(input)).toBeNull();
    expect(verifier.claims(input)).toBe(false);
  }
  expect(idp.urls).toEqual([]);
});

test('unsupported algorithms, key hints, extensions and ambiguous header fields never trigger discovery', async () => {
  const { idp, verifier } = setup();
  for (const header of [
    ...['none', 'HS256', 'constructor', 'toString', undefined, null].map(alg => ({ alg })),
    ...['crit', 'enc', 'zip', 'cty', 'jwk', 'jku', 'x5u'].map(name => ({ [name]: null })),
    { b64: false }, { kid: '' }, { kid: 1 }, { kid: 'x'.repeat(257) }, { typ: 'ID' }, { typ: 42 },
  ]) await invalid(verifier.verifyIdentity(idp.token({}, header)));
  const input = `${encode({ alg: 'HS256', kid: 'first' })}.${encode(payload)}`;
  const mac = createHmac('sha256', rsa.publicKey.export({ type: 'spki', format: 'pem' })).update(input).digest('base64url');
  await invalid(verifier.verifyIdentity(`${input}.${mac}`));
  expect(idp.urls).toEqual([]);
});

test('configured algorithms and RFC 9068 types are exact, typ is case-insensitive', async () => {
  const { idp, verifier } = setup({ require_at_jwt: true, algorithms: ['EdDSA'] });
  for (const typ of ['JWT', 'application/jwt', undefined]) await invalid(verifier.verifyIdentity(idp.token({}, { typ })));
  await invalid(verifier.verifyIdentity(jwt(rsa.privateKey, 'RS256', {}, { typ: 'at+jwt' })));
  for (const typ of ['AT+JWT', 'application/at+jwt']) {
    expect((await verifier.verifyIdentity(idp.token({}, { typ, b64: true }))).clientId).toBe('read-client');
  }
});

test('skip private, encryption-only, malformed and unsupported JWKs without blocking valid keys', async () => {
  const { idp, verifier, discovery } = setup();
  const weak = signingPair('RS256', 1024);
  const bad = [
    null, [], {}, weak.publicKey.export({ format: 'jwk' }),
    ...['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].map(field => ({ ...idp.jwk, [field]: null })),
    ...['Ed448', 'X25519', 'X448'].map(crv => ({ ...idp.jwk, crv })),
    ...['verify', [], ['sign'], ['verify', 'sign'], ['verify', 'decrypt']].map(key_ops => ({ ...idp.jwk, key_ops })),
    { ...idp.jwk, use: 'enc' }, { ...idp.jwk, alg: 1 }, { ...idp.jwk, kid: '' }, { ...idp.jwk, kid: 'x'.repeat(257) },
  ];
  for (const entry of bad) expect(compileJwkSigningKey(entry)).toBeNull();
  idp.keys = [...bad, { ...idp.jwk, key_ops: ['verify'] }];
  expect(await discovery.getSigningKeys()).toHaveLength(1);
  expect((await verifier.verifyIdentity(idp.token())).subject).toBe(subject);
});

test('exact key algorithm, key type, curve and encoded signature lengths are mandatory', async () => {
  const { idp, verifier } = setup({}, new FakeOidcIssuer('ES384'));
  idp.keys = [{ ...idp.jwk, alg: undefined }];
  for (const alg of ['RS256', 'ES256'] as const) await invalid(verifier.verifyIdentity(jwt(idp.pair.privateKey, alg)));
  const [h, p, s] = idp.token().split('.');
  const bytes = Buffer.from(s, 'base64url');
  for (const sig of [bytes.subarray(1), Buffer.concat([bytes, Buffer.alloc(1)])]) {
    await invalid(verifier.verifyIdentity(`${h}.${p}.${sig.toString('base64url')}`));
  }
  const other = setup({}, new FakeOidcIssuer('RS256', rsa));
  other.idp.keys = [{ ...other.idp.jwk, alg: 'RS384' }];
  await invalid(other.verifier.verifyIdentity(other.idp.token()));
});

test('missing kid selects at most eight compatible signing keys', async () => {
  const { idp, verifier } = setup();
  const wrong = signingPair('EdDSA').publicKey.export({ format: 'jwk' });
  idp.keys = [...Array(8).fill(wrong), idp.jwk];
  await invalid(verifier.verifyIdentity(idp.token({}, { kid: undefined })));
  expect((await verifier.verifyIdentity(idp.token())).subject).toBe(subject);
});

test('all invalid claims are screened before fetching any key', async () => {
  const { idp, verifier } = setup();
  for (const claims of [
    { iss: issuer.slice(0, -1) }, { sub: 'a b' }, { sub: 'ø' }, { sub: 'x'.repeat(256) }, { sub: '' }, { sub: undefined },
    { aud: 'other' }, { aud: [] }, { aud: [resource.href, 42] }, { aud: [resource.href, ''] },
    { iat: nowSec + 61 }, { iat: nowSec + 1, exp: nowSec }, { iat: undefined }, { exp: undefined },
    { exp: nowSec - 60, iat: nowSec - 120 }, { nbf: nowSec + 61 },
    ...['exp', 'iat', 'nbf'].flatMap(key => [0, -1, '1800000000', null, 10_000_000_000].map(value => ({ [key]: value }))),
    ...['nonce', 'at_hash', 'c_hash', 's_hash', 'events'].map(key => ({ [key]: null })),
    ...['typ', 'type', 'token_type'].flatMap(key => ['ID', 'id-token', 'ID_TOKEN', 'idtoken', 'Refresh', 'offline', 'logout', 'secevent'].map(value => ({ [key]: value }))),
  ]) await invalid(verifier.verifyIdentity(idp.token(claims, { kid: 'next' })));
  expect(idp.urls).toEqual([]);
});

test('exact skew boundary, multiple audiences, azp/client_id, strict typed claims and scopes', async () => {
  const { idp, verifier } = setup({
    required_azp: ['app'], required_claims: { typ: 'Bearer', active: true, version: 2 }, required_scopes: ['read', 'list'],
  });
  const base = { aud: ['other', resource.href], azp: 'app', typ: 'Bearer', active: true, version: 2, scope: 'read list' };
  for (const changes of [
    { client_id: 'another' }, { azp: undefined }, { azp: 'other' }, { active: 'true' }, { version: '2' }, { typ: undefined },
    { scope: 'read' }, { scope: 'read\tlist' }, { scope: undefined, scp: ['read', 'list', 1] },
  ]) await invalid(verifier.verifyIdentity(idp.token({ ...base, ...changes })));
  expect(idp.urls).toEqual([]);
  for (const changes of [
    { exp: nowSec - 59, iat: nowSec - 70 }, { iat: nowSec + 60, nbf: nowSec + 60 },
    { azp: undefined, client_id: 'app', scope: undefined, scp: ['list', 'read'] },
  ]) expect((await verifier.verifyIdentity(idp.token({ ...base, ...changes }))).subject).toBe(subject);
});

test('wildcard claim matching treats punctuation literally and role maps use own entries only', async () => {
  expect(matchWildcardLinear('a.*:roles:*', 'a.example:roles:')).toBe(true);
  expect(matchWildcardLinear('a.*:roles:*', 'abexample:roles:x')).toBe(false);
  expect(matchWildcardLinear('*abc*ab', 'abaabcabcab')).toBe(true);
  expect(extractGroupsFromObject({ a: 'one', b: ['one', 'two'], c: { three: {} } }, ['*'])).toEqual(['one', 'two', 'three']);
  expect(extractGroupsFromObject(Object.create({ groups: ['inherited'] }), ['groups'])).toEqual([]);
  const { idp, verifier } = setup({
    group_claims: ['urn:project:*:roles'],
    mappings: [{ group: 'writers', client: 'write-client' }, ...defaults.mappings, { group: '*', client: 'guest' }],
  });
  const identity = await verifier.verifyIdentity(idp.token({ 'urn:project:1:roles': { readers: {}, writers: {} } }));
  expect(identity.clientId).toBe('write-client');
  expect((await verifier.verifyIdentity(idp.token())).matchedGroup).toBe('*');
});

test('too many unique groups and mixed arrays reject, no mapping is a separate pseudonymous denial', async () => {
  const { idp, verifier } = setup();
  const groups = ['readers', ...Array.from({ length: 256 }, (_, i) => `g-${i}`)];
  await invalid(verifier.verifyIdentity(idp.token({ groups })));
  await invalid(verifier.verifyIdentity(idp.token({ groups: ['readers', 1] })));
  expect((await verifier.verifyIdentity(idp.token({ groups: Array(300).fill('readers') }))).matchedGroup).toBe('readers');
  const denied = verifier.verifyIdentity(idp.token({ groups: ['missing'] }));
  await expect(denied).rejects.toBeInstanceOf(OidcAccessDeniedError);
  await expect(denied).rejects.toMatchObject({ issuer, subjectKey: computeOidcSubjectKey(issuer, subject), groupCount: 1 });
});

test('discovery fallback is path-inserted and only follows 404, 405, 501', async () => {
  for (const status of [404, 405, 501]) {
    const { idp, discovery } = setup();
    idp.discovery = () => idp.urls.length === 1 ? json({}, status) : json(metadata, 200, 'Application/JSON; charset=UTF-8');
    await discovery.warmStartup();
    expect(idp.urls).toEqual([`${issuer}.well-known/openid-configuration`, 'https://id.acme-example.test/.well-known/oauth-authorization-server/tenant', metadata.jwks_uri]);
  }
  for (const response of [
    json(metadata, 302), json(metadata, 401), json(metadata, 503), json({ ...metadata, issuer: issuer.slice(0, -1) }),
    json(metadata, 200, 'application/json, application/json'), json(metadata, 200, 'text/plain'),
    { ...json(metadata), body: Buffer.from([255]) }, json([]), json({ issuer }),
  ]) {
    const { idp, discovery } = setup();
    idp.discovery = () => response;
    await expect(discovery.warmStartup()).rejects.toBeInstanceOf(response.statusCode === 503 ? OidcProviderUnavailableError : OidcConfigError);
    expect(idp.urls).toHaveLength(1);
  }
});

test('endpoint origins are pinned for UserInfo and for private-CIDR JWKS', async () => {
  const origin = 'https://other.acme-example.test';
  const privateOpts = { allowed_private_cidrs: ['10.0.0.0/8'] };
  for (const overrides of [
    { userinfo_endpoint: `${origin}/info` }, { userinfo_endpoint: undefined }, { jwks_uri: `${origin}/keys` },
    { jwks_uri: 'http://id.acme-example.test/keys' }, { jwks_uri: `${issuer}keys#` }, { jwks_uri: 'https://u@host.test' },
  ]) {
    const { idp, discovery } = setup({ ...privateOpts, groups_from: 'userinfo' });
    idp.discovery = () => json({ ...metadata, ...overrides });
    await expect(discovery.warmStartup()).rejects.toBeInstanceOf(OidcConfigError);
  }
  const { idp, discovery } = setup({ ...privateOpts, allowed_endpoint_origins: [origin] });
  idp.discovery = () => json({ ...metadata, jwks_uri: `${origin}/keys`, userinfo_endpoint: `${origin}/info` });
  expect((await discovery.warmStartup()).jwksUri).toBe(`${origin}/keys`);
});

test('discovery coalesces concurrent loads; JWKS scan and compiled key counts are bounded', async () => {
  const { idp, discovery } = setup();
  idp.keys = Array(65).fill(idp.jwk);
  await Promise.all(Array.from({ length: 20 }, () => discovery.warmStartup()));
  expect(idp.urls).toHaveLength(2);
  expect(await discovery.getSigningKeys()).toHaveLength(64);
  idp.time += 600_000;
  idp.keys = [...Array(256).fill(null), idp.jwk];
  await expect(discovery.getSigningKeys()).rejects.toBeInstanceOf(OidcConfigError);
});

test('unknown key rotation waits 30s, screens claims first, and coalesces forced refresh', async () => {
  const { idp, verifier, discovery } = setup();
  await discovery.warmStartup();
  idp.keys = [{ ...idp.jwk, kid: 'next' }];
  const next = idp.token({}, { kid: 'next' });
  idp.time += 29_999;
  await invalid(verifier.verifyIdentity(next));
  idp.time++;
  await invalid(verifier.verifyIdentity(idp.token({ aud: 'other' }, { kid: 'next' })));
  expect(idp.requests(metadata.jwks_uri)).toBe(1);
  await Promise.all(Array.from({ length: 10 }, () => verifier.verifyIdentity(next)));
  await invalid(verifier.verifyIdentity(idp.token()));
  expect(idp.requests(metadata.jwks_uri)).toBe(2);
});

test('transient failure backoff is 2, 4, 8 then 30 seconds; successful loads reset it', async () => {
  const { idp, discovery } = setup();
  idp.discovery = () => json({}, 503);
  let count = 0;
  for (const delay of [2000, 4000, 8000, 30000, 30000]) {
    await expect(discovery.warmStartup()).rejects.toBeInstanceOf(OidcProviderUnavailableError);
    idp.time += delay - 1;
    await expect(discovery.warmStartup()).rejects.toBeInstanceOf(OidcProviderUnavailableError);
    expect(idp.urls).toHaveLength(++count);
    idp.time++;
  }
  idp.discovery = () => json(metadata);
  await discovery.warmStartup();
  expect(idp.urls).toHaveLength(count + 2);
});

test('stale keys survive only transient errors for one hour from original success', async () => {
  for (const code of ['request_timeout', 'socket_error', 'connect_failed', 'dns_lookup_failed', '503']) {
    const { idp, discovery } = setup();
    const keys = await discovery.getSigningKeys();
    idp.jwks = () => {
      if (code === '503') return json({}, 503);
      throw Object.assign(new Error(), { code });
    };
    idp.time += 600_000;
    expect(await discovery.getSigningKeys()).toBe(keys);
    idp.time += 3_000_000;
    expect(await discovery.getSigningKeys()).toBe(keys);
    idp.time++;
    await expect(discovery.getSigningKeys()).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  }
});

test('fatal transport, revoked keys, or invalid metadata never serve stale snapshots even during backoff', async () => {
  for (const code of ['ssrf_blocked:private', 'tls_unauthorized', 'pinned_ip_mismatch', 'redirect_forbidden', 'disallowed_host',
    'insecure_scheme_rejected', 'invalid_url', 'ambiguous_numeric_host', 'credentials_or_empty_authority',
    'response_too_large', 'response_headers_too_large', 'empty', 'missing', 'issuer']) {
    const { idp, discovery } = setup();
    await discovery.warmStartup();
    idp.time += code === 'issuer' ? 3_600_000 : 600_000;
    idp.discovery = () => json({ ...metadata, issuer: 'other' });
    idp.jwks = () => {
      if (code === 'empty') return json({ keys: [] });
      if (code === 'missing') return json({});
      throw Object.assign(new Error(), { code });
    };
    await expect(discovery.getSigningKeys()).rejects.toBeInstanceOf(OidcConfigError);
    await expect(discovery.getSigningKeys()).rejects.toBeInstanceOf(OidcConfigError);
  }
});

test('changed JWKS URI invalidates even fresh keys before the replacement is available', async () => {
  const { idp, discovery } = setup();
  await discovery.warmStartup();
  idp.discovery = () => json({ ...metadata, jwks_uri: `${issuer}next` });
  await discovery.getMetadata({ force: true });
  idp.jwks = () => json({}, 503);
  await expect(discovery.getSigningKeys()).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  expect(idp.urls.at(-1)).toBe(`${issuer}next`);
});

test('a late response from the previous URI cannot restore retired signing keys', async () => {
  const idp = fake();
  const config = validateOidcConfigObject(defaults, { mcpResourceUrl: resource });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const discovery = new OidcDiscoveryCache({
    config, now: idp.now, fetchHttps: async opts => {
      if (opts.url === metadata.jwks_uri) {
        started.resolve();
        await release.promise;
        return json({ keys: [idp.jwk] });
      }
      return idp.fetchHttps(opts);
    },
  });
  const retired = discovery.getSigningKeys();
  await started.promise;
  idp.discovery = () => json({ ...metadata, jwks_uri: `${issuer}next` });
  await discovery.getMetadata({ force: true });
  release.resolve();
  await expect(retired).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  idp.keys = [{ ...idp.jwk, kid: 'next' }];
  expect((await discovery.getSigningKeys()).map(key => key.kid)).toEqual(['next']);
});

test('raw endpoint authority is preserved for transport policy checks', async () => {
  const { idp, discovery } = setup();
  const jwks_uri = 'https://192.0.2.001/keys';
  idp.discovery = () => json({ ...metadata, jwks_uri });
  await discovery.warmStartup();
  expect(idp.urls.at(-1)).toBe(jwks_uri);
});

const userinfo = { groups_from: 'userinfo' };
test('UserInfo coalesces requests, forwards only bearer and Accept, expires at token exp without skew', async () => {
  const { idp, verifier } = setup(userinfo);
  const token = idp.token({ exp: nowSec + 1, groups: [] });
  idp.info = opts => {
    expect(opts.headers).toEqual({ Authorization: `Bearer ${token}`, Accept: 'application/json' });
    return json({ sub: subject, groups: 'readers' });
  };
  await Promise.all(Array.from({ length: 12 }, () => verifier.verifyIdentity(token)));
  await verifier.verifyIdentity(token);
  expect(idp.requests(metadata.userinfo_endpoint)).toBe(1);
  idp.time += 1000;
  await verifier.verifyIdentity(token);
  expect(idp.requests(metadata.userinfo_endpoint)).toBe(2);
});

test('UserInfo cache off, subject binding, invalid bearer vs unavailable provider, signed response diagnostic', async () => {
  const { idp, verifier, diagnostics } = setup({ ...userinfo, userinfo_cache_seconds: 0 });
  const token = idp.token();
  await verifier.verifyIdentity(token);
  await verifier.verifyIdentity(token);
  expect(idp.requests(metadata.userinfo_endpoint)).toBe(2);
  for (const response of [json({ sub: 'bob-example', groups: ['readers'] }), json({}, 401), json({}, 403)]) {
    idp.info = () => response;
    await invalid(verifier.verifyIdentity(token));
  }
  for (const response of [json({}, 503), json({}, 302), json({}, 200, 'application/jwt'), { ...json({}), body: Buffer.from([255]) }]) {
    idp.info = () => response;
    await expect(verifier.verifyIdentity(token)).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  }
  idp.info = () => { throw new Error('transport'); };
  await expect(verifier.verifyIdentity(token)).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  expect(diagnostics.join(' ')).toContain('application/jwt');
});

test('UserInfo LRU touches on hit and evicts oldest at 1000 entries', async () => {
  const { idp, verifier } = setup(userinfo);
  const tokens = Array.from({ length: 1001 }, (_, jti) => idp.token({ jti }));
  for (const token of tokens.slice(0, 1000)) await verifier.verifyIdentity(token);
  for (const index of [0, 1000, 0, 1]) await verifier.verifyIdentity(tokens[index]);
  expect(idp.requests(metadata.userinfo_endpoint)).toBe(1002);
});

test('UserInfo caps concurrent distinct hashes at 64 while still joining existing requests', async () => {
  const { idp, verifier } = setup(userinfo);
  const gate = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  idp.info = async () => {
    if (idp.requests(metadata.userinfo_endpoint) === 64) full.resolve();
    await gate.promise;
    return json({ sub: subject, groups: ['readers'] });
  };
  const pending = Array.from({ length: 64 }, (_, jti) => verifier.verifyIdentity(idp.token({ jti })));
  await full.promise;
  pending.push(verifier.verifyIdentity(idp.token({ jti: 0 })));
  await expect(verifier.verifyIdentity(idp.token({ jti: 64 }))).rejects.toBeInstanceOf(OidcProviderUnavailableError);
  gate.resolve();
  await Promise.all(pending);
  expect(idp.requests(metadata.userinfo_endpoint)).toBe(64);
});

test('JWKS accepts RFC 7517 application/jwk-set+json and advertises it in Accept', async () => {
  const { idp, discovery } = setup();
  let jwksAccept = '';
  const baseFetch = idp.fetchHttps;
  const wrapped = new OidcDiscoveryCache({
    config: validateOidcConfigObject(defaults, { mcpResourceUrl: resource }),
    now: idp.now,
    fetchHttps: async opts => {
      if (opts.url === metadata.jwks_uri) {
        jwksAccept = opts.headers?.Accept ?? '';
        return json({ keys: idp.keys }, 200, 'application/jwk-set+json; charset=utf-8');
      }
      return baseFetch(opts);
    },
  });
  expect(await wrapped.getSigningKeys()).toHaveLength(1);
  expect(jwksAccept).toBe('application/jwk-set+json, application/json');
  expect(discovery).toBeDefined();
});

test('cross-origin userinfo_endpoint is ignored in default groups_from=token mode and still pinned for groups_from=userinfo', async () => {
  const { idp, discovery } = setup();
  idp.discovery = () => json({ ...metadata, userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo' });
  const meta = await discovery.warmStartup();
  expect(meta.userinfoEndpoint).toBeNull();

  const { idp: idp2, discovery: discovery2 } = setup({ groups_from: 'userinfo' });
  idp2.discovery = () => json({ ...metadata, userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo' });
  await expect(discovery2.warmStartup()).rejects.toBeInstanceOf(OidcConfigError);
});

test('forced unknown-kid refetch hitting 429, truncated_response, or WAF 403 never wipes cached signing keys', async () => {
  const { idp, verifier } = setup();
  const validToken = idp.token();
  await verifier.verifyIdentity(validToken);

  // HTTP 429 during forced unknown-kid refetch -> treated as transient, valid token keeps verifying
  idp.time += 31_000;
  idp.jwks = () => json({}, 429);
  await invalid(verifier.verifyIdentity(idp.token({}, { kid: 'unknown-1' })));
  expect((await verifier.verifyIdentity(validToken)).subject).toBe(subject);

  // Concurrent ordinary read during a delayed failing forced unknown-kid refetch (WAF 403) serves fresh snapshot without failing
  idp.time += 31_000;
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  idp.jwks = async () => {
    started.resolve();
    await gate.promise;
    return json({}, 403);
  };
  const forcedPromise = verifier.verifyIdentity(idp.token({}, { kid: 'unknown-2' }));
  await started.promise;
  expect((await verifier.verifyIdentity(validToken)).subject).toBe(subject);
  gate.resolve();
  await expect(forcedPromise).rejects.toBeInstanceOf(OidcConfigError);
  expect((await verifier.verifyIdentity(validToken)).subject).toBe(subject);

  // truncated_response on normal TTL refresh -> transient OidcProviderUnavailableError, serves stale keys
  idp.time += 600_000;
  idp.jwks = () => {
    throw Object.assign(new Error('truncated'), { code: 'truncated_response' });
  };
  expect((await verifier.verifyIdentity(validToken)).subject).toBe(subject);
});
