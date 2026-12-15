/**
 * End-to-end encryption (e2ee_v1: X25519 + HKDF-SHA256 + AES-256-GCM bound to
 * pinned Ed25519 peer identities and canonical routing AAD) for GBrain Agent
 * Relay v2 Peer Mailbox.
 *
 * Strictly engine-free; uses ONLY node:crypto and allowlisted timing-safe.ts.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { safeHexEqual } from '../core/timing-safe.ts';
import type { RelayV2E2eeV1Envelope } from './types.ts';

export const RELAY_V2_E2EE_VERSION = 'e2ee_v1' as const;
export const RELAY_V2_E2EE_ALG = 'x25519-hkdf-sha256-aes256gcm' as const;
export const RELAY_V2_E2EE_EPH_DOMAIN = 'gbrain-relay-mailbox-e2ee-v1-eph' as const;
export const RELAY_V2_E2EE_AAD_DOMAIN = 'gbrain-relay-mailbox-e2ee-v1-aad' as const;
export const RELAY_V2_E2EE_CEK_INFO = 'gbrain-relay-mailbox-e2ee-v1-cek' as const;
export const RELAY_V2_E2EE_KEYBIND_DOMAIN = 'gbrain-relay-mailbox-e2ee-v1-keybind' as const;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const B64URL_32B_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64B_RE = /^[A-Za-z0-9_-]{86}$/;
const B64URL_12B_RE = /^[A-Za-z0-9_-]{16}$/;
const B64URL_ANY_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;

const E2EE_ENVELOPE_KEYS = new Set([
  'version',
  'alg',
  'sender_ed25519_pubkey',
  'recipient_x25519_pubkey',
  'ephemeral_x25519_pubkey',
  'ephemeral_sig_ed25519',
  'nonce',
  'ciphertext',
  'aad_sha256',
]);

function decodeStrictB64Url(encoded: string, expectedLen?: number): Buffer | null {
  if (typeof encoded !== 'string' || encoded.length === 0 || !B64URL_ANY_RE.test(encoded)) return null;
  const raw = Buffer.from(encoded, 'base64url');
  if (expectedLen !== undefined && raw.length !== expectedLen) return null;
  if (raw.toString('base64url') !== encoded) return null;
  return raw;
}

export function decodeRelayV2X25519PublicKeyDer(publicKeyB64Url: string): Buffer | null {
  if (!B64URL_32B_RE.test(publicKeyB64Url)) return null;
  const raw = decodeStrictB64Url(publicKeyB64Url, 32);
  if (!raw) return null;
  return Buffer.concat([X25519_SPKI_PREFIX, raw]);
}

function decodeEd25519SpkiDer(publicKeyB64Url: string): Buffer | null {
  if (!B64URL_32B_RE.test(publicKeyB64Url)) return null;
  const raw = decodeStrictB64Url(publicKeyB64Url, 32);
  if (!raw) return null;
  return Buffer.concat([ED25519_SPKI_PREFIX, raw]);
}

export function generateRelayV2X25519Keypair(): {
  publicKeyB64Url: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  return {
    publicKeyB64Url: rawPub.toString('base64url'),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
  };
}

export function signRelayV2X25519KeyBinding(opts: {
  principalId: string;
  x25519PubkeyB64Url: string;
  ed25519PrivateKeyPem: string;
}): string {
  if (!decodeRelayV2X25519PublicKeyDer(opts.x25519PubkeyB64Url)) {
    throw new Error('x25519PubkeyB64Url must be a 43-character base64url raw 32-byte X25519 public key');
  }
  const msg = [RELAY_V2_E2EE_KEYBIND_DOMAIN, opts.principalId, opts.x25519PubkeyB64Url].join('\n');
  return cryptoSign(null, Buffer.from(msg, 'utf8'), opts.ed25519PrivateKeyPem).toString('base64url');
}

export function verifyRelayV2X25519KeyBinding(opts: {
  principalId: string;
  x25519PubkeyB64Url: string;
  ed25519PubkeyB64Url: string;
  signatureB64Url: string;
}): boolean {
  const edSpki = decodeEd25519SpkiDer(opts.ed25519PubkeyB64Url);
  const sig = decodeStrictB64Url(opts.signatureB64Url, 64);
  if (!edSpki || !sig || !decodeRelayV2X25519PublicKeyDer(opts.x25519PubkeyB64Url)) return false;
  const msg = [RELAY_V2_E2EE_KEYBIND_DOMAIN, opts.principalId, opts.x25519PubkeyB64Url].join('\n');
  try {
    const pub = createPublicKey({ key: edSpki, format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(msg, 'utf8'), pub, sig);
  } catch { // silent-read-ok: malformed key material fails closed
    return false;
  }
}

export interface MailboxE2eeContextFields {
  threadId: string;
  messageId: string;
  fromPrincipalId: string;
  toPrincipalId: string;
  senderEd25519PubkeyB64Url: string;
  recipientX25519PubkeyB64Url: string;
  ephemeralX25519PubkeyB64Url: string;
}

export function buildMailboxE2eeEphSigInput(ctx: MailboxE2eeContextFields): Buffer {
  return Buffer.from(
    [
      RELAY_V2_E2EE_EPH_DOMAIN,
      ctx.threadId,
      ctx.messageId,
      ctx.fromPrincipalId,
      ctx.toPrincipalId,
      ctx.senderEd25519PubkeyB64Url,
      ctx.recipientX25519PubkeyB64Url,
      ctx.ephemeralX25519PubkeyB64Url,
    ].join('\n'),
    'utf8',
  );
}

export function buildMailboxE2eeAadBytes(ctx: MailboxE2eeContextFields): Buffer {
  return Buffer.from(
    [
      RELAY_V2_E2EE_AAD_DOMAIN,
      ctx.threadId,
      ctx.messageId,
      ctx.fromPrincipalId,
      ctx.toPrincipalId,
      ctx.senderEd25519PubkeyB64Url,
      ctx.recipientX25519PubkeyB64Url,
      ctx.ephemeralX25519PubkeyB64Url,
    ].join('\n'),
    'utf8',
  );
}

function isAllZero(buf: Buffer): boolean {
  let acc = 0;
  for (let i = 0; i < buf.length; i++) acc |= buf[i]!;
  return acc === 0;
}

export interface EncryptMailboxE2eeV1Opts {
  threadId: string;
  messageId: string;
  fromPrincipalId: string;
  toPrincipalId: string;
  senderEd25519PrivateKeyPem: string;
  senderEd25519PubkeyB64Url: string;
  recipientX25519PubkeyB64Url: string;
  plaintext: Record<string, unknown>;
  /** Optional deterministic ephemeral private key PEM (for test vectors only). */
  ephemeralX25519PrivateKeyPem?: string;
  /** Optional deterministic 12-byte AES-GCM nonce (for test vectors only). */
  nonceBytes?: Buffer;
}

