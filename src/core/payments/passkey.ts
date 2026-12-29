/** Checks the owner's yes: his passkey signed exactly this purchase, on this GBrain's own address, with Face ID or the phone's code. */
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export interface Assertion { credential_id: string; client_data: string; authenticator_data: string; signature: string }
export interface PasskeyOf { credential_id: string; public_key: string; origin: string }

const USER_PRESENT = 0x01, USER_VERIFIED = 0x04;
const bytes = (value: string): Buffer => Buffer.from(value, 'base64url');
const digest = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();

export function verifyApproval(given: Assertion, passkey: PasskeyOf, canonical: string): boolean {
  try {
    if (given.credential_id !== passkey.credential_id) return false;
    const client = JSON.parse(bytes(given.client_data).toString('utf8')) as Record<string, unknown>;
    if (client.type !== 'webauthn.get' || client.origin !== passkey.origin || client.crossOrigin === true) return false;
    if (typeof client.challenge !== 'string' || !timingSafeEqual(digest(bytes(client.challenge)), digest(digest(canonical)))) return false;
    const authenticator = bytes(given.authenticator_data);
    if (authenticator.length < 37 || !authenticator.subarray(0, 32).equals(digest(new URL(passkey.origin).hostname))) return false;
    if ((authenticator[32]! & USER_PRESENT) === 0 || (authenticator[32]! & USER_VERIFIED) === 0) return false;
    const key = passkeyPublicKey(passkey.public_key);
    return key !== null && verify('sha256', Buffer.concat([authenticator, digest(bytes(given.client_data))]), key, bytes(given.signature));
  } catch { return false; } // silent-read-ok: a yes that can't be read is no yes
}

/** The passkey's public key as the browser gives it (SPKI, ECDSA on P-256), or null for anything else. */
export function passkeyPublicKey(spki: string): ReturnType<typeof createPublicKey> | null {
  try {
    const key = createPublicKey({ key: bytes(spki), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch { return null; } // silent-read-ok: the caller refuses it
}
