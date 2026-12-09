/**
 * Offline FIPS 204 ML-DSA-65 release manifest signing & verification (GST-5003).
 *
 * Pure crypto + canonical parsing module (no fs/env/spawn imports): shared by
 * `src/core/binary-self-update.ts`, `scripts/release-sign-mldsa65.ts`, and
 * `scripts/release-keygen-mldsa65.ts` so signer and verifier cannot drift.
 *
 * Uses Bun 1.4.4's built-in `node:crypto` FIPS 204 `ml-dsa-65` with zero external
 * npm dependencies so it survives `bun build --compile --bytecode --format=esm`.
 * Because Bun 1.4.4 rejects FIPS 204 `context` options on sign/verify, domain
 * separation is length-prefixed directly inside the canonical signed payload.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { parseSemver, semverGt, semverLte } from './semver.ts';
import keyringData from './release-mldsa65-keyring.json' with { type: 'json' };

export const MLDSA65_ALGORITHM = 'ML-DSA-65' as const;
export const MLDSA65_SIG_VERSION = 1 as const;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const MLDSA65_PAYLOAD_DOMAIN = 'garrytan/gbrain:release:ML-DSA-65:SHA256SUMS:v1\0';
export const MLDSA65_ENDORSEMENT_DOMAIN = 'garrytan/gbrain:release:ML-DSA-65:key-endorsement:v1\0';

export const SHA256SUMS_ASSET_NAME = 'SHA256SUMS';
export const SHA256SUMS_SIG_ASSET_NAME = 'SHA256SUMS.mldsa65.sig';

export const MAX_SHA256SUMS_BYTES = 64 * 1024;
export const MAX_SHA256SUMS_ENTRIES = 64;
export const MAX_SIG_BYTES = 64 * 1024;
export const MAX_MULTI_SIGNATURES = 4;
export const MAX_KEY_ENDORSEMENTS = 4;

export type ReleaseKeyStatus = 'active' | 'retiring' | 'revoked';

export interface ReleaseMlDsa65Key {
  key_id: string;
  algorithm: typeof MLDSA65_ALGORITHM;
  spkiPem: string;
  status: ReleaseKeyStatus;
  /** Inclusive lower bound (e.g. '0.60.810.0'), or null when unbounded below. */
  notBeforeVersion: string | null;
  /** Inclusive upper bound (e.g. '0.61.0.0'), or null when unbounded above. */
  notAfterVersion: string | null;
}

/**
 * Offline ML-DSA-65 key-rotation endorsement signed by a previously trusted
 * issuer key authorizing a successor key from notBeforeVersion.
 * Enables clients that missed a dual-signing overlap window to verify releases
 * signed by the successor key offline in a single hop without online trust.
 */
export interface ReleaseMlDsa65KeyEndorsement {
  version: typeof MLDSA65_SIG_VERSION;
  algorithm: typeof MLDSA65_ALGORITHM;
  issuer_key_id: string;
  endorsed_key_id: string;
  endorsed_spki_pem: string;
  endorsed_spki_sha256: string;
  notBeforeVersion: string;
  notAfterVersion: string | null;
  signature: string;
}

export interface ReleaseMlDsa65KeyringConfig {
  enforcedFromVersion: string | null;
  keys: readonly ReleaseMlDsa65Key[];
  endorsements?: readonly ReleaseMlDsa65KeyEndorsement[];
}

export interface ReleaseMlDsa65SignatureEntry {
  key_id: string;
  algorithm: typeof MLDSA65_ALGORITHM;
  signature: string;
}

export interface ReleaseMlDsa65SignatureEnvelope {
  version: typeof MLDSA65_SIG_VERSION;
  algorithm: typeof MLDSA65_ALGORITHM;
  key_id: string;
  tag: string;
  sha256sums_sha256: string;
  signature: string;
  signatures?: ReleaseMlDsa65SignatureEntry[];
  key_endorsements?: ReleaseMlDsa65KeyEndorsement[];
}

export type PqVerifyReason =
  | 'pq_signature_missing'
  | 'pq_signature_unavailable'
  | 'pq_signature_invalid'
  | 'pq_signature_tag_mismatch'
  | 'pq_key_unknown'
  | 'pq_key_revoked'
  | 'pq_digest_mismatch';

export type PqVerifyResult =
  | {
      ok: true;
      keyId: string;
      tag: string;
      manifest: ReadonlyMap<string, string>;
    }
  | {
      ok: false;
      reason: PqVerifyReason;
      error: string;
    };

/**
 * Pinned ML-DSA-65 release verification keyring loaded from JSON (also read by
 * `jq` in `.github/workflows/release.yml`). Key objects are constructed lazily
 * during verification so module import can never throw.
 */
export const RELEASE_MLDSA65_KEYRING: readonly ReleaseMlDsa65Key[] =
  (keyringData as ReleaseMlDsa65KeyringConfig).keys;

/**
 * First release version from which offline ML-DSA-65 verification is mandatory,
 * or null during Phase-0 rollout before the first release signing key is pinned.
 */
export const MLDSA65_ENFORCED_FROM_VERSION: string | null =
  (keyringData as ReleaseMlDsa65KeyringConfig).enforcedFromVersion;

/**
 * Optional offline key-rotation endorsements committed alongside the pinned keyring.
 */
export const RELEASE_MLDSA65_ENDORSEMENTS: readonly ReleaseMlDsa65KeyEndorsement[] =
  (keyringData as ReleaseMlDsa65KeyringConfig).endorsements ?? [];

const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(?:\.\d+)?$/;
const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ASSET_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256SUMS_LINE_RE = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const DOMAIN_BYTES = Buffer.from(MLDSA65_PAYLOAD_DOMAIN, 'ascii');
const ENDORSEMENT_DOMAIN_BYTES = Buffer.from(MLDSA65_ENDORSEMENT_DOMAIN, 'ascii');
const ALLOWED_ENVELOPE_KEYS = new Set([
  'version',
  'algorithm',
  'key_id',
  'tag',
  'sha256sums_sha256',
  'signature',
  'signatures',
  'key_endorsements',
]);
const ALLOWED_SUB_SIG_KEYS = new Set(['key_id', 'algorithm', 'signature']);
const ALLOWED_ENDORSEMENT_KEYS = new Set([
  'version',
  'algorithm',
  'issuer_key_id',
  'endorsed_key_id',
  'endorsed_spki_pem',
  'endorsed_spki_sha256',
  'notBeforeVersion',
  'notAfterVersion',
  'signature',
]);