export function encryptMailboxE2eeV1(opts: EncryptMailboxE2eeV1Opts): RelayV2E2eeV1Envelope {
  const recipientSpki = decodeRelayV2X25519PublicKeyDer(opts.recipientX25519PubkeyB64Url);
  if (!recipientSpki) {
    throw new Error('recipientX25519PubkeyB64Url must be a 43-character base64url raw 32-byte X25519 public key');
  }
  if (!decodeEd25519SpkiDer(opts.senderEd25519PubkeyB64Url)) {
    throw new Error('senderEd25519PubkeyB64Url must be a 43-character base64url raw 32-byte Ed25519 public key');
  }

  let ephPrivKey;
  let ephPubB64Url: string;
  if (opts.ephemeralX25519PrivateKeyPem) {
    ephPrivKey = createPrivateKey(opts.ephemeralX25519PrivateKeyPem);
    const ephSpki = createPublicKey(ephPrivKey).export({ format: 'der', type: 'spki' }) as Buffer;
    ephPubB64Url = ephSpki.subarray(ephSpki.length - 32).toString('base64url');
  } else {
    const kp = generateKeyPairSync('x25519');
    ephPrivKey = kp.privateKey;
    const ephSpki = kp.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    ephPubB64Url = ephSpki.subarray(ephSpki.length - 32).toString('base64url');
  }

  const nonce = opts.nonceBytes ?? randomBytes(12);
  if (nonce.length !== 12) {
    throw new Error('AES-256-GCM nonce must be exactly 12 bytes');
  }

  const ctx: MailboxE2eeContextFields = {
    threadId: opts.threadId,
    messageId: opts.messageId,
    fromPrincipalId: opts.fromPrincipalId,
    toPrincipalId: opts.toPrincipalId,
    senderEd25519PubkeyB64Url: opts.senderEd25519PubkeyB64Url,
    recipientX25519PubkeyB64Url: opts.recipientX25519PubkeyB64Url,
    ephemeralX25519PubkeyB64Url: ephPubB64Url,
  };

  const ephSigInput = buildMailboxE2eeEphSigInput(ctx);
  const ephSig = cryptoSign(null, ephSigInput, opts.senderEd25519PrivateKeyPem).toString('base64url');
  const aadBuf = buildMailboxE2eeAadBytes(ctx);
  const aadShaBuf = createHash('sha256').update(aadBuf).digest();

  const recipientPubKey = createPublicKey({ key: recipientSpki, format: 'der', type: 'spki' });
  const sharedSecret = diffieHellman({ privateKey: ephPrivKey, publicKey: recipientPubKey });
  if (sharedSecret.length !== 32 || isAllZero(sharedSecret)) {
    throw new Error('Refusing weak or all-zero X25519 shared secret');
  }

  const cek = Buffer.from(
    hkdfSync('sha256', sharedSecret, aadShaBuf, Buffer.from(RELAY_V2_E2EE_CEK_INFO, 'utf8'), 32),
  );
  const cipher = createCipheriv('aes-256-gcm', cek, nonce, { authTagLength: 16 });
  cipher.setAAD(aadBuf);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(opts.plaintext), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    version: RELAY_V2_E2EE_VERSION,
    alg: RELAY_V2_E2EE_ALG,
    sender_ed25519_pubkey: opts.senderEd25519PubkeyB64Url,
    recipient_x25519_pubkey: opts.recipientX25519PubkeyB64Url,
    ephemeral_x25519_pubkey: ephPubB64Url,
    ephemeral_sig_ed25519: ephSig,
    nonce: nonce.toString('base64url'),
    ciphertext: Buffer.concat([ct, tag]).toString('base64url'),
    aad_sha256: aadShaBuf.toString('hex'),
  };
}

