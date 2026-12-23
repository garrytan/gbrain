/** What each credential type accepts. Nothing here changes a byte; a refusal names the rule and never the content. */
import { createECDH, createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { invalid, isCustodyError } from './errors.ts';
import type { CredentialType } from './types.ts';

export const MAX_SSH_KEY_BYTES = 65_536;
export const MAX_FILE_BYTES = 1_048_576;
export const maxBytesOf = (type: CredentialType): number => type === 'ssh_private_key' ? MAX_SSH_KEY_BYTES : MAX_FILE_BYTES;

export interface KeyFacts {
  /** `SHA256:…` of the public part, for openssh-key-v1 files. */
  fingerprint: string | null;
  passphrase: boolean;
  /** The public part was recomputed from the private one, so it was not just copied from a real key. */
  derived: boolean;
}

const HEADER = /^-----BEGIN ((?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY)-----\r?\n/;
const MAGIC = Buffer.from('openssh-key-v1\0', 'latin1');
const refuse = (why: string): never => { throw invalid(`This is not a complete SSH private key: ${why}. Use --type secret_file for any other kind of file.`, { detail: { field: 'content' } }); };

class Reader {
  offset = 0;
  constructor(readonly bytes: Buffer) {}
  uint32(): number {
    if (this.offset + 4 > this.bytes.length) refuse('the body is cut short');
    this.offset += 4;
    return this.bytes.readUInt32BE(this.offset - 4);
  }
  string(): Buffer {
    const length = this.uint32();
    if (this.offset + length > this.bytes.length) refuse('the body is cut short');
    this.offset += length;
    return this.bytes.subarray(this.offset - length, this.offset);
  }
  rest(): Buffer { return this.bytes.subarray(this.offset); }
}

const packed = (...parts: Buffer[]): Buffer => Buffer.concat(parts.flatMap(part => {
  const length = Buffer.alloc(4); length.writeUInt32BE(part.length);
  return [length, part];
}));
const number = (bytes: Buffer): bigint => BigInt(`0x${bytes.toString('hex') || '0'}`);
const CURVES: Record<string, string> = { nistp256: 'prime256v1', nistp384: 'secp384r1', nistp521: 'secp521r1' };

/** The public blob the private half really belongs to, or null for a kind that cannot be recomputed here. */
function derivePublic(reader: Reader): Buffer | null {
  const kind = reader.string();
  const name = kind.toString('latin1');
  if (name === 'ssh-ed25519') {
    reader.string();
    const secret = reader.string();
    if (secret.length !== 64) refuse('the private part has the wrong size');
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secret.subarray(0, 32)]);
    const spki = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' });
    return packed(kind, Buffer.from(spki.subarray(-32)));
  }
  if (name === 'ssh-rsa') {
    const parts = Array.from({ length: 6 }, () => reader.string());
    const [n, e, d, inverse, p, q] = parts.map(number) as [bigint, bigint, bigint, bigint, bigint, bigint];
    const real = p > 1n && q > 1n && p * q === n && (e * d - 1n) % (p - 1n) === 0n && (e * d - 1n) % (q - 1n) === 0n && (inverse * q - 1n) % p === 0n;
    return real ? packed(kind, parts[1]!, parts[0]!) : Buffer.alloc(0);
  }
  if (name.startsWith('ecdsa-sha2-')) {
    const curve = reader.string();
    reader.string();
    const ecdh = createECDH(CURVES[curve.toString('latin1')] ?? refuse('the curve is not known'));
    ecdh.setPrivateKey(Buffer.from(number(reader.string()).toString(16).padStart(2, '0').replace(/^(.(?:..)*)$/, '0$1'), 'hex'));
    return packed(kind, curve, ecdh.getPublicKey());
  }
  return null;
}