export function isValidReleaseTag(tag: string): boolean {
  return typeof tag === 'string' && RELEASE_TAG_RE.test(tag);
}

export function isValidKeyId(keyId: string): boolean {
  return typeof keyId === 'string' && KEY_ID_RE.test(keyId);
}

export function isValidAssetBasename(name: string): boolean {
  return typeof name === 'string' && ASSET_BASENAME_RE.test(name) && !name.includes('..');
}

function u32be(n: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function toBuffer(raw: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

function parseStrictBase64(b64: unknown, expectedBytes: number): Buffer | null {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0) return null;
  if (!STRICT_BASE64_RE.test(b64)) return null;
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length !== expectedBytes) return null;
  if (decoded.toString('base64') !== b64) return null;
  return decoded;
}

export function computeSpkiFingerprint(spkiPemOrKey: string | KeyObject): {
  publicKey: KeyObject;
  spkiDer: Buffer;
  sha256: string;
  defaultKeyId: string;
} {
  const publicKey = typeof spkiPemOrKey === 'string' ? createPublicKey(spkiPemOrKey) : spkiPemOrKey;
  if (publicKey.asymmetricKeyType !== 'ml-dsa-65') {
    throw new Error(`Expected ml-dsa-65 public key, got ${String(publicKey.asymmetricKeyType)}`);
  }
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sha256 = createHash('sha256').update(spkiDer).digest('hex');
  return {
    publicKey,
    spkiDer,
    sha256,
    defaultKeyId: `mldsa65-${sha256.slice(0, 16)}`,
  };
}

export function derivePublicKeyFromPrivate(privatePem: string): {
  privateKey: KeyObject;
  publicKey: KeyObject;
  spkiPem: string;
  spkiDer: Buffer;
  sha256: string;
  defaultKeyId: string;
} {
  const privateKey = createPrivateKey(privatePem);
  if (privateKey.asymmetricKeyType !== 'ml-dsa-65') {
    throw new Error(`Expected ml-dsa-65 private key, got ${String(privateKey.asymmetricKeyType)}`);
  }
  const publicKey = createPublicKey(privateKey);
  const fp = computeSpkiFingerprint(publicKey);
  const spkiPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return {
    privateKey,
    publicKey,
    spkiPem,
    spkiDer: fp.spkiDer,
    sha256: fp.sha256,
    defaultKeyId: fp.defaultKeyId,
  };
}

/**
 * Format deterministic canonical SHA256SUMS bytes:
 * `<64-lowercase-hex><two spaces><basename>\n`, strictly sorted bytewise by basename.
 */
export function formatSha256Sums(entries: ReadonlyArray<{ name: string; sha256: string }>): Buffer {
  if (entries.length === 0) throw new Error('SHA256SUMS must contain at least one entry');
  if (entries.length > MAX_SHA256SUMS_ENTRIES) {
    throw new Error(`SHA256SUMS exceeds maximum entry count (${MAX_SHA256SUMS_ENTRIES})`);
  }
  const seen = new Set<string>();
  const normalized = entries.map((e) => {
    if (!isValidAssetBasename(e.name)) {
      throw new Error(`Invalid release asset basename for SHA256SUMS: ${JSON.stringify(e.name)}`);
    }
    if (!SHA256_HEX_RE.test(e.sha256)) {
      throw new Error(`Invalid lowercase sha256 hex for ${e.name}`);
    }
    if (seen.has(e.name)) {
      throw new Error(`Duplicate asset name in SHA256SUMS: ${e.name}`);
    }
    seen.add(e.name);
    return { name: e.name, sha256: e.sha256 };
  });
  normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = Buffer.from(normalized.map((e) => `${e.sha256}  ${e.name}\n`).join(''), 'ascii');
  if (out.length > MAX_SHA256SUMS_BYTES) {
    throw new Error(`SHA256SUMS exceeds maximum size (${MAX_SHA256SUMS_BYTES} bytes)`);
  }
  return out;
}

/**
 * Strict SHA256SUMS parser: rejects BOM, NUL, CR, non-ASCII, path separators,
 * binary `*` mode, blank lines, missing final LF, duplicates, unsorted lines,
 * and anything that does not round-trip byte-for-byte through `formatSha256Sums`.
 */
export function parseSha256Sums(
  raw: Buffer | Uint8Array,
): { ok: true; entries: ReadonlyMap<string, string> } | { ok: false; error: string } {
  const buf = toBuffer(raw);
  if (buf.length === 0) return { ok: false, error: 'SHA256SUMS is empty' };
  if (buf.length > MAX_SHA256SUMS_BYTES) {
    return { ok: false, error: `SHA256SUMS exceeds ${MAX_SHA256SUMS_BYTES} bytes` };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { ok: false, error: 'SHA256SUMS must not contain a UTF-8 BOM' };
  }
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b !== 0x0a && (b < 0x20 || b > 0x7e)) {
      return { ok: false, error: `SHA256SUMS contains disallowed byte 0x${b.toString(16)}` };
    }
  }
  if (buf[buf.length - 1] !== 0x0a) {
    return { ok: false, error: 'SHA256SUMS must end with a single LF' };
  }

  const text = buf.toString('ascii');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length === 0 || lines.length > MAX_SHA256SUMS_ENTRIES) {
    return { ok: false, error: `SHA256SUMS entry count out of bounds (${lines.length})` };
  }

  const entries = new Map<string, string>();
  const list: Array<{ name: string; sha256: string }> = [];
  let prevName: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = SHA256SUMS_LINE_RE.exec(line);
    if (!match) {
      return { ok: false, error: `Malformed SHA256SUMS line ${i + 1}` };
    }
    const sha256 = match[1]!;
    const name = match[2]!;
    if (!isValidAssetBasename(name)) {
      return { ok: false, error: `Disallowed asset name on SHA256SUMS line ${i + 1}` };
    }
    if (prevName !== null && !(prevName < name)) {
      return { ok: false, error: `SHA256SUMS names must be unique and strictly sorted bytewise (${name})` };
    }
    prevName = name;
    entries.set(name, sha256);
    list.push({ name, sha256 });
  }

  const canonical = formatSha256Sums(list);
  if (!canonical.equals(buf)) {
    return { ok: false, error: 'SHA256SUMS is not in canonical byte form' };
  }
  return { ok: true, entries };
}