export type VerifyMailboxE2eeV1Result =
  | { ok: true; envelope: RelayV2E2eeV1Envelope }
  | { ok: false; reason: string };

/**
 * Verify e2ee_v1 envelope structure, closed key set, routing AAD hash, optional
 * pinned sender Ed25519 identity, and Ed25519 ephemeral-key signature WITHOUT
 * decrypting ciphertext (used by Relay v2 Core on ingress).
 */
export function verifyMailboxE2eeV1Envelope(opts: {
  envelope: unknown;
  threadId: string;
  messageId: string;
  fromPrincipalId: string;
  toPrincipalId: string;
  expectedSenderEd25519PubkeyB64Url?: string | null;
}): VerifyMailboxE2eeV1Result {
  if (!opts.envelope || typeof opts.envelope !== 'object' || Array.isArray(opts.envelope)) {
    return { ok: false, reason: 'envelope_not_object' };
  }
  const obj = opts.envelope as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== E2EE_ENVELOPE_KEYS.size || keys.some((k) => !E2EE_ENVELOPE_KEYS.has(k))) {
    return { ok: false, reason: 'invalid_envelope_keys' };
  }
  if (obj.version !== RELAY_V2_E2EE_VERSION) return { ok: false, reason: 'unsupported_e2ee_version' };
  if (obj.alg !== RELAY_V2_E2EE_ALG) return { ok: false, reason: 'unsupported_e2ee_alg' };

  const senderEd = typeof obj.sender_ed25519_pubkey === 'string' ? obj.sender_ed25519_pubkey : '';
  const recipX = typeof obj.recipient_x25519_pubkey === 'string' ? obj.recipient_x25519_pubkey : '';
  const ephX = typeof obj.ephemeral_x25519_pubkey === 'string' ? obj.ephemeral_x25519_pubkey : '';
  const ephSig = typeof obj.ephemeral_sig_ed25519 === 'string' ? obj.ephemeral_sig_ed25519 : '';
  const nonce = typeof obj.nonce === 'string' ? obj.nonce : '';
  const ct = typeof obj.ciphertext === 'string' ? obj.ciphertext : '';
  const aadSha = typeof obj.aad_sha256 === 'string' ? obj.aad_sha256 : '';

  const senderEdSpki = decodeEd25519SpkiDer(senderEd);
  if (!senderEdSpki) return { ok: false, reason: 'invalid_sender_ed25519_pubkey' };
  if (
    opts.expectedSenderEd25519PubkeyB64Url !== undefined &&
    opts.expectedSenderEd25519PubkeyB64Url !== null &&
    senderEd !== opts.expectedSenderEd25519PubkeyB64Url
  ) {
    return { ok: false, reason: 'sender_ed25519_pubkey_mismatch' };
  }
  if (!decodeRelayV2X25519PublicKeyDer(recipX)) return { ok: false, reason: 'invalid_recipient_x25519_pubkey' };
  if (!decodeRelayV2X25519PublicKeyDer(ephX)) return { ok: false, reason: 'invalid_ephemeral_x25519_pubkey' };
  const sigBytes = B64URL_64B_RE.test(ephSig) ? decodeStrictB64Url(ephSig, 64) : null;
  if (!sigBytes) return { ok: false, reason: 'invalid_ephemeral_sig_ed25519' };
  if (!B64URL_12B_RE.test(nonce) || !decodeStrictB64Url(nonce, 12)) return { ok: false, reason: 'invalid_nonce' };
  const ctRaw = decodeStrictB64Url(ct);
  if (!ctRaw || ctRaw.length < 16 || ctRaw.length > 200_000) return { ok: false, reason: 'invalid_ciphertext' };
  if (!SHA256_LOWER_HEX_RE.test(aadSha)) return { ok: false, reason: 'invalid_aad_sha256' };

  const ctx: MailboxE2eeContextFields = {
    threadId: opts.threadId,
    messageId: opts.messageId,
    fromPrincipalId: opts.fromPrincipalId,
    toPrincipalId: opts.toPrincipalId,
    senderEd25519PubkeyB64Url: senderEd,
    recipientX25519PubkeyB64Url: recipX,
    ephemeralX25519PubkeyB64Url: ephX,
  };
  const expectedAadSha = createHash('sha256').update(buildMailboxE2eeAadBytes(ctx)).digest('hex');
  if (!safeHexEqual(expectedAadSha, aadSha)) {
    return { ok: false, reason: 'aad_sha256_mismatch' };
  }

  let sigValid = false;
  try {
    const pubKey = createPublicKey({ key: senderEdSpki, format: 'der', type: 'spki' });
    sigValid = cryptoVerify(null, buildMailboxE2eeEphSigInput(ctx), pubKey, sigBytes);
  } catch { // silent-read-ok: invalid key/sig fails closed
    sigValid = false;
  }
  if (!sigValid) return { ok: false, reason: 'ephemeral_signature_invalid' };

  return {
    ok: true,
    envelope: {
      version: RELAY_V2_E2EE_VERSION,
      alg: RELAY_V2_E2EE_ALG,
      sender_ed25519_pubkey: senderEd,
      recipient_x25519_pubkey: recipX,
      ephemeral_x25519_pubkey: ephX,
      ephemeral_sig_ed25519: ephSig,
      nonce,
      ciphertext: ct,
      aad_sha256: aadSha,
    },
  };
}

