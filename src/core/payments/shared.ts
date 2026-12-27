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
  /** Origins of the pages that hold the card fields: a payment company's frame, or the shop itself. They get the card. */
  card_goes_to: string[];
  /** What the owner should look at in the picture, because GBrain can't tell it for certain. */
  notes: TotalNote[];
  /** SHA-256 of what is filled in at the checkout, such as address and quantity. */
  filled_sha256: string;
  /** One-time public key of the browser program, base64url. */
  browser_key: string;
  expires_at: string;
}

export function canonicalSnapshot(s: PurchaseSnapshot): string {
  return JSON.stringify(['gbrain-purchase-1', s.id, s.shop, s.page, s.item, s.amount_minor, s.currency, s.button, s.card_goes_to, s.notes, s.filled_sha256, s.browser_key, s.expires_at]);
}

/** The card and the 3-digit code, readable only on the phone and inside the browser program. */
export interface CardForBrowser { number: string; exp: string; cvc: string; name: string; zip: string }
/** That, encrypted for the browser program's one-time key. Base64url throughout. */
export interface SealedCard { key: string; iv: string; data: string }

export const CARD_KEY_INFO = 'gbrain-card-1';
export const SEAL_KEY_INFO = 'gbrain-pay-1';

export type CardFlaw = 'number' | 'date' | 'over';
const MASTER = /^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/; // 2200 is Mir
const isAmex = (number: string): boolean => /^3[47]/.test(number);
/** What a shop would refuse about a card before it asks the bank. `exp` is MMYY. The phone and the browser program both check it. */
export function cardFlaw({ number, exp }: { number: string; exp: string }, now = new Date()): CardFlaw | null {
  const lengths = isAmex(number) ? [15] : /^4/.test(number) ? [13, 16, 19] : MASTER.test(number) ? [16] : [12, 13, 14, 15, 16, 17, 18, 19];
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

const BRANDS: [string, RegExp][] = [['visa', /^4/], ['master', MASTER], ['amex|american', /^3[47]/], ['diners', /^3(0[0-5]|[689])/], ['jcb', /^35/], ['discover', /^(6011|64[4-9]|65)/], ['union', /^62/], ['maestro', /^(50|5[6-9]|6[37])/]];
/** What a shop's list calls this kind of card, as a pattern. Empty for one that isn't here: then the list stays as it is. */
export const brandWords = (number: string): string => BRANDS.find(([, start]) => start.test(number))?.[0] ?? '';

/** How a currency is written on a page: the signs that mean it, those it shares with others by a word such as kr, its number of decimals, and the signs and codes of all others. */
export interface CurrencyForm { code: string; signs: string[]; shared: string[]; decimals: number; others: string[] }

const NUMBER = /\d[\d.,'\u2019]*/g;
const SEPARATORS = ".,'\u2019";

/** Without the punctuation after it. A pattern would take minutes on a page full of separators. */
function bareOf(written: string): string {
  let end = written.length;
  while (SEPARATORS.includes(written[end - 1]!)) end--;
  return written.slice(0, end);
}

/** What a written number can mean in the currency's smallest unit. Usually one amount, none when it isn't one. */
function readings(written: string, decimals: number): number[] {
  const text = bareOf(written), last = Math.max(text.lastIndexOf('.'), text.lastIndexOf(',')), tail = last < 0 ? 0 : text.length - last - 1, once = last >= 0 && text.indexOf(text[last]!) === last;
  const whole = (part: string): string | null => {
    const groups = part.split(/[.,'\u2019]/), first = groups[0]!;
    // In India the groups before the last one have two digits, as in 1,23,456.
    return groups.length === 1 || /^[1-9]\d{0,2}$/.test(first) && groups[groups.length - 1]!.length === 3 && groups.slice(1, -1).every(group => group.length === 2 || group.length === 3) ? groups.join('') : null;
  };
  const found: number[] = [], add = (units: string | null, rest: string): void => { const value = Number((units ?? 'x') + rest.padEnd(decimals, '0')); if (Number.isSafeInteger(value)) found.push(value); };
  if (once && tail >= 1 && tail <= decimals) add(whole(text.slice(0, last)), text.slice(last + 1));
  if (decimals === 0 && once && text.endsWith('00') && tail === 2) add(whole(text.slice(0, last)), ''); // ¥1,000.00
  // With three decimals, 1,234 and 1.234 can be both.
  if (found.length === 0 || tail === 3 && /^\d+[.,]\d+$/.test(text)) add(whole(text), '');
  return found;
}

/** The numbers in a text. 1 299,00 is one number: read as two, it would be 299,00. */
function numbersIn(text: string): { written: string; start: number; end: number }[] {
  const found: { written: string; start: number; end: number }[] = [];
  for (const { 0: written, index: start } of text.matchAll(NUMBER)) {
    const before = found[found.length - 1], end = start + written.length;
    const goesOn = before && start === before.end + 1 && /[^\S\n]/.test(text[before.end]!) && /^\d{3}(?!\d)/.test(written) && (/^\d{1,3}$/.test(before.written) || (before.end - before.start > before.written.length && /^\d+$/.test(before.written)));
    if (goesOn) { before.written += written; before.end = end; } else found.push({ written, start, end });
  }
  return found;
}

export interface Amount {
  readings: number[];
  /** `own` is this currency for certain, `unclear` a bare sign that several share or no sign at all. */
  currency: 'own' | 'unclear' | 'other';
  signed: boolean;
  /** Own only by a sign that other currencies use too, as the $ is. */
  shared: boolean;
  /** Written the way amounts are, with a sign or all its decimals. A rating or a number of reviews isn't. */
  money: boolean;
}

/** Every amount in a text, and every other number with decimals or groups. */
export function amountsIn(shown: string, form: CurrencyForm): Amount[] {
  // Arabic, Persian and wide digits and signs, each for the one that is read below. Between other digits, a wide comma only ends a clause.
  const text = shown.replace(/(?<=[\uff10-\uff19])\uff0c(?=[\uff10-\uff19])|(?<=[\d\uff10-\uff19])\uff0e(?=[\d\uff10-\uff19])/g, sign => sign === '\uff0e' ? '.' : ',').replace(/[\u0660-\u0669\u06f0-\u06f9\uff10-\uff19]/g, digit => String(digit.charCodeAt(0) & 15)).replace(/[\u066b\u066c\uffe5\uffe6]/g, sign => ({ '\u066b': '.', '\u066c': ',', '\uffe5': '\u00a5' }[sign] ?? '\u20a9'));
  type Mark = 'own' | 'own_sign' | 'unclear' | 'other';
  const marks = new Map<string, Mark>(form.others.map(sign => [sign, sign === '$' || sign === '\u00a5' ? 'unclear' : 'other']));
  for (const sign of [...form.signs, form.code]) marks.set(sign, sign === '$' ? 'own_sign' : 'own');
  for (const sign of form.shared) marks.set(sign, 'unclear');
  const longest = Math.max(...[...marks.keys()].map(sign => sign.length));
  const isSign = (mark: string): boolean => /[^A-Za-z .]/.test(mark);
  const endingAt = (end: number): { mark: Mark; sign: boolean } | null => {
    for (let size = Math.min(longest, end); size > 0; size--) {
      const written = text.slice(end - size, end), mark = marks.get(written), left = text.slice(Math.max(0, end - size - 14), end - size);
      if (!mark || (!isSign(written) && /[A-Za-z]$/.test(left))) continue;
      // C$20 is another dollar and USD$20 is this one. PAY$20 may be either. Total$20 is a word right before the sign.
      const prefix = isSign(written) ? /(?:^|[^A-Za-z])([A-Z]{1,3})$/.exec(left)?.[1] : undefined;
      // CAD $20 and Total (CAD): $20 name the dollar too. TRY $20 doesn't, because no lira is written that way.
      const apart = isSign(written) && !prefix ? /(?:^|[^A-Za-z])([A-Z]{3})\)?:?(\s{0,2})$/.exec(left) : null;
      // In a table, the code can stand in the cell before. Behind a number it belongs to that one.
      const beside = apart && marks.has(`${apart[1]!.slice(0, 2)}${written}`) && !(apart[2]!.includes('\n') && /\d(?:[^\S\n]|\()*$/.test(left.slice(0, apart.index + apart[0].indexOf(apart[1]!)))), code = prefix ?? (beside ? apart[1] : undefined);
      const named = code ? marks.get(code) : undefined;
      const fits = mark !== 'unclear' || (written === '\u00a5' ? /^(JPY|CNY)$/.test(form.code) : form.signs.some(sign => sign.endsWith(written))); // JPY$2,000 is neither
      return { mark: !code || mark === 'other' ? mark : code.length < 3 ? 'other' : named === 'own' && !fits ? 'unclear' : named ?? 'unclear', sign: isSign(written) };
    }
    return null;
  };
  const startingAt = (start: number, alone: boolean): { mark: Mark; sign: boolean } | null => {
    for (let size = longest; size > 0; size--) {
      const written = text.slice(start, start + size), mark = marks.get(written), right = text.slice(start + size, start + size + 2);
      if (!mark || /^[A-Za-z\d]/.test(right) || (!alone && /^\s?\d/.test(right))) continue;
      return { mark, sign: isSign(written) };
    }
    return null;
  };
  const found: Amount[] = [];
  const numbers = numbersIn(text), whole = /^(\d+|\d{1,3}([.,'\u2019]\d{3})+)$/;
  for (let index = 0; index < numbers.length; index++) {
    const { written, start, end: stop } = numbers[index]!, next = numbers[index + 1], rest = next && bareOf(next.written), between = next ? text.slice(stop, next.start) : '', inner = isSign(between.trim()) && !between.includes('\n') ? marks.get(between.trim()) : undefined;
    // In France, 149€99 is 149.99. In 15€10€ the second amount has its own sign.
    const cents = inner && !endingAt(start) && whole.test(written) && rest!.length === form.decimals && /^\d+$/.test(rest!) && !startingAt(next!.start + rest!.length, true) ? Number(written.replace(/\D/g, '') + rest) : undefined;
    if (cents !== undefined && inner && between.length === between.trim().length) {
      found.push({ readings: [cents], currency: inner === 'own_sign' ? 'own' : inner, signed: true, shared: inner === 'own_sign', money: true });
      index++;
      continue;
    }
    const end = stop + (/^[-\u2013\u2014]{1,2}/.exec(text.slice(stop, stop + 2))?.[0].length ?? 0); // 1.299,-
    const before = endingAt(start) ?? (/\s/.test(text[start - 1] ?? '') ? endingAt(start - 1) : null);
    const behind = /[.,]/.test(text[start - 1] ?? '') ? null : startingAt(end, !before) ?? (/\s/.test(text[end] ?? '') ? startingAt(end + 1, !before) ?? (/^\s\(/.test(text.slice(end, end + 2)) ? startingAt(end + 2, false) : null) : null);
    const seen = [before, behind].filter(entry => entry !== null), has = (mark: Mark): boolean => seen.some(entry => entry.mark === mark);
    // A code can also be a word, as in ALL 3 items, so on its own it needs an amount with decimals or groups.
    const divided = /[.,]\d/.test(written), other = seen.some(entry => entry.mark === 'other' && (entry.sign || seen.length > 1 || divided));
    const signed = other || has('own') || has('own_sign') || has('unclear');
    if (!signed && cents !== undefined && inner) {
      // 149 €99 is 149.99 too, and the 99 is read for itself next, because the first number can be a quantity.
      found.push({ readings: [cents], currency: inner === 'own_sign' ? 'own' : inner, signed: true, shared: inner === 'own_sign', money: true });
      continue;
    }
    if (!signed && !divided) continue;
    // Raised cents: $19 99 can be 19.99, and so can $19. with the 99 on the next line. In "$20, 12 items" the 12 is something else.
    const bare = bareOf(written), after = stop - written.length + bare.length;
    const raised = signed && form.decimals === 2 && whole.test(bare) ? /^(?:\s|\s?[.,]\n|\s[.,]|\s?[.,][^\S\n](?=\d\d[^\S\n]*(?:\n|$)))(\d\d)(?!\d|[.,]\d)/.exec(text.slice(after, after + 12))?.[1] : undefined;
    // The same with the currency behind it: 99, and on the next line 19 €.
    const last = numbers[index - 1], ahead = last ? bareOf(last.written) : '', split = !before && behind && form.decimals === 2 && /^\d\d$/.test(bare) && whole.test(ahead) && /^\s?[.,]\s$/.test(text.slice(last!.end - last!.written.length + ahead.length, start)) ? Number(ahead.replace(/\D/g, '') + bare) : undefined;
    found.push({ readings: [...new Set([...readings(written, form.decimals), ...(raised ? [Number(bare.replace(/\D/g, '') + raised)] : []), ...(cents !== undefined ? [cents] : []), ...(split !== undefined ? [split] : [])])], currency: has('own') && !other ? 'own' : other ? 'other' : has('own_sign') ? 'own' : 'unclear', signed,
      shared: !other && !has('own') && has('own_sign'), money: signed || form.decimals > 0 && /[.,](\d+)$/.exec(bare)?.[1]!.length === form.decimals });
  }
  return found;
}

/**
 * What to look at in the picture: the page doesn't write this total in one certain way, it shows higher amounts too, or
 * amounts in another currency.
 */
export type TotalNote = 'unclear_amount' | 'higher_amounts' | 'other_currency';
export interface Total {
  /** The button names the total itself. */
  on_button: boolean;
  /** How often the page shows it, and the higher amounts beside it, on the button when that names the total. */
  times: number; higher: number[];
  notes: TotalNote[];
}

/** Looks for the total that was asked for, first on the button and then on the page. Without it, says what is there instead. */
export function findTotal(button: string, page: string, form: CurrencyForm, wanted: number): Total | { missing: true; instead: number | null } {
  const is = (amount: Amount): boolean => amount.currency !== 'other' && amount.readings.includes(wanted);
  const certain = (amount: Amount): boolean => amount.currency === 'own' && amount.readings.length === 1;
  const max = (amounts: Amount[]): number => Math.max(0, ...amounts.filter(amount => amount.signed && amount.currency !== 'other').flatMap(amount => amount.readings));
  const onButton = amountsIn(button, form), onPage = amountsIn(page, form), foreign = onPage.some(amount => amount.currency === 'other') ? ['other_currency' as const] : [];
  const above = (amounts: Amount[]): number[] => [...new Set(amounts.filter(amount => amount.money && amount.currency !== 'other' && !is(amount)).flatMap(amount => amount.readings).filter(value => value > wanted))];
  // One clear mention doesn't settle another that can also be read as more, or in another currency.
  const notes = (hits: Amount[], higher: number[], other: TotalNote[]): TotalNote[] => [...(hits.some(certain) && !hits.some(hit => hit.signed && hit.currency === 'unclear' || hit.readings.some(value => value > wanted)) ? [] : ['unclear_amount' as const]), ...(higher.length > 0 ? ['higher_amounts' as const] : []), ...other];
  const named = onButton.filter(is);
  if (named.length > 0) {
    const higher = above(onButton);
    return { on_button: true, times: 1, higher, notes: notes(named, higher, onButton.some(amount => amount.currency === 'other') ? ['other_currency'] : named.some(amount => certain(amount) && !amount.shared) ? [] : foreign) };
  }
  if (onButton.some(amount => amount.signed)) return { missing: true, instead: max(onButton) || null };
  const signed = onPage.filter(amount => amount.signed && is(amount)), hits = signed.length > 0 ? signed : onPage.filter(is), higher = above([...onButton, ...onPage]); // the page's text leaves out what stands on some buttons
  if (hits.length === 0) return { missing: true, instead: max(onPage) || null };
  return { on_button: false, times: hits.length, higher, notes: notes(onPage.filter(is), higher, foreign) };
}