/**
 * Build the length-prefixed, domain-separated canonical signing payload bound to:
 *   domain || u32be(|keyId|) || keyId || u32be(|tag|) || tag || sha256(sums) || u32be(|sums|) || sums
 */
export function buildSigningPayload(tag: string, keyId: string, rawSha256Sums: Buffer | Uint8Array): Buffer {
  if (!isValidReleaseTag(tag)) {
    throw new Error(`Invalid release tag for ML-DSA-65 payload: ${JSON.stringify(tag)}`);
  }
  if (!isValidKeyId(keyId)) {
    throw new Error(`Invalid key_id for ML-DSA-65 payload: ${JSON.stringify(keyId)}`);
  }
  const sumsBuf = toBuffer(rawSha256Sums);
  if (sumsBuf.length === 0 || sumsBuf.length > MAX_SHA256SUMS_BYTES) {
    throw new Error(`Invalid SHA256SUMS length (${sumsBuf.length})`);
  }
  const keyIdBuf = Buffer.from(keyId, 'ascii');
  const tagBuf = Buffer.from(tag, 'ascii');
  const sumsHash = createHash('sha256').update(sumsBuf).digest();
  return Buffer.concat([
    DOMAIN_BYTES,
    u32be(keyIdBuf.length),
    keyIdBuf,
    u32be(tagBuf.length),
    tagBuf,
    sumsHash,
    u32be(sumsBuf.length),
    sumsBuf,
  ]);
}

/**
 * Build the length-prefixed, domain-separated canonical signing payload for an
 * offline key-rotation endorsement (distinct domain from release manifest signatures).
 */
export function buildKeyEndorsementPayload(params: {
  issuerKeyId: string;
  endorsedKeyId: string;
  endorsedSpkiDer: Buffer | Uint8Array;
  notBeforeVersion: string;
  notAfterVersion: string | null;
}): Buffer {
  if (!isValidKeyId(params.issuerKeyId)) {
    throw new Error('Invalid issuer_key_id for key endorsement: ' + JSON.stringify(params.issuerKeyId));
  }
  if (!isValidKeyId(params.endorsedKeyId)) {
    throw new Error('Invalid endorsed_key_id for key endorsement: ' + JSON.stringify(params.endorsedKeyId));
  }
  if (params.issuerKeyId === params.endorsedKeyId) {
    throw new Error('Key endorsement issuer and endorsed key_id must differ (' + params.issuerKeyId + ')');
  }
  const nb = parseSemver(params.notBeforeVersion);
  if (!nb) {
    throw new Error('Invalid notBeforeVersion for key endorsement: ' + JSON.stringify(params.notBeforeVersion));
  }
  const na = params.notAfterVersion !== null ? parseSemver(params.notAfterVersion) : null;
  if (params.notAfterVersion !== null && !na) {
    throw new Error('Invalid notAfterVersion for key endorsement: ' + JSON.stringify(params.notAfterVersion));
  }
  if (na && !semverLte(nb, na)) {
    throw new Error('Key endorsement notBeforeVersion must be <= notAfterVersion');
  }
  const spkiBuf = toBuffer(params.endorsedSpkiDer);
  if (spkiBuf.length === 0 || spkiBuf.length > 8192) {
    throw new Error('Invalid endorsed SPKI DER length (' + spkiBuf.length + ')');
  }
  const issuerBuf = Buffer.from(params.issuerKeyId, 'ascii');
  const endorsedBuf = Buffer.from(params.endorsedKeyId, 'ascii');
  const spkiHash = createHash('sha256').update(spkiBuf).digest();
  const nbBuf = Buffer.from(params.notBeforeVersion, 'ascii');
  const naBuf = Buffer.from(params.notAfterVersion ?? '', 'ascii');
  return Buffer.concat([
    ENDORSEMENT_DOMAIN_BYTES,
    u32be(issuerBuf.length),
    issuerBuf,
    u32be(endorsedBuf.length),
    endorsedBuf,
    spkiHash,
    u32be(spkiBuf.length),
    spkiBuf,
    u32be(nbBuf.length),
    nbBuf,
    u32be(naBuf.length),
    naBuf,
  ]);
}

export function signKeyEndorsement(params: {
  issuerPrivateKeyPem: string;
  issuerKeyId?: string;
  endorsedSpkiPem: string;
  endorsedKeyId?: string;
  notBeforeVersion: string;
  notAfterVersion?: string | null;
}): ReleaseMlDsa65KeyEndorsement {
  const issuer = derivePublicKeyFromPrivate(params.issuerPrivateKeyPem);
  const issuerKeyId = params.issuerKeyId ?? issuer.defaultKeyId;
  const endorsedFp = computeSpkiFingerprint(params.endorsedSpkiPem);
  const endorsedKeyId = params.endorsedKeyId ?? endorsedFp.defaultKeyId;
  const notBeforeVersion = params.notBeforeVersion.replace(/^v/, '').trim();
  const notAfterVersion = params.notAfterVersion ? params.notAfterVersion.replace(/^v/, '').trim() : null;
  const endorsedSpkiPem = endorsedFp.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const payload = buildKeyEndorsementPayload({
    issuerKeyId,
    endorsedKeyId,
    endorsedSpkiDer: endorsedFp.spkiDer,
    notBeforeVersion,
    notAfterVersion,
  });
  const sigBuf = sign(null, payload, issuer.privateKey);
  if (sigBuf.length !== MLDSA65_SIGNATURE_BYTES) {
    throw new Error('Unexpected ML-DSA-65 endorsement signature length: ' + sigBuf.length);
  }
  return {
    version: MLDSA65_SIG_VERSION,
    algorithm: MLDSA65_ALGORITHM,
    issuer_key_id: issuerKeyId,
    endorsed_key_id: endorsedKeyId,
    endorsed_spki_pem: endorsedSpkiPem,
    endorsed_spki_sha256: endorsedFp.sha256,
    notBeforeVersion,
    notAfterVersion,
    signature: sigBuf.toString('base64'),
  };
}

interface DecodedEndorsement {
  endorsement: ReleaseMlDsa65KeyEndorsement;
  publicKey: KeyObject;
  spkiDer: Buffer;
  sigBytes: Buffer;
}

