/**
 * The encrypted file format for credential custody, and the only file that imports `age-encryption`.
 *
 * Every file is a standard binary age file, so stock `age` 1.3+ opens it with the right key and no gbrain. age proves
 * that a file is intact but not who wrote it: anyone who knows a public recipient can make one. So the plaintext starts
 * with a header line whose tag is an HMAC under a key derived from the recovery key, and a reader checks the number of
 * recipients, then age, then the tag, and only then parses the body.
 */
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption';

export type EnvelopeKind = 'credential' | 'bundle' | 'draft';

/** The writer and the reader share one limit: a bundle of exactly this size can be written and restored. */
export const MAX_BUNDLE_BYTES = 134_217_728;

const FORMAT = 'gbrain-custody/2';
const IDENTITY = /^AGE-SECRET-KEY-PQ-1[A-Z0-9]+$/;
const RECIPIENT = /^age1pq1[a-z0-9]+$/;
const HEADER_LIMIT = 64 * 1024;

export type EnvelopeFailure = 'wrong_key' | 'damaged';
export class EnvelopeError extends Error {
  constructor(readonly reason: EnvelopeFailure) {
    super(reason === 'wrong_key' ? 'The key does not open this file, or its header is damaged.' : 'The file is damaged or was not written by this store.');
    this.name = 'EnvelopeError';
  }
}

const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

export const newIdentity = (): Promise<string> => generateHybridIdentity();
export const isIdentity = (value: string): boolean => IDENTITY.test(value);
export const isRecipient = (value: string): boolean => RECIPIENT.test(value);
export const recipientOf = (identity: string): Promise<string> => identityToRecipient(identity);
export const recoveryIdOf = (recipient: string): string => `rk_${sha256Hex(recipient).slice(0, 16)}`;
export const machineKeyIdOf = (recipient: string): string => `mk_${sha256Hex(recipient).slice(0, 16)}`;
export const sealedDigest = (sealed: Uint8Array): string => sha256Hex(sealed);
export const newId = (prefix: 'cu' | 'cb' | 'om' | 'd' | 'hk'): string => `${prefix}_${randomBytes(8).toString('hex')}`;

export const authKeyOf = (recoveryIdentity: string): Buffer =>
  Buffer.from(hkdfSync('sha256', Buffer.from(recoveryIdentity, 'utf8'), Buffer.alloc(0), 'gbrain-custody-auth-v1', 32));

/** Proves that a recovery recipient in `state.json` belongs to the sealed auth key beside it. */
export const recoveryCheck = (authKey: Uint8Array, recipient: string): string =>
  createHmac('sha256', authKey).update(`gbrain-custody-recovery/1\n${recipient}`).digest('hex');

export function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex'), right = Buffer.from(b, 'hex');
  return left.length === 32 && left.length === right.length && timingSafeEqual(left, right);
}

const tagOf = (authKey: Uint8Array, kind: EnvelopeKind, body: Uint8Array): string =>
  createHmac('sha256', authKey).update(`${FORMAT} ${kind}\n`).update(body).digest('hex');

/** Recipient stanzas in a binary age header, or null when it is not one. */
export function countRecipients(sealed: Uint8Array): number | null {
  const head = Buffer.from(sealed.buffer, sealed.byteOffset, Math.min(sealed.byteLength, HEADER_LIMIT)).toString('latin1');
  if (!head.startsWith('age-encryption.org/v1\n')) return null;
  const end = head.indexOf('\n--- ');
  return end < 0 ? null : head.slice(0, end).split('\n').filter(line => line.startsWith('-> ')).length;
}

/** Encrypts exact bytes to these recipients, with no envelope around them. */
export async function sealRaw(bytes: Uint8Array, recipients: readonly string[]): Promise<Buffer> {
  const encrypter = new Encrypter();
  for (const recipient of recipients) encrypter.addRecipient(recipient);
  const sealed = Buffer.from(await encrypter.encrypt(bytes));
  if (recipients.length === 0 || countRecipients(sealed) !== recipients.length) throw new EnvelopeError('damaged');
  return sealed;
}

export async function openRaw(sealed: Uint8Array, identity: string, recipients: number): Promise<Buffer> {
  if (countRecipients(sealed) !== recipients) throw new EnvelopeError('damaged');
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  try {
    return Buffer.from(await decrypter.decrypt(sealed));
  } catch (error) {
    throw new EnvelopeError(/no identity matched/i.test((error as Error).message) ? 'wrong_key' : 'damaged');
  }
}

const RECIPIENTS: Record<EnvelopeKind, number> = { credential: 2, bundle: 1, draft: 1 };

/** Seals a body, opens nothing: a credential file goes to the machine key and the recovery key, in that order. */
export async function sealEnvelope(kind: EnvelopeKind, body: Uint8Array, authKey: Uint8Array, recipients: readonly string[]): Promise<Buffer> {
  if (recipients.length !== RECIPIENTS[kind] || new Set(recipients).size !== recipients.length) throw new EnvelopeError('damaged');
  return sealRaw(Buffer.concat([Buffer.from(`${FORMAT} ${kind} ${tagOf(authKey, kind, body)}\n`, 'latin1'), body]), recipients);
}

export async function openEnvelope(kind: EnvelopeKind, sealed: Uint8Array, authKey: Uint8Array, identity: string): Promise<Buffer> {
  const plain = await openRaw(sealed, identity, RECIPIENTS[kind]);
  const newline = plain.indexOf(0x0a);
  const match = newline < 0 || newline > 128 ? null : /^gbrain-custody\/2 ([a-z]+) ([0-9a-f]{64})$/.exec(plain.subarray(0, newline).toString('latin1'));
  const body = plain.subarray(newline + 1);
  if (!match || match[1] !== kind || !sameHex(match[2]!, tagOf(authKey, kind, body))) throw new EnvelopeError('damaged');
  return body;
}
