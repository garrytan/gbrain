import { constants, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { OidcAlgorithm } from '../../src/core/oidc/config.ts';
import type { OidcHttpsFetchOptions, OidcHttpsFetchResponse } from '../../src/core/oidc/discovery.ts';

export const issuer = 'https://id.acme-example.test/tenant/';
export const resource = new URL('https://app.acme-example.test/mcp');
export const subject = 'alice-example';
export const nowSec = 1_800_000_000;
export const defaults = {
  issuer,
  mappings: [{ group: 'readers', client: 'read-client' }],
};
export const metadata = {
  issuer,
  jwks_uri: `${issuer}keys`,
  userinfo_endpoint: `${issuer}info`,
};
export const payload = {
  iss: issuer, sub: subject, aud: resource.href, groups: ['readers'],
  iat: nowSec - 10, exp: nowSec + 3600,
};

export function signingPair(alg: OidcAlgorithm, modulusLength = 2048) {
  if (alg === 'EdDSA') return generateKeyPairSync('ed25519');
  if (alg.startsWith('ES')) {
    const namedCurve = alg === 'ES256' ? 'prime256v1' : alg === 'ES384' ? 'secp384r1' : 'secp521r1';
    return generateKeyPairSync('ec', { namedCurve });
  }
  return generateKeyPairSync('rsa', { modulusLength });
}

export function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function jwt(key: KeyObject, alg: OidcAlgorithm, claims = {}, header = {}) {
  const input = `${encode({ alg, kid: 'first', typ: 'JWT', ...header })}.${encode({ ...payload, ...claims })}`;
  const digest = alg === 'EdDSA' ? null : `sha${alg.slice(2)}`;
  const options = alg.startsWith('PS')
    ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
    : { key, dsaEncoding: 'ieee-p1363' as const };
  return `${input}.${sign(digest, Buffer.from(input), options).toString('base64url')}`;
}

export function json(body: unknown, statusCode = 200, type = 'application/json'): OidcHttpsFetchResponse {
  return {
    statusCode, body: Buffer.from(JSON.stringify(body)), headers: { 'content-type': type },
    pinnedIp: '192.0.2.1', finalUrl: '',
  };
}

export class FakeOidcIssuer {
  time = nowSec * 1000;
  readonly now = () => this.time;
  readonly urls: string[] = [];
  readonly jwk: Record<string, unknown>;
  keys: unknown[];
  discovery = () => json(metadata);
  jwks: () => OidcHttpsFetchResponse | Promise<OidcHttpsFetchResponse> = () => json({ keys: this.keys });
  info: (opts: OidcHttpsFetchOptions) => OidcHttpsFetchResponse | Promise<OidcHttpsFetchResponse> =
    () => json({ sub: subject, groups: ['readers'] });

  constructor(readonly alg: OidcAlgorithm, readonly pair = signingPair(alg)) {
    this.jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'first', alg, use: 'sig' };
    this.keys = [this.jwk];
  }

  token(claims = {}, header = {}) {
    return jwt(this.pair.privateKey, this.alg, claims, header);
  }

  readonly fetchHttps = async (opts: OidcHttpsFetchOptions) => {
    this.urls.push(opts.url);
    if (opts.url.includes('/.well-known/')) return this.discovery();
    if (opts.url === metadata.userinfo_endpoint) return this.info(opts);
    return this.jwks();
  };

  requests(url: string) {
    return this.urls.filter(request => request === url).length;
  }
}
