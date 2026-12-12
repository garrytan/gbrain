import { expect, test } from 'bun:test';
import {
  normalizeOidcRawConfig, OIDC_ALLOWED_ALGORITHMS, OIDC_DEFAULT_SCOPES, OIDC_MAX_CONFIG_BYTES,
  parseOidcConfigJson, validateOidcConfigObject,
} from '../src/core/oidc/config.ts';
import { OidcConfigError } from '../src/core/oidc/errors.ts';
import { defaults, issuer, resource } from './helpers/oidc-issuer.ts';

const options = { mcpResourceUrl: resource };
const config = (overrides = {}) => validateOidcConfigObject({ ...defaults, ...overrides }, options);
const alternate = { audiences: [resource.href, 'acme-example'] };

test('unset is inert; JSON size limit counts bytes, including whitespace', () => {
  expect(normalizeOidcRawConfig(undefined)).toBeNull();
  expect(normalizeOidcRawConfig(' \t\n')).toBeNull();
  expect(normalizeOidcRawConfig(' /config.json ')).toBe('/config.json');
  const text = JSON.stringify(defaults).padEnd(OIDC_MAX_CONFIG_BYTES, ' ');
  expect(parseOidcConfigJson(text, options).issuer).toBe(issuer);
  for (const raw of [text + ' ', '{', '[]', 'null', JSON.stringify({ ...defaults, required_claims: { value: 'ø'.repeat(32768) } })]) {
    expect(() => parseOidcConfigJson(raw, options)).toThrow(OidcConfigError);
  }
});

test('exact issuer, normalized discovery path and secure defaults', () => {
  expect(config()).toEqual({
    ...defaults, issuerOrigin: new URL(issuer).origin, issuerPath: '/tenant', discoveryBase: issuer.slice(0, -1),
    audiences: [resource.href], algorithms: [...OIDC_ALLOWED_ALGORITHMS], clockSkewSeconds: 60,
    requiredAzp: null, requiredClaims: null, requiredScopes: null, requireAtJwt: false,
    groupClaims: ['groups'], groupsFrom: 'token', userinfoCacheSeconds: 60, advertise: true,
    scopes: [...OIDC_DEFAULT_SCOPES], allowedPrivateCidrs: [], allowedEndpointOrigins: [], warnings: [],
  });
  expect(config({ issuer: 'https://id.acme-example.test///' }).issuerPath).toBe('');
  expect(config({ group_claims: ['urn:*:roles:*'] }).warnings).toHaveLength(1);
  expect(config({ allowed_endpoint_origins: ['https://ID.acme-example.test:443/'] }).allowedEndpointOrigins)
    .toEqual(['https://id.acme-example.test']);
});

test('HTTPS resource and issuer isolation are enforced even with path or slash variations', () => {
  for (const ownIssuerUrl of [new URL(issuer), new URL(issuer.slice(0, -1)), new URL('/other', issuer)]) {
    expect(() => validateOidcConfigObject(defaults, { ...options, ownIssuerUrl })).toThrow(OidcConfigError);
  }
  const mcpResourceUrl = new URL('http://localhost:1234/mcp');
  for (const overrides of [{ require_at_jwt: true }, { audiences: [mcpResourceUrl.href] }]) {
    expect(() => validateOidcConfigObject({ ...defaults, ...overrides }, { mcpResourceUrl })).toThrow(OidcConfigError);
  }
  expect(validateOidcConfigObject({ ...defaults, ...alternate, require_at_jwt: true }, { mcpResourceUrl }).requireAtJwt).toBe(true);
});

test('any alternate audience requires positive access-token evidence', () => {
  for (const evidence of [
    {}, { required_claims: {} }, { required_claims: { email_verified: true } },
    { required_scopes: ['openid'] }, { required_scopes: ['profile', 'email', 'offline_access'] },
  ]) expect(() => config({ ...alternate, ...evidence })).toThrow(OidcConfigError);
  for (const evidence of [
    { require_at_jwt: true }, { required_claims: { typ: 'Bearer' } }, { required_claims: { token_use: 'access' } },
    { required_claims: { token_type: 'Bearer' } }, { required_scopes: ['openid', 'mcp:read'] }, { groups_from: 'userinfo' },
  ]) expect(config({ ...alternate, ...evidence }).audiences).toEqual(alternate.audiences);
});

