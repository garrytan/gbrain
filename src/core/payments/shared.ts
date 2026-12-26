/**
 * What the phone, the server and the browser program have to agree on about one purchase. This file runs in all three,
 * so it imports nothing and uses nothing that only one of them has.
 */

/** Everything the owner's yes covers. The passkey signs the SHA-256 of `canonicalSnapshot`. */
export interface PurchaseSnapshot {
  id: string;
  /** Origin of the checkout page, such as https://shop.example. */
  shop: string;
  /** Address of the checkout page without its fragment. */
  page: string;
  item: string;
  amount_minor: number;
  currency: string;
  /** Full text of the button that pays. */
  button: string;
  /** Origins of the frames that hold the card fields. */
  card_frames: string[];
  /** SHA-256 of the checkout's visible text and filled-in fields, such as cart and address. */
  text_sha256: string;
  /** One-time public key of the browser program, base64url. */
  browser_key: string;
  expires_at: string;
}

export function canonicalSnapshot(s: PurchaseSnapshot): string {
  return JSON.stringify(['gbrain-purchase-1', s.id, s.shop, s.page, s.item, s.amount_minor, s.currency, s.button, s.card_frames, s.text_sha256, s.browser_key, s.expires_at]);
}

/** The card and the 3-digit code, readable only on the phone and inside the browser program. */
export interface CardForBrowser { number: string; exp: string; cvc: string; name: string; zip: string }
/** That, encrypted for the browser program's one-time key. Base64url throughout. */
export interface SealedCard { key: string; iv: string; data: string }

export const CARD_KEY_INFO = 'gbrain-card-1';
export const SEAL_KEY_INFO = 'gbrain-pay-1';

/** This version takes only the public test numbers of payment companies. The phone and the browser program both check it. */
const TEST_CARDS = [
  '4242424242424242', '4000056655665556', '5555555555554444', '2223003122003222', '5200828282828210', '4000000000000002',
  '4000000000009995', '4000002500003155', '4000002760003184', '4000000000003220', '4000000000003063', '4111111111111111',
];
export const isTestCard = (number: string): boolean => TEST_CARDS.includes(number);

/** How a currency is written on a page: the signs that mean it and its number of decimals. */
export interface CurrencyForm { code: string; signs: string[]; decimals: number }

const NUMBER = /\d[\d.,'\u2019\u00a0\u202f]*/g;
const SEPARATORS = ".,'\u2019\u00a0\u202f";

/** A written number in the currency's smallest unit, or null when it can't be read for certain. */
function minorUnits(written: string, decimals: number): number | null {
  let end = written.length;
  while (SEPARATORS.includes(written[end - 1]!)) end--;
  const text = written.slice(0, end);
  const last = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','));
  const after = last < 0 ? '' : text.slice(last + 1);
  const hasDecimals = decimals > 0 && after.length === decimals;
  const whole = hasDecimals ? text.slice(0, last) : text;
  const groups = whole.split(/[.,'\u2019\u00a0\u202f]/);
  if (groups.some((group, index) => index === 0 ? group.length === 0 || (groups.length > 1 && group.length > 3) : group.length !== 3)) return null;
  const value = Number(groups.join('') + (hasDecimals ? after : '0'.repeat(decimals)));
  return Number.isSafeInteger(value) ? value : null;
}

/** Every amount in this currency that the text shows. A sign with other letters before it, as in CA$, is another currency. */
export function amountsIn(text: string, form: CurrencyForm): number[] {
  const signs = [...form.signs, form.code];
  const signEndsAt = (end: number): boolean => signs.some(sign => text.endsWith(sign, end) && !/[A-Za-z]/.test(text[end - sign.length - 1] ?? ''));
  const signStartsAt = (start: number): boolean => signs.some(sign => text.startsWith(sign, start) && !/[A-Za-z\d]/.test(text[start + sign.length] ?? ''));
  const found: number[] = [];
  for (const { 0: written, index } of text.matchAll(NUMBER)) {
    const end = index + written.length;
    const before = signEndsAt(index) || (/\s/.test(text[index - 1] ?? '') && signEndsAt(index - 1));
    const behind = !/[.,]/.test(text[index - 1] ?? '') && (signStartsAt(end) || (/\s/.test(text[end] ?? '') && signStartsAt(end + 1)));
    const value = before || behind ? minorUnits(written, form.decimals) : null;
    if (value !== null) found.push(value);
  }
  return found;
}