export interface DecryptMailboxE2eeV1Opts {
  envelope: unknown;
  threadId: string;
  messageId: string;
  fromPrincipalId: string;
  toPrincipalId: string;
  pinnedSenderEd25519PubkeyB64Url: string;
  recipientX25519PrivateKeyPem: string;
  recipientX25519PubkeyB64Url: string;
}

export function decryptMailboxE2eeV1(opts: DecryptMailboxE2eeV1Opts): Record<string, unknown> {
  if (
    typeof opts.pinnedSenderEd25519PubkeyB64Url !== 'string' ||
    !decodeEd25519SpkiDer(opts.pinnedSenderEd25519PubkeyB64Url)
  ) {
    throw new Error('e2ee_v1 verification failed: invalid_pinned_sender_ed25519_pubkey');
  }
  if (
    typeof opts.recipientX25519PubkeyB64Url !== 'string' ||
    !decodeRelayV2X25519PublicKeyDer(opts.recipientX25519PubkeyB64Url)
  ) {
    throw new Error('e2ee_v1 verification failed: invalid_recipient_x25519_pubkey');
  }
  const verified = verifyMailboxE2eeV1Envelope({
    envelope: opts.envelope,
    threadId: opts.threadId,
    messageId: opts.messageId,
    fromPrincipalId: opts.fromPrincipalId,
    toPrincipalId: opts.toPrincipalId,
    expectedSenderEd25519PubkeyB64Url: opts.pinnedSenderEd25519PubkeyB64Url,
  });
  if (!verified.ok) {
    throw new Error(`e2ee_v1 verification failed: ${verified.reason}`);
  }
  const env = verified.envelope;
  if (env.recipient_x25519_pubkey !== opts.recipientX25519PubkeyB64Url) {
    throw new Error('e2ee_v1 verification failed: recipient_x25519_pubkey_mismatch');
  }

  const ephSpki = decodeRelayV2X25519PublicKeyDer(env.ephemeral_x25519_pubkey)!;
  const recipPrivKey = createPrivateKey(opts.recipientX25519PrivateKeyPem);
  const ephPubKey = createPublicKey({ key: ephSpki, format: 'der', type: 'spki' });
  const sharedSecret = diffieHellman({ privateKey: recipPrivKey, publicKey: ephPubKey });
  if (sharedSecret.length !== 32 || isAllZero(sharedSecret)) {
    throw new Error('e2ee_v1 decryption failed: weak_shared_secret');
  }

  const aadBuf = buildMailboxE2eeAadBytes({
    threadId: opts.threadId,
    messageId: opts.messageId,
    fromPrincipalId: opts.fromPrincipalId,
    toPrincipalId: opts.toPrincipalId,
    senderEd25519PubkeyB64Url: env.sender_ed25519_pubkey,
    recipientX25519PubkeyB64Url: env.recipient_x25519_pubkey,
    ephemeralX25519PubkeyB64Url: env.ephemeral_x25519_pubkey,
  });
  const aadShaBuf = createHash('sha256').update(aadBuf).digest();
  const cek = Buffer.from(
    hkdfSync('sha256', sharedSecret, aadShaBuf, Buffer.from(RELAY_V2_E2EE_CEK_INFO, 'utf8'), 32),
  );

  const nonceBuf = Buffer.from(env.nonce, 'base64url');
  const rawCtAndTag = Buffer.from(env.ciphertext, 'base64url');
  const ct = rawCtAndTag.subarray(0, rawCtAndTag.length - 16);
  const tag = rawCtAndTag.subarray(rawCtAndTag.length - 16);

  const decipher = createDecipheriv('aes-256-gcm', cek, nonceBuf, { authTagLength: 16 });
  decipher.setAAD(aadBuf);
  decipher.setAuthTag(tag);
  const plaintextStr = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  const parsed: unknown = JSON.parse(plaintextStr);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('e2ee_v1 decrypted payload must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}
