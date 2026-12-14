import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { OidcAlgorithm } from './config.ts';

export const OIDC_MAX_TOKEN_LENGTH = 16_384;

export interface CompiledSigningKey {
  readonly kid?: string;
  readonly alg?: string;
  readonly kty: 'RSA' | 'EC' | 'OKP';
  readonly key: KeyObject;
  readonly keyType: string;
  readonly curve?: string;
}

interface ParsedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: Buffer;
  signature: Buffer;
}

function decode(value: string): Buffer | null {
  if (value.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.toString('base64url') === value ? bytes : null;
}

export function decodeJsonObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseUnverifiedJwt(token: string): ParsedJwt | null {
  if (typeof token !== 'string' || token.length > OIDC_MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, signature] = parts.map(decode);
  if (!head || !body || !signature) return null;
  const header = decodeJsonObject(head);
  const payload = decodeJsonObject(body);
  if (!header || !payload) return null;
  return { header, payload, signingInput: Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii'), signature };
}

const ec = {
  ES256: { curve: 'prime256v1', length: 64 },
  ES384: { curve: 'secp384r1', length: 96 },
  ES512: { curve: 'secp521r1', length: 132 },
} as const;

function publicJwk(jwk: Record<string, unknown>) {
  const { kty, n, e, crv, x, y } = jwk;
  if (kty === 'RSA' && typeof n === 'string' && typeof e === 'string' && decode(n) && decode(e)) {
    return { kty, n, e } as const;
  }
  if (typeof x !== 'string') return null;
  if (kty === 'OKP' && crv === 'Ed25519' && decode(x)?.length === 32) return { kty, crv, x } as const;
  if (kty !== 'EC' || typeof y !== 'string') return null;
  if (crv !== 'P-256' && crv !== 'P-384' && crv !== 'P-521') return null;
  const length = crv === 'P-256' ? 32 : crv === 'P-384' ? 48 : 66;
  if (decode(x)?.length !== length || decode(y)?.length !== length) return null;
  return { kty, crv, x, y } as const;
}

export function compileJwkSigningKey(raw: unknown): CompiledSigningKey | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;
  const jwk = raw as Record<string, unknown>;
  const { use, key_ops, kid, alg } = jwk;
  if (use !== undefined && use !== 'sig') return null;
  if (Object.hasOwn(jwk, 'key_ops') && (!Array.isArray(key_ops) || key_ops.length !== 1 || key_ops[0] !== 'verify')) return null;
  if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(field => Object.hasOwn(jwk, field))) return null;
  if (kid !== undefined && (typeof kid !== 'string' || !kid || kid.length > 256)) return null;
  if (alg !== undefined && typeof alg !== 'string') return null;
  try {
    const publicKey = publicJwk(jwk);
    if (!publicKey) return null;
    const key = createPublicKey({ format: 'jwk', key: publicKey });
    const keyType = key.asymmetricKeyType;
    const details = key.asymmetricKeyDetails;
    const kty = publicKey.kty;
    if (kty === 'RSA') {
      if (keyType !== 'rsa' && keyType !== 'rsa-pss') return null;
      if (typeof details?.modulusLength !== 'number' || !(details.modulusLength >= 2048)) return null;
    } else if (kty === 'EC') {
      if (keyType !== 'ec' || !Object.values(ec).some(({ curve }) => curve === details?.namedCurve)) return null;
    } else if (keyType !== 'ed25519') return null;
    return { kid, alg, kty, key, keyType, curve: details?.namedCurve };
  } catch {
    return null;
  }
}

export function keyMatchesAlg(key: CompiledSigningKey, alg: OidcAlgorithm): boolean {
  if (key.alg !== undefined && key.alg !== alg) return false;
  switch (alg) {
    case 'RS256': case 'RS384': case 'RS512':
      return key.kty === 'RSA' && key.keyType === 'rsa';
    case 'PS256': case 'PS384': case 'PS512':
      return key.kty === 'RSA' && (key.keyType === 'rsa' || key.keyType === 'rsa-pss');
    case 'ES256': case 'ES384': case 'ES512':
      return key.kty === 'EC' && key.keyType === 'ec' && key.curve === ec[alg].curve;
    case 'EdDSA':
      return key.kty === 'OKP' && key.keyType === 'ed25519';
    default:
      return false;
  }
}

export function verifyJwsSignature(
  signingInput: Buffer, signature: Buffer, alg: OidcAlgorithm, key: CompiledSigningKey,
): boolean {
  if (!keyMatchesAlg(key, alg)) return false;
  try {
    if (alg === 'EdDSA') return signature.length === 64 && verify(null, signingInput, key.key, signature);
    const digest = `sha${alg.slice(2)}`;
    switch (alg) {
      case 'RS256': case 'RS384': case 'RS512':
        return verify(digest, signingInput, { key: key.key, padding: constants.RSA_PKCS1_PADDING }, signature);
      case 'PS256': case 'PS384': case 'PS512':
        return verify(digest, signingInput, {
          key: key.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        }, signature);
      case 'ES256': case 'ES384': case 'ES512':
        return signature.length === ec[alg].length &&
          verify(digest, signingInput, { key: key.key, dsaEncoding: 'ieee-p1363' }, signature);
    }
  } catch {
    return false;
  }
}