function parseKeyEndorsement(
  raw: unknown,
  label: string,
): { ok: true; decoded: DecodedEndorsement } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Malformed ' + label + ' entry' };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_ENDORSEMENT_KEYS.has(k)) {
      return { ok: false, error: 'Unexpected field in ' + label + ': ' + k };
    }
  }
  if (obj.version !== MLDSA65_SIG_VERSION) {
    return { ok: false, error: 'Unsupported version in ' + label };
  }
  if (obj.algorithm !== MLDSA65_ALGORITHM) {
    return { ok: false, error: 'Unsupported algorithm in ' + label };
  }
  if (typeof obj.issuer_key_id !== 'string' || !isValidKeyId(obj.issuer_key_id)) {
    return { ok: false, error: 'Invalid issuer_key_id in ' + label };
  }
  if (typeof obj.endorsed_key_id !== 'string' || !isValidKeyId(obj.endorsed_key_id)) {
    return { ok: false, error: 'Invalid endorsed_key_id in ' + label };
  }
  if (obj.issuer_key_id === obj.endorsed_key_id) {
    return { ok: false, error: 'Self-endorsement disallowed in ' + label };
  }
  if (typeof obj.endorsed_spki_pem !== 'string' || obj.endorsed_spki_pem.length === 0 || obj.endorsed_spki_pem.length > 8192) {
    return { ok: false, error: 'Invalid endorsed_spki_pem in ' + label };
  }
  if (typeof obj.endorsed_spki_sha256 !== 'string' || !SHA256_HEX_RE.test(obj.endorsed_spki_sha256)) {
    return { ok: false, error: 'Invalid endorsed_spki_sha256 in ' + label };
  }
  if (typeof obj.notBeforeVersion !== 'string' || !parseSemver(obj.notBeforeVersion)) {
    return { ok: false, error: 'Invalid notBeforeVersion in ' + label };
  }
  if (obj.notAfterVersion !== null && (typeof obj.notAfterVersion !== 'string' || !parseSemver(obj.notAfterVersion))) {
    return { ok: false, error: 'Invalid notAfterVersion in ' + label };
  }
  const nb = parseSemver(obj.notBeforeVersion)!;
  const na = obj.notAfterVersion !== null ? parseSemver(obj.notAfterVersion as string)! : null;
  if (na && !semverLte(nb, na)) {
    return { ok: false, error: label + ' has notBeforeVersion > notAfterVersion' };
  }
  const sigBytes = parseStrictBase64(obj.signature, MLDSA65_SIGNATURE_BYTES);
  if (!sigBytes) {
    return { ok: false, error: 'Invalid base64 signature in ' + label };
  }
  let fp: ReturnType<typeof computeSpkiFingerprint>;
  try {
    fp = computeSpkiFingerprint(obj.endorsed_spki_pem);
  } catch (err) {
    return { ok: false, error: 'Invalid ML-DSA-65 SPKI in ' + label + ': ' + (err instanceof Error ? err.message : String(err)) };
  }
  if (fp.sha256 !== obj.endorsed_spki_sha256) {
    return { ok: false, error: 'endorsed_spki_sha256 mismatch in ' + label };
  }
  return {
    ok: true,
    decoded: {
      endorsement: {
        version: MLDSA65_SIG_VERSION,
        algorithm: MLDSA65_ALGORITHM,
        issuer_key_id: obj.issuer_key_id,
        endorsed_key_id: obj.endorsed_key_id,
        endorsed_spki_pem: obj.endorsed_spki_pem,
        endorsed_spki_sha256: obj.endorsed_spki_sha256,
        notBeforeVersion: obj.notBeforeVersion,
        notAfterVersion: obj.notAfterVersion as string | null,
        signature: obj.signature as string,
      },
      publicKey: fp.publicKey,
      spkiDer: fp.spkiDer,
      sigBytes,
    },
  };
}

export function signReleaseManifest(params: {
  tag: string;
  rawSha256Sums: Buffer | Uint8Array;
  privateKeyPem: string;
  keyId?: string;
  additionalSigners?: ReadonlyArray<{ privateKeyPem: string; keyId?: string }>;
  keyEndorsements?: ReadonlyArray<ReleaseMlDsa65KeyEndorsement>;
}): ReleaseMlDsa65SignatureEnvelope {
  if (!isValidReleaseTag(params.tag)) {
    throw new Error(`Invalid release tag: ${JSON.stringify(params.tag)}`);
  }
  const sumsBuf = toBuffer(params.rawSha256Sums);
  const parsedSums = parseSha256Sums(sumsBuf);
  if (!parsedSums.ok) {
    throw new Error(`Refusing to sign invalid SHA256SUMS: ${parsedSums.error}`);
  }

  const primary = derivePublicKeyFromPrivate(params.privateKeyPem);
  const primaryKeyId = params.keyId ?? primary.defaultKeyId;
  if (!isValidKeyId(primaryKeyId)) {
    throw new Error(`Invalid key_id: ${JSON.stringify(primaryKeyId)}`);
  }

  const payload = buildSigningPayload(params.tag, primaryKeyId, sumsBuf);
  const sigBuf = sign(null, payload, primary.privateKey);
  if (sigBuf.length !== MLDSA65_SIGNATURE_BYTES) {
    throw new Error(`Unexpected ML-DSA-65 signature length: ${sigBuf.length}`);
  }
  const sumsHex = createHash('sha256').update(sumsBuf).digest('hex');

  const envelope: ReleaseMlDsa65SignatureEnvelope = {
    version: MLDSA65_SIG_VERSION,
    algorithm: MLDSA65_ALGORITHM,
    key_id: primaryKeyId,
    tag: params.tag,
    sha256sums_sha256: sumsHex,
    signature: sigBuf.toString('base64'),
  };

  if (params.additionalSigners && params.additionalSigners.length > 0) {
    if (params.additionalSigners.length > MAX_MULTI_SIGNATURES) {
      throw new Error(`Too many additional signers (max ${MAX_MULTI_SIGNATURES})`);
    }
    const seen = new Set<string>([primaryKeyId]);
    const extras: ReleaseMlDsa65SignatureEntry[] = [];
    for (const extra of params.additionalSigners) {
      const derived = derivePublicKeyFromPrivate(extra.privateKeyPem);
      const id = extra.keyId ?? derived.defaultKeyId;
      if (!isValidKeyId(id)) throw new Error(`Invalid additional key_id: ${JSON.stringify(id)}`);
      if (seen.has(id)) throw new Error(`Duplicate signer key_id: ${id}`);
      seen.add(id);
      const extraPayload = buildSigningPayload(params.tag, id, sumsBuf);
      const extraSig = sign(null, extraPayload, derived.privateKey);
      if (extraSig.length !== MLDSA65_SIGNATURE_BYTES) {
        throw new Error(`Unexpected additional ML-DSA-65 signature length: ${extraSig.length}`);
      }
      extras.push({
        key_id: id,
        algorithm: MLDSA65_ALGORITHM,
        signature: extraSig.toString('base64'),
      });
    }
    envelope.signatures = extras;
  }

  if (params.keyEndorsements && params.keyEndorsements.length > 0) {
    if (params.keyEndorsements.length > MAX_KEY_ENDORSEMENTS) {
      throw new Error('Too many key endorsements (max ' + MAX_KEY_ENDORSEMENTS + ')');
    }
    const seenEndorsed = new Set<string>();
    const validated: ReleaseMlDsa65KeyEndorsement[] = [];
    for (let i = 0; i < params.keyEndorsements.length; i++) {
      const parsed = parseKeyEndorsement(params.keyEndorsements[i], 'key_endorsements[' + i + ']');
      if (!parsed.ok) throw new Error(parsed.error);
      if (seenEndorsed.has(parsed.decoded.endorsement.endorsed_key_id)) {
        throw new Error('Duplicate endorsed_key_id in key_endorsements: ' + parsed.decoded.endorsement.endorsed_key_id);
      }
      seenEndorsed.add(parsed.decoded.endorsement.endorsed_key_id);
      validated.push(parsed.decoded.endorsement);
    }
    envelope.key_endorsements = validated;
  }

  return envelope;
}

