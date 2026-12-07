/**
 * A fake external OIDC issuer for tests: locally generated keys, a discovery document, a key set and a userinfo
 * endpoint served through an injected FetchJson (no network). `sign` mints compact JWS tokens.
 */
import { createHmac, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { FetchJson } from '../../src/core/oidc/discovery.ts';

export const ISSUER = 'https://idp.example.com';
export const RESOURCE = 'https://brain.example.com/mcp';

export interface TestKey { kid: string; alg: string; privateKey: KeyObject; jwk: Record<string, unknown> }

export function rsaKey(kid: string, alg = 'RS256'): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, alg, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg } };
}

export function ecKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid, alg: 'ES256', privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export function sign(key: TestKey, payload: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const h = { alg: key.alg, typ: 'at+jwt', kid: key.kid, ...header };
  const input = `${b64(h)}.${b64(payload)}`;
  const alg = String(h.alg);
  const hash = `sha${alg.slice(2)}`;
  const sig = alg.startsWith('ES')
    ? cryptoSign(hash, Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
    : cryptoSign(hash, Buffer.from(input), key.privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

export function unsigned(payload: Record<string, unknown>): string {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
}

export function hs256(secret: string, payload: Record<string, unknown>, kid?: string): string {
  const input = `${b64({ alg: 'HS256', typ: 'JWT', ...(kid ? { kid } : {}) })}.${b64(payload)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

export function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: ISSUER, sub: 'user-alice-example', aud: [RESOURCE, ISSUER], iat: now - 10, exp: now + 600, groups: ['brain-readers'], email: 'alice@example.com', ...over };
}

export class FakeIssuer {
  keys: TestKey[];
  jwksFetches = 0;
  userinfoFetches = 0;
  userinfo: Record<string, unknown> | ((auth: string | undefined) => { status: number; body: unknown }) = { sub: 'user-alice-example', groups: ['brain-readers'] };
  discovery: Record<string, unknown>;

  constructor(keys: TestKey[] = [rsaKey('k1')]) {
    this.keys = keys;
    this.discovery = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/api/oidc/token`,
      userinfo_endpoint: `${ISSUER}/api/oidc/userinfo`,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
    };
  }

  fetchJson: FetchJson = async (url, headers) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`) return { status: 200, body: this.discovery };
    if (url === `${ISSUER}/.well-known/jwks.json`) { this.jwksFetches++; return { status: 200, body: { keys: this.keys.map(k => k.jwk) } }; }
    if (url === `${ISSUER}/api/oidc/userinfo`) {
      this.userinfoFetches++;
      if (typeof this.userinfo === 'function') return this.userinfo(headers?.Authorization);
      return { status: 200, body: this.userinfo };
    }
    return { status: 404, body: null };
  };
}
