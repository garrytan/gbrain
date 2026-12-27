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

export type CardFlaw = 'number' | 'date' | 'over';
const isAmex = (number: string): boolean => /^3[47]/.test(number);
/** What a shop would refuse about a card before it asks the bank. `exp` is MMYY. The phone and the browser program both check it. */
export function cardFlaw({ number, exp }: { number: string; exp: string }, now = new Date()): CardFlaw | null {
  const lengths = isAmex(number) ? [15] : /^4/.test(number) ? [13, 16, 19] : /^(5[1-5]|2[2-7])/.test(number) ? [16] : [12, 13, 14, 15, 16, 17, 18, 19];
  let sum = 0;
  for (let index = 0; index < number.length; index++) {
    const digit = Number(number[number.length - 1 - index]) * (index % 2 + 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  if (!/^[1-9]\d+$/.test(number) || !lengths.includes(number.length) || sum % 10 !== 0) return 'number';
  const month = Number(exp.slice(0, 2)), year = 2000 + Number(exp.slice(2));
  if (!/^\d{4}$/.test(exp) || month < 1 || month > 12 || year > now.getFullYear() + 20) return 'date';
  return new Date(year, month, 1) <= now ? 'over' : null;
}
/** American Express prints four digits on the front, everyone else three on the back. */
export const codeLength = (number: string): number => isAmex(number) ? 4 : 3;

/** How a currency is written on a page: the signs that mean it and its number of decimals. */
export interface CurrencyForm { code: string; signs: string[]; decimals: number }

const NUMBER = /\d[\d.,'\u2019\u00a0\u202f]*/g;
const SEPARATORS = ".,'\u2019\u00a0\u202f";

/** A written number in the currency's smallest unit, or infinity when it can't be read for certain. */
function minorUnits(written: string, decimals: number): number {
  let end = written.length;
  while (SEPARATORS.includes(written[end - 1]!)) end--;
  const text = written.slice(0, end), last = Math.max(text.lastIndexOf('.'), text.lastIndexOf(',')), mark = text[last];
  const once = last >= 0 && text.indexOf(mark!) === last;
  // With three decimals, 1,234 on its own can be both. It counts as the larger one, so a small yes never covers it.
  const alsoGroup = decimals === 3 && mark === ',' && !/[.'\u2019\u00a0\u202f]/.test(text);
  const hasDecimals = decimals > 0 && once && !alsoGroup && text.length - last - 1 === decimals;
  const groups = (hasDecimals ? text.slice(0, last) : text).split(/[.,'\u2019\u00a0\u202f]/);
  // In India the groups before the last one have two digits, as in 1,23,456.
  const fits = groups.every((group, index) => groups.length === 1 || (index === 0 ? group.length > 0 && group.length <= 3 : index === groups.length - 1 ? group.length === 3 : group.length === 2 || group.length === 3));
  const value = Number(groups.join('') + (hasDecimals ? text.slice(last + 1) : '0'.repeat(decimals)));
  return fits && Number.isSafeInteger(value) ? value : Infinity;
}

/**
 * Every amount in this currency that the text shows. A sign with other letters before it, as in CA$, is another currency.
 * One that can't be read is infinity, so it can't be overlooked when the highest amount has to be the total.
 */
export function amountsIn(text: string, form: CurrencyForm): number[] {
  const signs = [...form.signs, form.code];
  const signEndsAt = (end: number): boolean => signs.some(sign => text.endsWith(sign, end) && !/[A-Za-z]/.test(text[end - sign.length - 1] ?? ''));
  const signStartsAt = (start: number): boolean => signs.some(sign => text.startsWith(sign, start) && !/[A-Za-z\d]/.test(text[start + sign.length] ?? ''));
  const found: number[] = [];
  for (const { 0: written, index } of text.matchAll(NUMBER)) {
    const end = index + written.length;
    const before = signEndsAt(index) || (/\s/.test(text[index - 1] ?? '') && signEndsAt(index - 1));
    const behind = !/[.,]/.test(text[index - 1] ?? '') && (signStartsAt(end) || (/\s/.test(text[end] ?? '') && signStartsAt(end + 1)));
    if (before || behind) found.push(minorUnits(written, form.decimals));
  }
  return found;
}