export function parseSignatureEnvelope(raw: Buffer | Uint8Array):
  | {
      ok: true;
      envelope: ReleaseMlDsa65SignatureEnvelope;
      decodedSignatures: Array<{ keyId: string; sigBytes: Buffer }>;
      decodedEndorsements: DecodedEndorsement[];
    }
  | { ok: false; error: string } {
  const buf = toBuffer(raw);
  if (buf.length === 0) return { ok: false, error: 'Signature file is empty' };
  if (buf.length > MAX_SIG_BYTES) {
    return { ok: false, error: `Signature file exceeds ${MAX_SIG_BYTES} bytes` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    return { ok: false, error: `Malformed signature JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Signature envelope must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(k)) {
      return { ok: false, error: `Unexpected field in signature envelope: ${k}` };
    }
  }
  if (obj.version !== MLDSA65_SIG_VERSION) {
    return { ok: false, error: `Unsupported signature envelope version: ${String(obj.version)}` };
  }
  if (obj.algorithm !== MLDSA65_ALGORITHM) {
    return { ok: false, error: `Unsupported signature algorithm: ${String(obj.algorithm)}` };
  }
  if (typeof obj.key_id !== 'string' || !isValidKeyId(obj.key_id)) {
    return { ok: false, error: 'Invalid key_id in signature envelope' };
  }
  if (typeof obj.tag !== 'string' || !isValidReleaseTag(obj.tag)) {
    return { ok: false, error: 'Invalid tag in signature envelope' };
  }
  if (typeof obj.sha256sums_sha256 !== 'string' || !SHA256_HEX_RE.test(obj.sha256sums_sha256)) {
    return { ok: false, error: 'Invalid sha256sums_sha256 in signature envelope' };
  }
  const primarySigBytes = parseStrictBase64(obj.signature, MLDSA65_SIGNATURE_BYTES);
  if (!primarySigBytes) {
    return { ok: false, error: `Invalid base64 ML-DSA-65 signature (must decode to ${MLDSA65_SIGNATURE_BYTES} bytes)` };
  }

  const decodedSignatures: Array<{ keyId: string; sigBytes: Buffer }> = [
    { keyId: obj.key_id, sigBytes: primarySigBytes },
  ];
  const seenKeys = new Set<string>([obj.key_id]);
  let validatedExtras: ReleaseMlDsa65SignatureEntry[] | undefined;

  if (obj.signatures !== undefined) {
    if (!Array.isArray(obj.signatures) || obj.signatures.length === 0 || obj.signatures.length > MAX_MULTI_SIGNATURES) {
      return { ok: false, error: `Signature envelope signatures array must have 1..${MAX_MULTI_SIGNATURES} entries` };
    }
    validatedExtras = [];
    for (let i = 0; i < obj.signatures.length; i++) {
      const item = obj.signatures[i];
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return { ok: false, error: `Malformed signatures[${i}] entry` };
      }
      const entryObj = item as Record<string, unknown>;
      for (const k of Object.keys(entryObj)) {
        if (!ALLOWED_SUB_SIG_KEYS.has(k)) {
          return { ok: false, error: `Unexpected field in signatures[${i}]: ${k}` };
        }
      }
      if (entryObj.algorithm !== MLDSA65_ALGORITHM) {
        return { ok: false, error: `Unsupported algorithm in signatures[${i}]` };
      }
      if (typeof entryObj.key_id !== 'string' || !isValidKeyId(entryObj.key_id)) {
        return { ok: false, error: `Invalid key_id in signatures[${i}]` };
      }
      if (seenKeys.has(entryObj.key_id)) {
        return { ok: false, error: `Duplicate key_id in signature envelope: ${entryObj.key_id}` };
      }
      const sigBytes = parseStrictBase64(entryObj.signature, MLDSA65_SIGNATURE_BYTES);
      if (!sigBytes) {
        return { ok: false, error: `Invalid base64 signature in signatures[${i}]` };
      }
      seenKeys.add(entryObj.key_id);
      decodedSignatures.push({ keyId: entryObj.key_id, sigBytes });
      validatedExtras.push({
        key_id: entryObj.key_id,
        algorithm: MLDSA65_ALGORITHM,
        signature: entryObj.signature as string,
      });
    }
  }

  const decodedEndorsements: DecodedEndorsement[] = [];
  let validatedEndorsements: ReleaseMlDsa65KeyEndorsement[] | undefined;

  if (obj.key_endorsements !== undefined) {
    if (!Array.isArray(obj.key_endorsements) || obj.key_endorsements.length === 0 || obj.key_endorsements.length > MAX_KEY_ENDORSEMENTS) {
      return { ok: false, error: 'Signature envelope key_endorsements array must have 1..' + MAX_KEY_ENDORSEMENTS + ' entries' };
    }
    const seenEndorsed = new Set<string>();
    validatedEndorsements = [];
    for (let i = 0; i < obj.key_endorsements.length; i++) {
      const parsedEndorsement = parseKeyEndorsement(obj.key_endorsements[i], 'key_endorsements[' + i + ']');
      if (!parsedEndorsement.ok) return { ok: false, error: parsedEndorsement.error };
      if (seenEndorsed.has(parsedEndorsement.decoded.endorsement.endorsed_key_id)) {
        return {
          ok: false,
          error: 'Duplicate endorsed_key_id in key_endorsements: ' + parsedEndorsement.decoded.endorsement.endorsed_key_id,
        };
      }
      seenEndorsed.add(parsedEndorsement.decoded.endorsement.endorsed_key_id);
      decodedEndorsements.push(parsedEndorsement.decoded);
      validatedEndorsements.push(parsedEndorsement.decoded.endorsement);
    }
  }

  const envelope: ReleaseMlDsa65SignatureEnvelope = {
    version: MLDSA65_SIG_VERSION,
    algorithm: MLDSA65_ALGORITHM,
    key_id: obj.key_id,
    tag: obj.tag,
    sha256sums_sha256: obj.sha256sums_sha256,
    signature: obj.signature as string,
    ...(validatedExtras ? { signatures: validatedExtras } : {}),
    ...(validatedEndorsements ? { key_endorsements: validatedEndorsements } : {}),
  };

  return { ok: true, envelope, decodedSignatures, decodedEndorsements };
}

export function versionInKeyRange(version: string, key: ReleaseMlDsa65Key): boolean {
  const v = parseSemver(version);
  if (!v) return false;
  if (key.notBeforeVersion !== null) {
    const nb = parseSemver(key.notBeforeVersion);
    if (!nb || semverGt(nb, v)) return false;
  }
  if (key.notAfterVersion !== null) {
    const na = parseSemver(key.notAfterVersion);
    if (!na || semverGt(v, na)) return false;
  }
  return true;
}

function endorsementWithinIssuerBounds(
  endorsementNotBefore: string,
  issuer: { notBeforeVersion: string | null; notAfterVersion: string | null },
): boolean {
  const eNb = parseSemver(endorsementNotBefore);
  if (!eNb) return false;
  if (issuer.notBeforeVersion !== null) {
    const iNb = parseSemver(issuer.notBeforeVersion);
    if (!iNb || semverGt(iNb, eNb)) return false;
  }
  if (issuer.notAfterVersion !== null) {
    const iNa = parseSemver(issuer.notAfterVersion);
    if (!iNa || semverGt(eNb, iNa)) return false;
  }
  return true;
}

export function validateKeyringConfig(keyring: ReleaseMlDsa65KeyringConfig): string | null {
  if (keyring.keys.length > 0 && keyring.enforcedFromVersion === null) {
    return 'Pinned ML-DSA-65 keyring with one or more keys must set enforcedFromVersion (cannot be null)';
  }
  if (keyring.enforcedFromVersion !== null && !parseSemver(keyring.enforcedFromVersion)) {
    return 'Invalid enforcedFromVersion in keyring: ' + keyring.enforcedFromVersion;
  }
  const keyMap = new Map<string, { key: ReleaseMlDsa65Key; fp: ReturnType<typeof computeSpkiFingerprint> }>();
  const spkiOwners = new Map<string, string>();
  for (const key of keyring.keys) {
    if (!isValidKeyId(key.key_id)) return 'Invalid key_id in keyring: ' + key.key_id;
    if (keyMap.has(key.key_id)) return 'Duplicate key_id in keyring: ' + key.key_id;
    if (key.algorithm !== MLDSA65_ALGORITHM) return 'Unsupported algorithm in keyring for ' + key.key_id;
    if (key.status !== 'active' && key.status !== 'retiring' && key.status !== 'revoked') {
      return 'Invalid status in keyring for ' + key.key_id;
    }
    const nb = key.notBeforeVersion !== null ? parseSemver(key.notBeforeVersion) : null;
    if (key.notBeforeVersion !== null && !nb) return 'Invalid notBeforeVersion for ' + key.key_id;
    const na = key.notAfterVersion !== null ? parseSemver(key.notAfterVersion) : null;
    if (key.notAfterVersion !== null && !na) return 'Invalid notAfterVersion for ' + key.key_id;
    if (nb && na && !semverLte(nb, na)) {
      return 'Key ' + key.key_id + ' has notBeforeVersion > notAfterVersion';
    }
    let fp: ReturnType<typeof computeSpkiFingerprint>;
    try {
      fp = computeSpkiFingerprint(key.spkiPem);
    } catch (err) {
      return 'Invalid SPKI public key for ' + key.key_id + ': ' + (err instanceof Error ? err.message : String(err));
    }
    const existingOwner = spkiOwners.get(fp.sha256);
    if (existingOwner) {
      return 'Duplicate SPKI public key fingerprint across keyring entries: ' + existingOwner + ' and ' + key.key_id;
    }
    spkiOwners.set(fp.sha256, key.key_id);
    keyMap.set(key.key_id, { key, fp });
  }

  if (keyring.endorsements !== undefined) {
    if (!Array.isArray(keyring.endorsements) || keyring.endorsements.length > MAX_KEY_ENDORSEMENTS) {
      return 'Keyring endorsements must be an array of at most ' + MAX_KEY_ENDORSEMENTS + ' entries';
    }
    const seenEndorsed = new Set<string>();
    for (let i = 0; i < keyring.endorsements.length; i++) {
      const parsed = parseKeyEndorsement(keyring.endorsements[i], 'keyring.endorsements[' + i + ']');
      if (!parsed.ok) return parsed.error;
      const { endorsement, spkiDer, sigBytes } = parsed.decoded;
      if (seenEndorsed.has(endorsement.endorsed_key_id)) {
        return 'Duplicate endorsed_key_id in keyring.endorsements: ' + endorsement.endorsed_key_id;
      }
      seenEndorsed.add(endorsement.endorsed_key_id);
      const issuerEntry = keyMap.get(endorsement.issuer_key_id);
      if (!issuerEntry) return 'Keyring endorsement issuer ' + endorsement.issuer_key_id + ' is not in keyring.keys';
      if (issuerEntry.key.status === 'revoked') {
        return 'Keyring endorsement issuer ' + endorsement.issuer_key_id + ' is revoked (remove endorsement when revoking)';
      }
      const endorsedEntry = keyMap.get(endorsement.endorsed_key_id);
      if (!endorsedEntry) return 'Keyring endorsement target ' + endorsement.endorsed_key_id + ' is not in keyring.keys';
      if (endorsedEntry.key.status === 'revoked') {
        return 'Keyring endorsement target ' + endorsement.endorsed_key_id + ' is revoked (remove endorsement when revoking)';
      }
      if (endorsedEntry.fp.sha256 !== endorsement.endorsed_spki_sha256) {
        return 'Keyring endorsement SPKI does not match pinned key ' + endorsement.endorsed_key_id;
      }
      if (!endorsementWithinIssuerBounds(endorsement.notBeforeVersion, issuerEntry.key)) {
        return 'Keyring endorsement for ' + endorsement.endorsed_key_id + ' starts outside issuer ' + endorsement.issuer_key_id + ' version bounds';
      }
      const payload = buildKeyEndorsementPayload({
        issuerKeyId: endorsement.issuer_key_id,
        endorsedKeyId: endorsement.endorsed_key_id,
        endorsedSpkiDer: spkiDer,
        notBeforeVersion: endorsement.notBeforeVersion,
        notAfterVersion: endorsement.notAfterVersion,
      });
      if (!verify(null, payload, issuerEntry.fp.publicKey, sigBytes)) {
        return 'Keyring endorsement signature failed verification (' + endorsement.issuer_key_id + ' -> ' + endorsement.endorsed_key_id + ')';
      }
    }
  }
  return null;
}

/**
 * Determine whether offline ML-DSA-65 signature verification is mandatory for `version`.
 * Decision is driven solely by pinned client trust state, never by whether the server
 * chose to include a `.sig` asset (preventing asset-stripping downgrade attacks).
 */
export function isSignatureRequiredForVersion(
  version: string,
  keyring: ReleaseMlDsa65KeyringConfig = {
    enforcedFromVersion: MLDSA65_ENFORCED_FROM_VERSION,
    keys: RELEASE_MLDSA65_KEYRING,
    endorsements: RELEASE_MLDSA65_ENDORSEMENTS,
  },
): boolean {
  if (keyring.keys.length === 0 && keyring.enforcedFromVersion === null) {
    return false;
  }
  const v = parseSemver(version);
  if (!v) return true;
  if (keyring.enforcedFromVersion === null) {
    // Defensive fail-closed: once any key is present in the keyring, revoking
    // the last active key can never silently revert to unsigned fallback.
    return true;
  }
  const floor = parseSemver(keyring.enforcedFromVersion);
  if (!floor) return true;
  return !semverGt(floor, v);
}

interface TrustedKeyState {
  key_id: string;
  publicKey: KeyObject;
  spkiSha256: string;
  notBeforeVersion: string | null;
  notAfterVersion: string | null;
  /** Only pinned status==='active' keys (and successors transitively endorsed by them) may authorize unpinned successors. */
  canAnchorEndorsement: boolean;
  depth: number;
}

/**
 * Offline verification of `SHA256SUMS` + `SHA256SUMS.mldsa65.sig` bound to `expectedTag`.
 */
export function verifyReleaseManifestSignature(params: {
  expectedTag: string;
  rawSha256Sums: Buffer | Uint8Array;
  rawSignature: Buffer | Uint8Array;
  keyring?: ReleaseMlDsa65KeyringConfig;
}): PqVerifyResult {
  const keyring: ReleaseMlDsa65KeyringConfig = params.keyring ?? {
    enforcedFromVersion: MLDSA65_ENFORCED_FROM_VERSION,
    keys: RELEASE_MLDSA65_KEYRING,
    endorsements: RELEASE_MLDSA65_ENDORSEMENTS,
  };
  if (!isValidReleaseTag(params.expectedTag)) {
    return { ok: false, reason: 'pq_signature_invalid', error: 'Invalid expected release tag: ' + params.expectedTag };
  }
  const keyringErr = validateKeyringConfig(keyring);
  if (keyringErr) {
    return { ok: false, reason: 'pq_signature_invalid', error: keyringErr };
  }

  const parsedEnv = parseSignatureEnvelope(params.rawSignature);
  if (!parsedEnv.ok) {
    return { ok: false, reason: 'pq_signature_invalid', error: parsedEnv.error };
  }
  const { envelope, decodedSignatures, decodedEndorsements } = parsedEnv;

  if (envelope.tag !== params.expectedTag) {
    return {
      ok: false,
      reason: 'pq_signature_tag_mismatch',
      error: 'Signed release tag ' + envelope.tag + ' does not match requested tag ' + params.expectedTag,
    };
  }

  const sumsBuf = toBuffer(params.rawSha256Sums);
  const actualSumsSha = createHash('sha256').update(sumsBuf).digest('hex');
  if (envelope.sha256sums_sha256 !== actualSumsSha) {
    return {
      ok: false,
      reason: 'pq_signature_invalid',
      error: 'SHA256SUMS digest does not match sha256sums_sha256 in signature envelope',
    };
  }

  const parsedSums = parseSha256Sums(sumsBuf);
  if (!parsedSums.ok) {
    return { ok: false, reason: 'pq_signature_invalid', error: parsedSums.error };
  }

  const targetVersion = params.expectedTag.replace(/^v/, '');
  const revokedKeyIds = new Set<string>();
  const revokedSpkiShas = new Set<string>();
  const loadedKeys: Array<{ key: ReleaseMlDsa65Key; fp: ReturnType<typeof computeSpkiFingerprint> }> = [];

  for (const key of keyring.keys) {
    let fp: ReturnType<typeof computeSpkiFingerprint>;
    try {
      fp = computeSpkiFingerprint(key.spkiPem);
    } catch (err) {
      return {
        ok: false,
        reason: 'pq_signature_invalid',
        error: 'Pinned public key ' + key.key_id + ' could not be loaded: ' + (err instanceof Error ? err.message : String(err)),
      };
    }
    loadedKeys.push({ key, fp });
    if (key.status === 'revoked') {
      revokedKeyIds.add(key.key_id);
      revokedSpkiShas.add(fp.sha256);
    }
  }

  const trustedKeys = new Map<string, TrustedKeyState>();
  for (const { key, fp } of loadedKeys) {
    if (key.status === 'revoked' || revokedSpkiShas.has(fp.sha256)) {
      revokedKeyIds.add(key.key_id);
      continue;
    }
    trustedKeys.set(key.key_id, {
      key_id: key.key_id,
      publicKey: fp.publicKey,
      spkiSha256: fp.sha256,
      notBeforeVersion: key.notBeforeVersion,
      notAfterVersion: key.notAfterVersion,
      canAnchorEndorsement: key.status === 'active',
      depth: 0,
    });
  }

  let sawRevoked = false;
  let sawOutOfRange = false;

  if (decodedEndorsements.length > 0) {
    const resolved = new Set<number>();
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < decodedEndorsements.length; i++) {
        if (resolved.has(i)) continue;
        const item = decodedEndorsements[i]!;
        const e = item.endorsement;
        if (revokedKeyIds.has(e.issuer_key_id) || revokedKeyIds.has(e.endorsed_key_id) || revokedSpkiShas.has(e.endorsed_spki_sha256)) {
          sawRevoked = true;
          resolved.add(i);
          continue;
        }
        const existingEndorsed = trustedKeys.get(e.endorsed_key_id);
        if (existingEndorsed) {
          if (existingEndorsed.spkiSha256 !== e.endorsed_spki_sha256) {
            return {
              ok: false,
              reason: 'pq_signature_invalid',
              error: 'Key endorsement SPKI for ' + e.endorsed_key_id + ' conflicts with pinned keyring',
            };
          }
          resolved.add(i);
          continue;
        }
        const issuer = trustedKeys.get(e.issuer_key_id);
        if (!issuer || !issuer.canAnchorEndorsement || issuer.depth >= MAX_KEY_ENDORSEMENTS) continue;
        if (!endorsementWithinIssuerBounds(e.notBeforeVersion, issuer)) {
          sawOutOfRange = true;
          resolved.add(i);
          continue;
        }
        const endorsementPayload = buildKeyEndorsementPayload({
          issuerKeyId: e.issuer_key_id,
          endorsedKeyId: e.endorsed_key_id,
          endorsedSpkiDer: item.spkiDer,
          notBeforeVersion: e.notBeforeVersion,
          notAfterVersion: e.notAfterVersion,
        });
        let endorsementValid = false;
        try {
          endorsementValid = verify(null, endorsementPayload, issuer.publicKey, item.sigBytes);
        } catch (err) {
          return {
            ok: false,
            reason: 'pq_signature_invalid',
            error: 'ML-DSA-65 endorsement verification error for ' + e.issuer_key_id + ': ' + (err instanceof Error ? err.message : String(err)),
          };
        }
        if (!endorsementValid) {
          return {
            ok: false,
            reason: 'pq_signature_invalid',
            error: 'ML-DSA-65 key endorsement signature failed verification (' + e.issuer_key_id + ' -> ' + e.endorsed_key_id + ')',
          };
        }
        trustedKeys.set(e.endorsed_key_id, {
          key_id: e.endorsed_key_id,
          publicKey: item.publicKey,
          spkiSha256: e.endorsed_spki_sha256,
          notBeforeVersion: e.notBeforeVersion,
          notAfterVersion: e.notAfterVersion,
          canAnchorEndorsement: true,
          depth: issuer.depth + 1,
        });
        resolved.add(i);
        progressed = true;
      }
    }
  }

  let verifiedKeyId: string | null = null;

  for (const candidate of decodedSignatures) {
    if (revokedKeyIds.has(candidate.keyId)) {
      sawRevoked = true;
      continue;
    }
    const key = trustedKeys.get(candidate.keyId);
    if (!key) continue;
    if (
      !versionInKeyRange(targetVersion, {
        key_id: key.key_id,
        algorithm: MLDSA65_ALGORITHM,
        spkiPem: '',
        status: 'active',
        notBeforeVersion: key.notBeforeVersion,
        notAfterVersion: key.notAfterVersion,
      })
    ) {
      sawOutOfRange = true;
      continue;
    }

    const payload = buildSigningPayload(params.expectedTag, candidate.keyId, sumsBuf);
    let valid = false;
    try {
      valid = verify(null, payload, key.publicKey, candidate.sigBytes);
    } catch (err) {
      return {
        ok: false,
        reason: 'pq_signature_invalid',
        error: 'ML-DSA-65 verification error for ' + key.key_id + ': ' + (err instanceof Error ? err.message : String(err)),
      };
    }
    if (!valid) {
      return {
        ok: false,
        reason: 'pq_signature_invalid',
        error: 'ML-DSA-65 signature verification failed for key ' + key.key_id,
      };
    }
    if (verifiedKeyId === null) {
      verifiedKeyId = key.key_id;
    }
  }

  if (verifiedKeyId !== null) {
    return { ok: true, keyId: verifiedKeyId, tag: params.expectedTag, manifest: parsedSums.entries };
  }
  if (sawRevoked) {
    return {
      ok: false,
      reason: 'pq_key_revoked',
      error: 'Release signing key ' + envelope.key_id + ' has been revoked',
    };
  }
  if (sawOutOfRange) {
    return {
      ok: false,
      reason: 'pq_signature_invalid',
      error: 'Release signing key ' + envelope.key_id + ' is not valid for version ' + targetVersion,
    };
  }
  return {
    ok: false,
    reason: 'pq_key_unknown',
    error: 'Release signing key ' + envelope.key_id + ' is not in the pinned keyring',
  };
}

export function verifyAssetDigestAgainstManifest(
  manifest: ReadonlyMap<string, string>,
  assetName: string,
  actualDigest: string,
): { ok: true } | { ok: false; reason: 'pq_digest_mismatch'; error: string } {
  if (!SHA256_HEX_RE.test(actualDigest)) {
    return { ok: false, reason: 'pq_digest_mismatch', error: `Invalid computed digest for ${assetName}` };
  }
  const expected = manifest.get(assetName);
  if (!expected) {
    return {
      ok: false,
      reason: 'pq_digest_mismatch',
      error: `Asset ${assetName} is missing from the signed SHA256SUMS manifest`,
    };
  }
  if (expected !== actualDigest) {
    return {
      ok: false,
      reason: 'pq_digest_mismatch',
      error: `SHA-256 of ${assetName} does not match the signed SHA256SUMS manifest`,
    };
  }
  return { ok: true };
}
