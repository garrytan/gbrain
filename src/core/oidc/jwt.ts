/**
 * Compact JWS decoding and signature verification for external OIDC access tokens, on node:crypto (no new
 * dependency). Only the asymmetric algorithms config.ts allows are implemented; anything else never verifies.
 */
import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto';

/** A JSON Web Key as published in an issuer's key set (only the members read here are typed). */
export interface Jwk { kty?: string; kid?: string; use?: string; alg?: string; crv?: string; [member: string]: unknown }

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
/** Tokens above this size are refused before any parsing (a JWT access token is a few KB at most). */
export const MAX_JWT_BYTES = 16 * 1024;

function jsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Structural decode only (nothing is trusted yet): three base64url segments, JSON-object header and payload. */
export function decodeJwt(token: string): DecodedJwt | null {
  if (token.length > MAX_JWT_BYTES) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(p => B64URL.test(p))) return null;
  const header = jsonSegment(parts[0]);
  const payload = jsonSegment(parts[1]);
  if (!header || !payload) return null;
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

interface AlgSpec { kty: 'RSA' | 'EC' | 'OKP'; hash: string | null; pss?: boolean; crv?: string }
const ALGS: Record<string, AlgSpec> = {
  RS256: { kty: 'RSA', hash: 'sha256' }, RS384: { kty: 'RSA', hash: 'sha384' }, RS512: { kty: 'RSA', hash: 'sha512' },
  PS256: { kty: 'RSA', hash: 'sha256', pss: true }, PS384: { kty: 'RSA', hash: 'sha384', pss: true }, PS512: { kty: 'RSA', hash: 'sha512', pss: true },
  ES256: { kty: 'EC', hash: 'sha256', crv: 'P-256' }, ES384: { kty: 'EC', hash: 'sha384', crv: 'P-384' }, ES512: { kty: 'EC', hash: 'sha512', crv: 'P-521' },
  EdDSA: { kty: 'OKP', hash: null },
};

/** Whether a JWK may verify `alg`: right key type and curve, `use` absent or `sig`, `alg` absent or equal. */
export function jwkFitsAlg(jwk: Jwk, alg: string): boolean {
  const spec = ALGS[alg];
  if (!spec || jwk.kty !== spec.kty) return false;
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (spec.crv && jwk.crv !== spec.crv) return false;
  if (spec.kty === 'OKP' && jwk.crv !== 'Ed25519' && jwk.crv !== 'Ed448') return false;
  return true;
}

/** Verify the JWS signature of `jwt` with `jwk` under `alg`. Never throws: a malformed key or signature is false. */
export function verifyJwsSignature(jwt: DecodedJwt, jwk: Jwk, alg: string): boolean {
  const spec = ALGS[alg];
  if (!spec || !jwkFitsAlg(jwk, alg)) return false;
  let key: KeyObject;
  try {
    // Only the public members: a JWK set that (wrongly) publishes a private key must not turn into a signing key here.
    const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, ...pub } = jwk as Record<string, unknown>;
    key = createPublicKey({ key: pub, format: 'jwk' } as Parameters<typeof createPublicKey>[0]);
  } catch {
    return false;
  }
  const data = Buffer.from(jwt.signingInput, 'utf8');
  try {
    if (spec.kty === 'OKP') return verify(null, data, key, jwt.signature);
    if (spec.kty === 'EC') return verify(spec.hash, data, { key, dsaEncoding: 'ieee-p1363' }, jwt.signature);
    if (spec.pss) return verify(spec.hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, jwt.signature);
    return verify(spec.hash, data, key, jwt.signature);
  } catch {
    return false;
  }
}
