/**
 * The card on the phone. Only this file ever has it in the clear, for the moment between typing or unlocking it and
 * encrypting it. The key is made by the owner's passkey (WebAuthn PRF), so nothing GBrain stores can open the card.
 */
import { canonicalSnapshot, CARD_KEY_INFO, cardFlaw, codeLength, SEAL_KEY_INFO, type CardForBrowser, type PurchaseSnapshot, type SealedCard } from '../../../src/core/payments/shared.ts';

export interface StoredCard { last4: string; credential_id: string; prf_salt: string; iv: string; data: string }
export type CardFields = Omit<CardForBrowser, 'cvc'>;
export class CardProblem extends Error {}

const utf8 = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
const encode = (value: ArrayBuffer | Uint8Array): string => btoa(String.fromCharCode(...new Uint8Array(value as ArrayBuffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

/** Browsers inside chat apps have no passkeys, and neither has a page without https. */
export const canUsePasskeys = (): boolean => window.isSecureContext && 'PublicKeyCredential' in window && !!navigator.credentials;
export const onPhone = (): boolean => /iPhone|iPad|Android/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));

const FLAWS = { number: 'That card number isn’t right. Compare it with the card.', date: 'Type the expiry date as month and year, such as 08/30.', over: 'That expiry date is over.' };
const digits = (text: string) => text.replace(/\D/g, '');
/** Says what is wrong with what was typed, or gives the card. */
export function readCard(typed: { number: string; exp: string; name: string; zip: string }): CardFields {
  const number = digits(typed.number), date = digits(typed.exp), exp = date.length === 6 && date.slice(2, 4) === '20' ? date.slice(0, 2) + date.slice(4) : date;
  const flaw = cardFlaw({ number, exp });
  if (flaw) throw new CardProblem(FLAWS[flaw]);
  return { number, exp, name: typed.name.trim(), zip: typed.zip.trim() };
}

interface PrfResult { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } }
const secretOf = (credential: PublicKeyCredential): ArrayBuffer | undefined => (credential.getClientExtensionResults() as PrfResult).prf?.results?.first;
const withPrf = (salt: string) => ({ prf: { eval: { first: decode(salt) } } }) as AuthenticationExtensionsClientInputs;

async function touch(challenge: Uint8Array<ArrayBuffer>, credentialId: string, salt: string): Promise<PublicKeyCredential> {
  const given = await navigator.credentials.get({ publicKey: { challenge, allowCredentials: [{ type: 'public-key', id: decode(credentialId) }], userVerification: 'required', timeout: 120_000, extensions: withPrf(salt) } });
  if (!given) throw new CardProblem('Nothing was confirmed.');
  return given as PublicKeyCredential;
}

const NO_PRF = 'The passkey app on this phone can’t protect a card. Use Apple’s or Google’s own passwords app for this passkey.';
const deriveKey = async (secret: ArrayBuffer | Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: string, use: KeyUsage) =>
  crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) }, await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, [use]);

async function unlock(secret: ArrayBuffer, card: Pick<StoredCard, 'credential_id' | 'prf_salt' | 'iv' | 'data'>): Promise<CardFields> {
  const key = await deriveKey(secret, decode(card.prf_salt), CARD_KEY_INFO, 'decrypt');
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(card.iv), additionalData: utf8(card.credential_id) }, key, decode(card.data)))) as CardFields;
}

/** Makes the passkey, encrypts the card with it and opens the result once, so a card that can't be read back is never saved. */
export async function protectCard(card: CardFields, salt: string): Promise<StoredCard & { public_key: string }> {
  const made = await navigator.credentials.create({ publicKey: {
    challenge: random(32), rp: { name: 'GBrain' }, user: { id: random(16), name: `Card ending ${card.number.slice(-4)}`, displayName: `GBrain card ending ${card.number.slice(-4)}` },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' }, timeout: 120_000, extensions: withPrf(salt),
  } }) as PublicKeyCredential | null;
  if (!made) throw new CardProblem('No passkey was made.');
  const response = made.response as AuthenticatorAttestationResponse, spki = response.getPublicKey();
  if (!spki || response.getPublicKeyAlgorithm() !== -7) throw new CardProblem(NO_PRF);
  const credential_id = encode(made.rawId);
  // Some phones only give the key when the passkey is used, not when it is made.
  const secret = secretOf(made) ?? secretOf(await touch(random(32), credential_id, salt));
  if (!secret) throw new CardProblem(NO_PRF);
  const iv = random(12), key = await deriveKey(secret, decode(salt), CARD_KEY_INFO, 'encrypt');
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(credential_id) }, key, utf8(JSON.stringify(card)));
  const stored = { last4: card.number.slice(-4), credential_id, prf_salt: salt, iv: encode(iv), data: encode(data) };
  if ((await unlock(secret, stored)).number !== card.number) throw new CardProblem('The card could not be protected.');
  return { ...stored, public_key: encode(spki) };
}

export interface Yes { assertion: { credential_id: string; client_data: string; authenticator_data: string; signature: string }; sealed: SealedCard }

/** The yes and the opening of the card are one touch. The passkey signs the purchase as shown, and the card leaves encrypted for this one use. */
export async function approve(snapshot: PurchaseSnapshot, card: StoredCard, cvc: string): Promise<Yes> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(canonicalSnapshot(snapshot))));
  const given = await touch(digest, card.credential_id, card.prf_salt), secret = secretOf(given), response = given.response as AuthenticatorAssertionResponse;
  if (!secret) throw new CardProblem(NO_PRF);
  const full: CardForBrowser = { ...await unlock(secret, card), cvc };
  if (cvc.length !== codeLength(full.number)) throw new CardProblem(codeLength(full.number) === 4 ? 'An American Express card has a 4-digit code on the front. Type that one.' : 'The code of this card has 3 digits.');
  if (cardFlaw(full)) throw new CardProblem('The saved card is not valid any more. Add the new one on the Credentials page.');
  const once = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']) as CryptoKeyPair;
  const browser = await crypto.subtle.importKey('raw', decode(snapshot.browser_key), { name: 'X25519' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: browser }, once.privateKey, 256);
  const iv = random(12), key = await deriveKey(shared, digest, SEAL_KEY_INFO, 'encrypt');
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: digest }, key, utf8(JSON.stringify(full)));
  return {
    assertion: { credential_id: encode(given.rawId), client_data: encode(response.clientDataJSON), authenticator_data: encode(response.authenticatorData), signature: encode(response.signature) },
    sealed: { key: encode(await crypto.subtle.exportKey('raw', once.publicKey)), iv: encode(iv), data: encode(data) },
  };
}

/** What a phone says when a passkey was not used, in words that help. */
export const passkeyProblem = (cause: unknown): string => cause instanceof CardProblem ? cause.message
  : cause instanceof DOMException && cause.name === 'NotAllowedError' ? 'You didn’t confirm it, or this phone has no passkey for the card.'
  : cause instanceof Error && cause.message ? cause.message : 'That did not work.';