test('schema ignores no inherited settings, unknown keys, or prototype names', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    for (const value of [{ [key]: true }, { required_claims: { [key]: true } }, { group_claims: [key] }]) {
      expect(() => parseOidcConfigJson(JSON.stringify({ ...defaults, ...value }), options)).toThrow(OidcConfigError);
    }
  }
  expect(() => validateOidcConfigObject(Object.create(defaults), options)).toThrow(OidcConfigError);
  expect(() => config({ required_claims: Object.create({ typ: 'Bearer' }) })).toThrow(OidcConfigError);
});

const invalidFields: Record<string, unknown[]> = {
  unknown: [true],
  issuer: ['', null, 'http://id.acme-example.test', 'not-a-url', `${issuer}?`, `${issuer}#`, 'https://user@host.test'],
  audiences: [[], [''], ['line\nbreak'], ['x'.repeat(513)], Array(33).fill('a')],
  algorithms: [[], ['HS256'], ['none'], ['__proto__'], ['RS256', 'RS256']],
  clock_skew_seconds: [-1, 301, 1.5, '60'],
  required_azp: [[], [''], ['x'.repeat(257)], Array(33).fill('a')],
  required_claims: [[], null, { a: null }, { a: {} }, { a: Infinity }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, true]))],
  required_scopes: [[], ['x y'], ['a"'], Array(17).fill('read')],
  require_at_jwt: [1, 'true'],
  group_claims: [[], ['***'], [''], ['x'.repeat(257)], Array(17).fill('g')],
  groups_from: ['both', null],
  userinfo_cache_seconds: [-1, 601, 0.1],
  mappings: [[], [{}], [{ group: '', client: 'x' }], [{ ...defaults.mappings[0], extra: true }],
    [{ group: '*', client: 'x' }, ...defaults.mappings], Array(129).fill(defaults.mappings[0])],
  advertise: [null, 1],
  scopes: [[], [''], ['bad\\scope'], ['bad\r\nheader'], ['bad"'], ['ø'], ['x'.repeat(129)], Array(33).fill('x')],
  allowed_endpoint_origins: [['http://host.test'], [issuer], ['https://host.test?'], ['https://host.test/#'],
    ['https://user@host.test'], ['https://host.test/a/..'], Array(9).fill('https://host.test')],
};
for (const [key, values] of Object.entries(invalidFields)) {
  test(`strict ${key} validation`, () => {
    for (const value of values) expect(() => config({ [key]: value, ...(key === 'audiences' && { require_at_jwt: true }) })).toThrow(OidcConfigError);
  });
}

test('strict CIDRs require canonical IP components, valid explicit prefixes and at most 16 entries', () => {
  const valid = ['10.1.2.3/32', '0.0.0.0/0', 'fd00::/8', '::/0', '::ffff:192.0.2.1/128', '2001:db8:0:0:0:0:0:1/64'];
  expect(config({ allowed_private_cidrs: valid }).allowedPrivateCidrs).toEqual(valid);
  for (const value of ['10.0.0.1', '10.00.0.1/32', '1.2/16', '256.0.0.1/8', '10.0.0.1/33', '::1/129', '::1/0x8',
    '1::2::3/64', '::ffff:300.0.0.0/96', '::1%eth0/64', 'abc/8', '::1//64', '::1/064', '1:2:3:4:5:6:7::8/128']) {
    expect(() => config({ allowed_private_cidrs: [value] })).toThrow(OidcConfigError);
  }
  expect(() => config({ allowed_private_cidrs: Array(17).fill('::/0') })).toThrow(OidcConfigError);
  expect(() => validateOidcConfigObject({ ...defaults, allowed_private_cidrs: valid }, { ...options, validateCidr: () => false })).toThrow(OidcConfigError);
});