function inspectOpenSsh(body: Buffer): KeyFacts {
  if (!body.subarray(0, MAGIC.length).equals(MAGIC)) refuse('the body is not an OpenSSH key');
  const outer = new Reader(body.subarray(MAGIC.length));
  const cipher = outer.string().toString('latin1');
  outer.string(); outer.string();
  if (outer.uint32() !== 1) refuse('it does not hold exactly one key');
  const publicBlob = outer.string();
  const secret = outer.string();
  // An AEAD cipher keeps its tag after the private section.
  if (cipher === 'none' ? outer.rest().length !== 0 : secret.length === 0) refuse('the body has the wrong size');
  const fingerprint = `SHA256:${createHash('sha256').update(publicBlob).digest('base64').replace(/=+$/, '')}`;
  if (cipher !== 'none') return { fingerprint, passphrase: true, derived: false };
  const inner = new Reader(secret);
  if (inner.uint32() !== inner.uint32()) refuse('the private part is damaged');
  let derived: Buffer | null;
  try { derived = derivePublic(inner); }
  catch (error) { if (isCustodyError(error)) throw error; return refuse('the private part is damaged'); }
  if (derived && !derived.equals(publicBlob)) refuse('its private and public parts do not belong together');
  return { fingerprint, passphrase: false, derived: derived !== null };
}

/** The outer DER sequence must span the whole body. */
function completeSequence(der: Buffer): boolean {
  if (der[0] !== 0x30 || der.length < 2) return false;
  const first = der[1]!;
  if (first < 0x80) return der.length === 2 + first;
  const count = first & 0x7f;
  if (count === 0 || count > 4 || der.length < 2 + count) return false;
  return der.length === 2 + count + der.readUIntBE(2, count);
}

export function inspectSshKey(bytes: Buffer): KeyFacts {
  if (bytes.length > MAX_SSH_KEY_BYTES) refuse(`it is larger than ${MAX_SSH_KEY_BYTES} bytes`);
  const text = bytes.toString('latin1');
  const header = HEADER.exec(text) ?? refuse('it does not start with a private key header');
  const label = header[1]!;
  const end = text.indexOf(`-----END ${label}-----`, header[0].length);
  if (end < 0) refuse('the matching END line is missing');
  if (!/^\s*$/.test(text.slice(end + `-----END ${label}-----`.length))) refuse('there is text after the END line');
  let lines = text.slice(header[0].length, end).split(/\r?\n/);
  let encrypted = label.startsWith('ENCRYPTED');
  if (/^[A-Za-z-]+: /.test(lines[0] ?? '')) {
    encrypted ||= lines.some(line => line.startsWith('Proc-Type: 4,ENCRYPTED'));
    lines = lines.slice(lines.indexOf('') + 1);
  }
  const joined = lines.join('');
  if (!joined || joined.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(joined)) refuse('the body does not decode');
  const body = Buffer.from(joined, 'base64');
  if (label.startsWith('OPENSSH')) return inspectOpenSsh(body);
  if (encrypted && !label.startsWith('ENCRYPTED')) {
    if (body.length % 8 !== 0) refuse('the body is cut short');
    return { fingerprint: null, passphrase: true, derived: false };
  }
  if (!completeSequence(body)) refuse('the body is cut short');
  if (!encrypted) try { createPrivateKey(bytes); } catch { refuse('the body is damaged'); }
  return { fingerprint: null, passphrase: encrypted, derived: false };
}

const RCLONE_ENCRYPTED = /^\s*(?:[#;][^\n]*\n\s*)*RCLONE_ENCRYPT_V0:/;

function checkRclone(bytes: Buffer, remote: string): void {
  const text = bytes.toString('utf8');
  if (RCLONE_ENCRYPTED.test(text)) return;
  if (!text.split(/\r?\n/).some(line => line.trim() === `[${remote}]`)) {
    throw invalid('This rclone file has no section with the remote that --remote names.', { detail: { field: 'remote' } });
  }
}

/** Refuses bytes the type does not accept; returns what is known about a private key. */
export function checkContent(type: CredentialType, bytes: Buffer, remote: string | null): KeyFacts | null {
  if (type === 'vault_ref' || type === 'harness_grant') throw invalid(`A ${type} credential holds a reference and has no value to store.`, { detail: { field: 'type' } });
  if (bytes.length === 0) throw invalid('The input is empty.', { detail: { field: 'content' } });
  if (bytes.length > maxBytesOf(type)) throw invalid(`The input is larger than ${maxBytesOf(type)} bytes, the most a ${type} credential can hold.`, { detail: { field: 'content' } });
  if (type === 'ssh_private_key') return inspectSshKey(bytes);
  if (type === 'rclone_config') {
    if (!remote) throw invalid('An rclone_config credential needs --remote with one section name.', { detail: { field: 'remote' } });
    checkRclone(bytes, remote);
  }
  return null;
}
