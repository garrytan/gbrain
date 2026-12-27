/**
 * The part of a card payment that runs inside the Aside browser's script area, outside the shop's page. It is bundled
 * into `browser-program.generated.ts` by `bun run build:payment-browser` and sent there as text.
 *
 * Nothing in here may let a card number out: every answer is one of the fixed codes below, an error text of the browser
 * is dropped, because Aside writes the content of a field into it, and of the shop's own words after the payment
 * `forOwner` lets none through that may hold the number.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ANSWER } from './answer.ts';
import { amountsIn, brandWords, canonicalSnapshot, cardFlaw, codeLength, findTotal, SEAL_KEY_INFO, type CardForBrowser, type CurrencyForm, type PurchaseSnapshot, type SealedCard, type Total, type TotalNote } from './shared.ts';
import { confirmation, forOwner, isAnswer, isDeclined, isOrder, isRefusal, isTrouble, lineKey, owes, verdict, type Confirmation } from './shop-says.ts';

interface Locator { click(o?: object): Promise<unknown> }
interface Frame { evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<Awaited<T>>; locator(selector: string): Locator }
interface Page extends Frame { frames(): Frame[]; goto(url: string, o?: object): Promise<unknown>; reload(o?: object): Promise<unknown>; screenshot(o?: object): Promise<unknown> }
declare const openTab: (url: string) => Promise<Page>;
declare const closeTab: (page: Page) => Promise<void>;
declare const sleep: (ms: number) => Promise<void>;
declare const display: (image: unknown) => unknown;

const MARK = 'data-gbrain-pay';
type Field = 'number' | 'type' | 'exp' | 'month' | 'year' | 'cvc' | 'name' | 'first' | 'last' | 'zip';
/** The frame of a card field and whose page it was when it was found. */
type Place = { frame: Frame; origin: string };
/** The texts by which the agent named what to press: the button that pays, one that comes before it, and a choice such as "Credit card". */
export interface Buttons { pay: string; next: string | null; choice: string | null }
type Pressable = { frame: Frame; label: string; able: boolean };
interface Seen { origin: string; page: string; filled: string; big: number; fields: Partial<Record<Field, Place>>; goes_to: string[]; pay: Pressable | null; next: Pressable | null; same_name: boolean; choice: boolean; busy: boolean; /** Any card field at all, in any frame. */ card_field: boolean; /** The lines of the shop's own page. */ said: string[]; total: ReturnType<typeof findTotal> }
export interface PrepareInput { id: string; url: string; buttons: Buttons; amount_minor: number; form: CurrencyForm; seed: string }
export interface LookInput { snapshot: PurchaseSnapshot; buttons: Buttons; form: CurrencyForm }
export interface PayInput extends LookInput { sealed: SealedCard; wait_ms: number }
/**
 * `finished` says that the last button was pressed, at a shop with a step before it. `said` is what the shop's page said before that, and `complaints`
 * what the form said about its emptied fields, both by `lineKey`. After `refused`, when the shop said that the payment was refused, and after
 * `trouble`, any other error, nothing seen later counts as the order: a shop can go on to the page of an earlier one.
 */
interface Run { page: Page; said: Set<string>; complaints: Set<string>; refused: boolean; trouble: boolean; secret: Uint8Array; used: boolean; frames: number; total: Total; finished: boolean }
type Put = { origin: string; field: Field; value: string };

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const toBase64url = (value: Uint8Array): string => btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (value: string): Uint8Array => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
const quietly = async <T>(run: () => Promise<T>): Promise<T | undefined> => { try { return await run(); } catch { return undefined; } }; // silent-read-ok: an error text of the browser can hold a field's content

/**
 * Runs inside every frame of the checkout, the shop's own page included. Without `put` it reads the frame. With `put` it
 * types one value into one card field, or empties it, in the same step in which it checks whose page this is: a shop can
 * swap a payment company's frame for its own at any moment, and the owner was told who gets the card.
 *
 * The words below are how checkouts name their card fields. No model may look at a page with a card in it, and a wrong
 * guess costs a purchase, so it is a list. A field's `autocomplete` comes first, then its name, then its label.
 */
function inFrame({ mark, tag, wanted, put, choose }: { mark: string; tag: string; wanted: (string | null)[]; put: Put | null; choose: string | null }) {
  // Not `self.origin`: a page can write something else into that, and Adyen's frames do.
  // A frame without an address of its own is the shop's only when it may read the shop's page. Any other could be anyone's, and gets no card.
  const ofShop = (): string => { try { return window.top!.location.origin; } catch { return 'null'; } };
  const origin = location.origin === 'null' ? ofShop() : location.origin;
  if (put && origin !== put.origin) return null;
  // Not `window.parent`: a page can write something else into that too.
  const main = window.top === window, texts: string[] = [], elements: Element[] = [];
  const walk = (root: Document | ShadowRoot): void => {
    if (root === document) texts.push(document.body?.innerText ?? ''); else for (const child of Array.from(root.children)) texts.push((child as HTMLElement).innerText ?? '');
    for (const el of Array.from(root.querySelectorAll('*'))) { elements.push(el); if (el.shadowRoot) walk(el.shadowRoot); }
  };
  walk(document);
  const squeeze = (text: string): string => text.replace(/\s+/g, ' ').trim();
  // Lines and table cells stay apart, so that a quantity never runs into the price after it.
  const lines = (text: string): string => text.replace(/[^\S\n\t]+/g, ' ').replace(/ ?[\n\t]\s*/g, '\n').trim();
  const shown = (el: Element, width = 8, height = 4): boolean => { const box = el.getBoundingClientRect(); return box.width > width && box.height > height && getComputedStyle(el).visibility !== 'hidden'; };

  // Not `instanceof`: in Square's frame the fields come from another window.
  type Entry = HTMLInputElement | HTMLSelectElement;
  const isInput = (el: Element): el is HTMLInputElement => el.tagName === 'INPUT', isSelect = (el: Element): el is HTMLSelectElement => el.tagName === 'SELECT';
  const kinds: [string, RegExp, RegExp, RegExp][] = [
    ['month', /\bcc-exp-month\b/, /exp\w*mon|mon\w*exp|exp\w*mm$|(card|cc)\w*month/, /\bmonth|monat|\bmois\b|\bmes\b|\bmês\b|\bmese\b|maand|måned|månad|miesiąc|месяц|月|^mm$/i],
    ['year', /\bcc-exp-year\b/, /exp\w*y(ea)?r|y(ea)?r\w*exp|exp\w*yy$|(card|cc)\w*year/, /\byear|\bjahr|ann[ée]e|\baño\b|\bano\b|\banno\b|\bjaar\b|\bår\b|\brok\b|\bгод\b|年|^(yy|yyyy|jj|jjjj|aa|aaaa)$/i],
    ['exp', /\bcc-exp\b/, /expir|expdate|dateexp|^exp$|card\w*exp|^ccexp|exp\w*card|mmyy|valid(thru|until)/, /expir|\bexp\b|valid (thru|until|to)|\bm{1,2} ?[/.-] ?[yajråг]{2,4}\b|gültig bis|ablaufdatum|vencimiento|caducidad|validade|vencimento|scadenza|vervaldatum|udløb|utløp|utgång|ważności|срок действия|有効期限|有效期|유효/i],
    ['cvc', /\bcc-csc\b/, /cvc|cvv|cvn|csc$|cid$|sec(urity)?code|verification(value|code|number)|cardcode|kartenpruef/, /\bcvc|\bcvv|\bcvn|\bcsc\b|security code|card code|verification (code|number|value)|prüf(ziffer|nummer|code)|sicherheitscode|c[óo]digo de segur|code de sécurité|cryptogramme|codice di sicurezza|beveiligingscode|sikkerheds|säkerhetskod|kod bezpiecze|код безопасности|セキュリティ|安全码|보안/i],
    ['number', /\bcc-number\b/, /card(no|num|nr|number)|ccno|ccnum|^cc$|^pan$|kartennummer|numero(de|della)?(la)?(tarjeta|carte|cartao|carta)|numcarte/, /(card|karten|kaart|kort|cc)[ -]?(number|num\b|no\b|nr\b|nummer|numer)|(n[uú]mero|numéro|numer|номер|n[º°])\.? (de |del |della |da |do |di )?(la |l['’])?(tarjeta|carte|cart[ãa]o|carta|karty|карт)|カード番号|卡号|카드 ?번호|^[\dx•*·#]{4}([ -]?[\dx•*·#]{4}){3}$/i],
    ['type', /\bcc-type\b/, /card(type|brand)|cctype/, /card (type|brand)|kartentyp|kartenart|type de carte|tipo de (tarjeta|cart)/i],
    ['first', /\bcc-given-name\b/, /(card|cc)\w*first\w*name|holderfirst/, /(?!)/],
    ['last', /\bcc-family-name\b/, /(card|cc)\w*(last|sur)name|holderlast/, /(?!)/],
    ['name', /\bcc-name\b/, /cardholder|card\w*name|nameon|^cc\w*name|holdername|karteninhaber|titular/, /name on (the |your )?card|card ?holder|karteninhaber|titulaire|titular|intestatario|kaarthouder|kortholder|kortinnehav|kortinnehaver|posiadacz|владел|カード名義|持卡人/i],
    ['zip', /\bbilling postal-code\b/, /billing\w*(zip|post)/, /billing (zip|post)/i],
  ];
  const words = (el: Entry): string[] => {
    const root = el.getRootNode() as Document | ShadowRoot, by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => root.getElementById(id)?.textContent ?? '');
    return [el.getAttribute('placeholder') ?? '', el.getAttribute('aria-label') ?? '', ...by, ...Array.from(el.labels ?? []).map(label => label.textContent ?? ''), el.title].map(squeeze).filter(Boolean);
  };
  /** 2034, 34, 2034年 or Année 34. */
  const yearIn = (text: string): string | undefined => /^\D*(20\d\d|\d\d)(?!\d)/.exec(text)?.[1];
  const kindOf = (el: Entry): { kind: string; score: number } | null => {
    const fill = el.getAttribute('autocomplete') ?? '', names = [el.name, el.id].map(name => name.toLowerCase().replace(/[^a-z\d]/g, '')).filter(Boolean), said = words(el);
    // A gift card has a number too, and a birthday a month.
    if ([...names, ...said].some(text => /gift|voucher|coupon|loyal|reward|geschenk|gutschein|cadeau|regalo|birth|geburt|naiss|nacim/i.test(text))) return null;
    const alone = (kind: string): RegExp | null => main ? null : kind === 'name' ? /^(name|billingname|fullname)$/ : kind === 'zip' ? /^(postal|postalcode|zip|zipcode)$/ : kind === 'number' ? /^number$/ : null; // inside a card frame a short name is enough
    for (const [index, score] of [[1, 3], [2, 2], [3, 1]] as const) {
      const inside = index === 1 ? [fill] : index === 2 ? names : said;
      const all = kinds.filter(row => inside.some(text => row[index].test(text) || index === 2 && alone(row[0])?.test(text) || index === 1 && row[0] === 'zip' && !main && /\bpostal-code\b/.test(text))).map(row => row[0]);
      if (all.length === 0) continue;
      const kind = all.includes('month') && all.includes('year') ? 'exp' : all[0]!;
      // A list can't hold a whole date. The one with a number above twelve is the year.
      return { kind: kind === 'exp' && isSelect(el) ? Array.from(el.options).some(option => [option.text, option.value].some(text => { const year = yearIn(text); return year !== undefined && (year.length === 4 || Number(year) > 12); })) ? 'year' : 'month' : kind, score };
    }
    return null;
  };
  const inputs = elements.filter((el): el is Entry => isInput(el) && !/^(hidden|submit|button|image|checkbox|radio|file|search|email|color|range)$/.test(el.type) || isSelect(el));
  const found = inputs.filter(el => put?.value === '' || shown(el)).flatMap(el => { const kind = kindOf(el); return kind ? [{ el, ...kind }] : []; });
  if (found.some(({ kind }) => kind === 'number') && found.some(({ kind }) => kind === 'exp' || kind === 'year') && !found.some(({ kind }) => kind === 'cvc')) {
    // In a language that isn't in the list, the code is the short field after the date.
    const el = inputs.slice(1 + Math.max(...found.filter(({ kind }) => kind === 'exp' || kind === 'year').map(entry => inputs.indexOf(entry.el)))).find(next => isInput(next) && (next.maxLength === 3 || next.maxLength === 4) && shown(next) && !kindOf(next));
    if (el) found.push({ el, kind: 'cvc', score: 1 });
  }
  // Stripe marks expiry and code as hidden until the number is in, and so do others with fields that only a password manager should see.
  const marked = (el: Element): number => el.getAttribute('aria-hidden') === 'true' ? 1 : 0;
  const best = (kind: string) => found.filter(entry => entry.kind === kind).sort((a, b) => marked(a.el) - marked(b.el) || b.score - a.score)[0];

  const show = (el: Element): string => squeeze(isInput(el) ? el.value || el.alt : (el as HTMLElement).innerText || el.getAttribute('aria-label') || '');
  const matching = (all: Element[], text: string | null): { rank: number; hits: Element[] } => {
    const want = squeeze(text ?? '').toLowerCase(), letter = /[\p{L}\d]/u;
    const rank = (el: Element): number => {
      const label = show(el).toLowerCase(), at = label.indexOf(want);
      if (!want || at < 0) return 9;
      return label === want ? 0 : letter.test(label[at - 1] ?? '') || letter.test(label[at + want.length] ?? '') ? 9 : at === 0 ? 1 : 2;
    };
    const ranked = all.filter(el => shown(el, 0, 0)).map(el => ({ el, rank: rank(el) })), lowest = Math.min(9, ...ranked.map(entry => entry.rank));
    return { rank: lowest, hits: lowest === 9 ? [] : ranked.filter(entry => entry.rank === lowest).map(entry => entry.el) };
  };
  // Only what picks or unfolds something. Pressing any other button before the owner's yes could already do harm.
  const choices = elements.filter(el => el.matches('label, summary, [role=radio], [role=tab], [aria-expanded=false], input[type=radio]') && (el.tagName !== 'LABEL' || (el as HTMLLabelElement).control?.getAttribute('type') === 'radio'));
  if (choose !== null) {
    const [first] = matching(choices, choose).hits;
    (first as HTMLElement | undefined)?.click();
    return { chosen: first !== undefined };
  }

  const type = (el: Entry, value: string, hide: boolean): string => {
    if (value) el.setAttribute(`${mark}-typed`, put!.field);
    if (hide && isInput(el)) el.type = 'password'; // dots instead of digits, for a picture or a reading of the page by anyone else in this moment
    el.focus();
    (el as HTMLInputElement).select();
    document.execCommand(value ? 'insertText' : 'delete', false, value);
    return el.value;
  };
  const pick = (el: HTMLSelectElement, index: number): boolean => {
    if (index < 0) return false;
    el.focus();
    el.selectedIndex = index;
    for (const name of ['input', 'change']) el.dispatchEvent(new Event(name, { bubbles: true }));
    return true;
  };
  let done = false, left = 0;
  const target = put ? best(put.field)?.el : undefined;
  if (put && put.value === '') {
    // The second box of a split number has no name of its own, so what GBrain typed into is marked.
    for (const el of inputs) if ((el.getAttribute(`${mark}-typed`) === put.field || found.some(entry => entry.el === el && entry.kind === put.field)) && isInput(el) && el.value) {
      left += type(el, '', false).length;
      if (!el.value && el.type === 'password') el.type = 'text'; // so no password manager takes it for a sign-in
    }
    done = left === 0;
  } else if (put && target) {
    const { field, value } = put, digits = (text: string): string => text.replace(/\D/g, ''), hint = words(target).join(' ');
    if (isSelect(target)) {
      const options = Array.from(target.options), called = options.map(option => option.text.trim().toLowerCase().replace(/\.$/, ''));
      const names = field !== 'month' ? [] : [document.documentElement.lang, 'en'].flatMap(lang => (['long', 'short'] as const).flatMap(month => { try { return [new Intl.DateTimeFormat(lang || 'en', { month }).format(new Date(2000, Number(value) - 1, 1)).toLowerCase().replace(/\.$/, '')]; } catch { return []; } })); // silent-read-ok: a page can name a language that doesn't exist
      // The whole name first: in Czech, July begins with June. A part of it counts only where one option alone has it.
      const whole = options.findIndex((option, index) => Number(digits(option.text)) === Number(value) || names.includes(called[index]!));
      const partly = called.flatMap((option, index) => option.length > 2 && names.some(name => name.startsWith(option) || option.startsWith(name)) ? [index] : []), named = whole >= 0 ? whole : partly.length === 1 ? partly[0]! : -1;
      done = pick(target, field === 'month' ? named >= 0 ? named : options.length === 12 || options.length === 13 ? options.length - 13 + Number(value) : options.findIndex(option => Number(digits(option.value)) === Number(value))
        : field === 'year' ? options.findIndex(option => [option.text, option.value].some(text => yearIn(text)?.slice(-2) === value))
        : field === 'type' ? options.findIndex(option => new RegExp(value, 'i').test(`${option.text} ${option.value}`)) : -1);
    } else if (field === 'type') done = true; // the shop shows the brand there itself
    else if (field === 'number') {
      // Some forms split the number into boxes of four.
      const from = inputs.indexOf(target), boxes = [target];
      for (const next of inputs.slice(from + 1)) { if (target.maxLength < 3 || target.maxLength > 6 || boxes.reduce((room, box) => room + box.maxLength, 0) >= value.length || !isInput(next) || next.maxLength < 3 || next.maxLength > 6 || kindOf(next)?.kind === 'cvc') break; boxes.push(next); }
      let rest = value, typed = '';
      for (const box of boxes) { const part = boxes.length > 1 ? rest.slice(0, box.maxLength) : rest; typed += digits(type(box, part, true)); rest = rest.slice(part.length); }
      done = typed === value && (boxes.length === 1 || rest === '');
    } else if (field === 'exp' || field === 'month' || field === 'year') {
      const month = value.slice(0, 2), year = value.slice(-2), long = /([yajråг])\1{3}/i.test(hint) || field === 'year' && target.maxLength === 4;
      const tries = field === 'month' ? [value] : field === 'year' ? long || target.maxLength !== 2 && !/^[yajrг]{2}$/i.test(hint.trim()) ? [`20${value}`, value] : [value, `20${value}`]
        : long ? [`${month}/20${year}`, `${month}20${year}`, `${month}/${year}`] : [`${month}/${year}`, `${month}${year}`, `${month}/20${year}`];
      if (target.type === 'month') {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, `20${year}-${month}`);
        for (const name of ['input', 'change']) target.dispatchEvent(new Event(name, { bubbles: true }));
        done = target.value === `20${year}-${month}`;
      } else for (const attempt of tries) if (digits(type(target, attempt, true)) === digits(attempt)) { done = true; break; }
    } else if (field === 'cvc') done = digits(type(target, value, true)) === value;
    // What the shop filled in itself stays.
    else done = target.value !== '' || type(target, value, false) !== '';
  }

  const labels = wanted.slice(0, 2).map((text, index) => {
    const name = `${tag}-${index}`, { rank, hits } = matching(elements.filter(el => el.matches('button, input[type=submit], input[type=button], input[type=image], [role=button], a')), text);
    for (const el of elements) if (el.getAttribute(mark) === name) el.removeAttribute(mark);
    // A shop often shows the same button twice, above and below. Two with different texts are two different things.
    // Beside "Pay €50.00" there may be "Pay later with …", and only the first one names an amount.
    const texts = [...new Set(hits.map(show))], priced = texts.filter(text => /\d/.test(text)), label = texts.length === 1 ? texts[0]! : priced.length === 1 ? priced[0]! : null;
    if (label !== null) { const same = hits.filter(el => show(el) === label); (same.find(el => !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true') ?? same[0]!).setAttribute(mark, name); }
    return { rank, label, able: hits.some(el => show(el) === label && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true') };
  });
  const card = new Set<Element>(found.map(({ el }) => el));
  const filled = elements.filter(el => el.matches('input, select, textarea') && !card.has(el) && shown(el) && !/^(password|submit|button|search)$/.test((el as HTMLInputElement).type))
    .map(el => { const field = el as HTMLInputElement; return `${field.name}=${/^(checkbox|radio)$/.test(field.type) ? String(field.checked) + field.value : field.value}`; });
  // What could be a card number that stands here for anyone to see, in a field or as text: some shops draw a card with it beside the form.
  const digits = [...texts, ...inputs.map(el => el.value)].flatMap(text => text.match(/\d(?:[\s-]{0,3}\d){11,}/g) ?? []).map(run => run.replace(/\D/g, ''));
  const holds = inputs.some(el => isInput(el) && el.value !== '' && /^(number|cvc|exp|month|year)$/.test(el.getAttribute(`${mark}-typed`) ?? ''));
  // Something that turns, or dots that move side by side: the shop is still at it.
  const endless = document.getAnimations().flatMap(({ playState, effect }) => playState === 'running' && effect?.getTiming().iterations === Infinity && effect instanceof KeyframeEffect && effect.target && shown(effect.target, 2, 2)
    ? [{ el: effect.target, turns: effect.getKeyframes().some(frame => /rotate/.test(`${frame.transform} ${'rotate' in frame ? 'rotate' : ''}`)) }] : []);
  const small = (el: Element): boolean => { const box = el.getBoundingClientRect(); return box.width <= 40 && box.height <= 60; };
  const busy = elements.some(el => el.matches('[aria-busy=true], [role=progressbar], progress') && shown(el)) || endless.some(({ el, turns }) => turns && shown(el) || small(el) && endless.some(other => other.el !== el && small(other.el) && other.el.parentElement === el.parentElement));
  const fields = Object.fromEntries(kinds.flatMap(([kind]) => { const entry = best(kind); return entry ? [[kind, entry.score]] : []; })) as Partial<Record<string, number>>;
  return { origin, bare: location.origin === 'null', page: location.href, main, visible: main || innerWidth > 30 && innerHeight > 8, text: lines(texts.join('\n')), filled: filled.join('\n'), labels, fields, done, left, digits, holds, busy, choice: matching(choices, wanted[2] ?? null).hits.length > 0,
    big: elements.filter(el => el.tagName === 'IFRAME' && shown(el, 239, 239)).length };
}
type Read = Extract<NonNullable<ReturnType<typeof inFrame>>, { origin: string }>;

/**
 * Runs in the button's frame right before the click. Says whether the button can be pressed, and lets only the first press
 * through: two presses can be two payments. Aside presses the button even when asked for a trial click, so never use one.
 */
function readyForOneClick({ mark, name }: { mark: string; name: string }): 'no' | 'mouse' | 'pressed' {
  const find = (root: Document | ShadowRoot): HTMLElement | null => {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) { if (el.getAttribute(mark) === name) return el; const inside = el.shadowRoot && find(el.shadowRoot); if (inside) return inside; }
    return null;
  };
  const button = find(document);
  if (!button || (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true') return 'no';
  let pressed = 0;
  window.addEventListener('click', event => {
    if (!event.composedPath().includes(button)) return;
    if (pressed > 0 && Date.now() - pressed < 15_000) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    pressed = Date.now();
  }, true);
  button.scrollIntoView({ block: 'center' });
  const box = button.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (hit && button.contains(hit)) return 'mouse';
  // A chat bubble or a cookie notice lies on it.
  setTimeout(() => button.click(), 0);
  return 'pressed';
}

/** The mark on the buttons. The shop's page can read it, and it opens nothing. */
const newTag = (): string => toBase64url(sha256(bytes(`${Math.random()}${Date.now()}${Math.random()}`))).slice(0, 12);

/** Reads the whole checkout as it is now, with every frame in it. Once GBrain has `begun` to fill it in, the number may be out of sight. */
async function look(page: Page, { buttons, form }: { buttons: Buttons; form: CurrencyForm }, amount: number, tag: string, begun = false): Promise<Seen | null> {
  const all: { frame: Frame; read: Read }[] = [];
  for (const frame of page.frames()) {
    const read = await quietly(() => frame.evaluate(inFrame, { mark: MARK, tag, wanted: [buttons.pay, buttons.next, buttons.choice], put: null, choose: null }));
    if (read && 'origin' in read && read.visible) all.push({ frame, read: read.origin === 'null' ? { ...read, fields: {} } : read });
  }
  // Aside gives out the same frame as another object each time, so only the frame itself can say that it is the page.
  const top = all.find(({ read }) => read.main)?.read;
  if (!top) return null;
  // A label alone is only a card number with an expiry date somewhere, unless the card form is all there is to look for.
  const dated = all.some(({ read }) => read.fields.exp || read.fields.month);
  const numbers = all.filter(({ read }) => (read.fields.number ?? 0) > 1 || read.fields.number && (dated || !buttons.choice)).sort((a, b) => b.read.fields.number! - a.read.fields.number!);
  const number = numbers.find(({ read }) => read.fields.exp || read.fields.month) ?? numbers[0] ?? (begun ? all.find(({ read }) => read.fields.exp || read.fields.month || read.fields.year || read.fields.cvc) : undefined), fields: Partial<Record<Field, Place>> = {};
  if (number) for (const field of ['number', 'type', 'exp', 'month', 'year', 'cvc', 'name', 'first', 'last', 'zip'] as Field[]) {
    // The parts of one form lie in frames of the same kind, so between two that look equally right, that decides.
    const from = ({ read }: { read: Read }): number => Number(read.origin === number.read.origin), alike = ({ read }: { read: Read }): number => Number(read.bare === number.read.bare);
    const holder = number.read.fields[field] ? number : field === 'number' ? undefined
      : all.filter(({ read }) => read.fields[field]).sort((a, b) => from(b) - from(a) || b.read.fields[field]! - a.read.fields[field]! || alike(b) - alike(a))[0];
    if (holder) fields[field] = { frame: holder.frame, origin: holder.read.origin };
  }
  if (fields.exp) { delete fields.month; delete fields.year; }
  if (fields.first && fields.last) delete fields.name; else { delete fields.first; delete fields.last; }
  let same_name = false;
  const button = (index: number): Pressable | null => {
    const lowest = Math.min(9, ...all.map(({ read }) => read.labels[index]!.rank)), hits = all.filter(({ read }) => read.labels[index]!.rank === lowest);
    if (lowest === 9) return null;
    const best = hits.find(({ read }) => read.main) ?? hits[0]!, { label, able } = best.read.labels[index]!;
    if (label === null) same_name = true;
    return label === null ? null : { frame: best.frame, label, able };
  };
  const pay = button(0), next = buttons.next ? button(1) : null;
  const goes_to = [...new Set((['number', 'exp', 'month', 'year', 'cvc'] as Field[]).flatMap(field => fields[field] ? [fields[field].origin] : []))].sort();
  return { origin: top.origin, page: top.page, filled: toBase64url(sha256(bytes(top.filled))), big: top.big, fields, goes_to, pay, next, same_name, choice: all.some(({ read }) => read.choice), busy: all.some(({ read }) => read.busy),
    card_field: all.some(({ read }) => ['number', 'type', 'exp', 'month', 'year', 'cvc', 'name', 'first', 'last'].some(field => read.fields[field])), said: all.filter(({ read }) => read.origin === top.origin).flatMap(({ read }) => read.text.split('\n')).filter(Boolean),
    total: findTotal(pay?.label ?? '', all.map(({ read }) => read.text).join('\n'), form, amount) };
}
const flaw = (seen: Seen, buttons: Buttons): string | null => !seen.fields.number ? 'no_card_form' : buttons.next && seen.pay && (seen.pay.able || seen.pay.label === seen.next?.label) ? 'next_not_needed' : (buttons.next ? seen.next : seen.pay) ? null : seen.same_name ? 'more_than_one_pay_button' : 'no_pay_button';

/** Higher amounts that weren't there before the yes. */
const added = ({ total }: Seen, known: Total): number[] => 'missing' in total ? [] : total.higher.filter(amount => !known.higher.includes(amount));
/**
 * Offers that take turns are not part of the bill, and a bill can change twice. So a new higher amount is watched until it
 * is gone, and one that stays is a changed bill. On a page that showed higher amounts before the yes already, and told
 * the owner so, a third one after two that went again is an offer too. Null while that is open.
 */
const steady = (looks: Seen[], known: Total): Seen | null => {
  const now = looks[looks.length - 1]!, fresh = added(now, known);
  if (fresh.length === 0 || looks.length > 12 || 'missing' in now.total || now.total.on_button) return now;
  const gone = new Set(looks.flatMap(look => added(look, known)).filter(amount => !fresh.includes(amount)));
  return known.higher.length > 0 && gone.size > 1 ? { ...now, total: { ...now.total, higher: now.total.higher.filter(amount => !fresh.includes(amount)) } } : null;
};
/** Looks twice, and longer when there is a new higher amount. */
async function lookTwice(page: Page, input: LookInput, tag: string, known: Total): Promise<Seen | null> {
  const looks: Seen[] = [];
  for (let count = 0; count < 13; count++) {
    if (count > 0) await sleep(count === 1 ? 300 : 700);
    const now = await quietly(() => look(page, input, input.snapshot.amount_minor, tag, true));
    if (now) looks.push(now); else if (count > 0) return null;
    const done = now && count > 0 ? steady(looks, known) : null;
    if (done) return done;
  }
  return null;
}

/** Waits until the checkout is complete and what matters in it has stopped changing. A countdown or an advert may go on. */
async function settled(page: Page, input: { buttons: Buttons; form: CurrencyForm }, amount: number, tag: string, known: Total | null): Promise<Seen | null> {
  let before = '', same = 0, seen: Seen | null = null, chosen = false;
  const looks: Seen[] = [];
  const began = Date.now();
  for (; Date.now() - began < 25_000; await sleep(700)) {
    seen = await quietly(() => look(page, input, amount, tag)) ?? null;
    if (seen && !seen.fields.number && input.buttons.choice && !chosen && !('missing' in seen.total)) {
      for (const frame of page.frames()) { const answer = await quietly(() => frame.evaluate(inFrame, { mark: MARK, tag, wanted: [], put: null, choose: input.buttons.choice })); if (answer && 'chosen' in answer && answer.chosen) { chosen = true; break; } }
      continue;
    }
    if (!seen || flaw(seen, input.buttons)) { before = ''; continue; }
    const now = JSON.stringify([seen.origin, seen.filled, seen.pay?.label, 'missing' in seen.total ? 0 : seen.total.times, seen.goes_to]);
    same = now === before ? same + 1 : 0;
    looks.push(seen);
    before = now;
    if (same >= 2 && (!('missing' in seen.total) || Date.now() - began > 10_000)) { // a total is often the last to load
      if (!known) { // every higher amount that showed up meanwhile, so that he is told, and none of them counts as new later
        const { total } = seen, higher = [...new Set(looks.flatMap(look => 'missing' in look.total ? [] : look.total.higher))];
        return 'missing' in total || higher.length === 0 || total.on_button ? seen : { ...seen, total: { ...total, higher, notes: [...new Set([...total.notes, 'higher_amounts' as const])] } };
      }
      const now = steady(looks.slice(-1 - same), known);
      if (now) return now;
    }
  }
  return seen;
}

/** Only of a page that never had the card in it: once it has, a shop can draw it in ways no program reads. */
const picture = async (page: Page): Promise<void> => { const image = await quietly(() => page.screenshot({ type: 'jpeg', quality: 60 })); if (image) await quietly(async () => display(image)); };
/** Whether the card can still be seen anywhere in the tab. */
async function cardInSight(page: Page, number: string): Promise<boolean> {
  const reads = await Promise.all(page.frames().map(frame => quietly(() => frame.evaluate(inFrame, { mark: MARK, tag: '-', wanted: [], put: null, choose: null }))));
  return reads.some(read => read && 'origin' in read && read.visible && (read.holds || read.digits.some(run => run.includes(number))));
}
const close = async (page: Page): Promise<void> => { await quietly(() => closeTab(page)); };

const store = globalThis as unknown as { gbrainPay?: { runs: Map<string, Run>; prepare: typeof prepare; pay: typeof pay; lookAgain: typeof lookAgain; drop: typeof drop } };
const runs: Map<string, Run> = store.gbrainPay?.runs ?? new Map();

/** Opens the checkout, reads it and makes the one-time key. Nothing is filled in. */
async function prepare(input: PrepareInput): Promise<Record<string, unknown>> {
  const earlier = runs.get(input.id);
  if (earlier?.used) return { code: 'already_used' };
  if (earlier) { runs.delete(input.id); await close(earlier.page); }
  const page = await quietly(() => openTab(input.url));
  if (!page) return { code: 'page_not_readable' };
  const seen = await settled(page, input, input.amount_minor, newTag(), null), wrong = seen ? flaw(seen, input.buttons) : 'page_not_readable';
  // A picture only of a checkout. Any other page, a signed-in one for instance, is nobody's business here.
  if (!seen || wrong) { await close(page); return { code: wrong }; }
  await picture(page);
  const { total } = seen;
  if ('missing' in total) { await close(page); return total.instead === null ? { code: 'no_total' } : { code: 'other_total', amount_minor: total.instead }; }
  // Two halves, so that neither the shop's page nor whoever carries this call knows the key.
  const half = await quietly(() => page.evaluate(() => Array.from(crypto.getRandomValues(new Uint8Array(32))), null));
  if (!half || half.length !== 32) { await close(page); return { code: 'page_not_readable' }; }
  const secret = hkdf(sha256, new Uint8Array([...half, ...fromBase64url(input.seed)]), undefined, bytes('gbrain-browser-key-1'), 32);
  runs.set(input.id, { page, said: new Set(seen.said.map(lineKey)), complaints: new Set(), refused: false, trouble: false, secret, used: false, frames: seen.big, total, finished: false });
  return { code: 'ready', shop: seen.origin, page: seen.page, button: seen.pay?.label ?? input.buttons.pay, card_goes_to: seen.goes_to, notes: total.notes satisfies TotalNote[], filled_sha256: seen.filled, browser_key: toBase64url(x25519.getPublicKey(secret)) };
}

function open(run: Run, snapshot: PurchaseSnapshot, sealed: SealedCard): CardForBrowser {
  const digest = sha256(bytes(canonicalSnapshot(snapshot)));
  const key = hkdf(sha256, x25519.getSharedSecret(run.secret, fromBase64url(sealed.key)), digest, bytes(SEAL_KEY_INFO), 32);
  return JSON.parse(new TextDecoder().decode(gcm(key, fromBase64url(sealed.iv), digest).decrypt(fromBase64url(sealed.data)))) as CardForBrowser;
}

/** Types into one card field, or empties it. Undefined when the frame belongs to someone else by now. */
async function type(place: Place, field: Field, value: string): Promise<Read | undefined> {
  const answer = await quietly(() => place.frame.evaluate(inFrame, { mark: MARK, tag: '-', wanted: [], put: { origin: place.origin, field, value }, choose: null }));
  return answer && 'origin' in answer ? answer as Read : undefined;
}
async function empty(fields: Partial<Record<Field, Place>>): Promise<void> {
  for (const field of ['number', 'cvc', 'exp', 'month', 'year'] as Field[]) { const place = fields[field]; if (place) await type(place, field, ''); }
}

/**
 * Presses a button once, as soon as the shop lets it be pressed. `was_able` says that it could be pressed before the last
 * card field was in. When it can't any more, the shop has sent the order off by itself, and pressing it could pay twice.
 */
async function press(page: Page, input: LookInput, which: 0 | 1, tag: string, was_able: boolean, known: Total, wrong: (now: Seen | null) => string | null): Promise<string> {
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(400)) {
    const seen = await lookTwice(page, input, tag, known), button = which === 0 ? seen?.pay : seen?.next;
    if (was_able && seen && !button?.able) return 'sent';
    if (!button) continue;
    const changed = wrong(seen);
    if (changed) return changed;
    const how = await quietly(() => button.frame.evaluate(readyForOneClick, { mark: MARK, name: `${tag}-${which}` }));
    if (how === 'no') continue;
    if (how === 'mouse') await quietly(() => button.frame.locator(`[${MARK}="${tag}-${which}"]`).click({ timeout: 5000 }));
    return 'pressed';
  }
  return 'button_not_ready';
}

/** What the tab shows now. Only the shop's own page with this total, at rest and without anything of the checkout, counts as an order, and only when it says so. */
async function outcome(page: Page, input: LookInput, run: Run): Promise<'order' | 'other_window' | 'checkout' | 'elsewhere' | 'unreadable'> {
  const { snapshot, buttons } = input, seen = await quietly(() => look(page, { ...input, buttons: { ...buttons, pay: snapshot.button, next: null } }, snapshot.amount_minor, newTag()));
  if (!seen) return 'unreadable';
  if (seen.origin !== snapshot.shop) return 'elsewhere';
  const lines = newLines(seen, run);
  hear(lines, run);
  if (seen.big > run.frames) return 'other_window';
  if (seen.fields.number || seen.pay || seen.same_name || seen.choice) return 'checkout';
  if ('missing' in seen.total || seen.busy || seen.fields.exp || seen.fields.cvc || owes(seen.said) || run.refused || run.trouble) return 'unreadable';
  const path = (url: string): string => url.split(/[?#]/)[0]!;
  return (path(seen.page) !== path(snapshot.page) ? isOrder(lines) : verdict(lines) === 'thanks' && !seen.card_field) ? 'order' : 'unreadable';
}
/** What the shop's page says that it didn't say before the card was in. */
const newLines = (seen: Seen, run: Run): string[] => seen.said.filter(line => !run.said.has(lineKey(line)));
/** Remembers a refusal and any other error. What the emptied form asks for is neither, unless it says that the card was declined. */
const hear = (lines: string[], run: Run): void => {
  const heard = lines.filter(line => !run.complaints.has(lineKey(line)) || isDeclined(line));
  run.refused ||= isRefusal(heard);
  run.trouble ||= isTrouble(heard);
};

/**
 * A page that says it is still working on the payment looks like an order too, so it has to stay as it is for a while.
 * So does a review page, so with a step before the last button only a page after that one can be the order.
 *
 * Only the tab in which GBrain paid is looked at. The checkout's address in a new tab can show the page of an earlier order.
 */
async function orderShown(input: LookInput, run: Run): Promise<Confirmation | null> {
  const { page } = run;
  if (input.buttons.next && !run.finished) return null;
  const read = () => quietly(() => page.evaluate(() => `${location.href}\n${document.body.innerText.replace(/\d/g, '')}`, null)); // a countdown may go on
  let before: string | undefined;
  for (let seconds = 0; seconds <= 6; seconds++, await sleep(1000)) {
    if (await outcome(page, input, run) !== 'order') return null;
    const now = await read();
    if (seconds > 0 && now !== before) return null;
    before = now;
  }
  const seen = await quietly(() => look(page, input, input.snapshot.amount_minor, newTag()));
  return confirmation(seen?.origin === input.snapshot.shop ? newLines(seen, run) : []);
}

/** The shop's sentence and its order number, as far as they can't hold the card. Without the card, as in a later look, no long number gets out. */
const confirmed = ({ says, order_number }: Confirmation, number = '', cvc = ''): { shop_says?: string; order_number?: string } => {
  const clean = (text: string | null): string | null => text && !/\d(?:[\s-]{0,3}\d){11,}/.test(text.normalize('NFKC')) ? forOwner([text], number, cvc) : null, sentence = clean(says), order = clean(order_number);
  return { ...(sentence ? { shop_says: sentence.slice(0, 200) } : {}), ...(order ? { order_number: order } : {}) };
};

/** Loads the checkout again, compares shop and total with what the owner approved, fills, clicks once and empties the fields. */
async function pay(input: PayInput): Promise<Record<string, unknown>> {
  const { snapshot, buttons } = input, run = runs.get(snapshot.id), began = Date.now();
  if (!run) return { code: 'browser_restarted' };
  if (run.used) return { code: 'already_used' };
  run.used = true;
  const { page } = run, tag = newTag();
  let card: CardForBrowser;
  try { card = open(run, snapshot, input.sealed); } catch { await close(page); return { code: 'card_not_readable' }; } finally { run.secret.fill(0); }
  if (cardFlaw(card) || card.cvc.length !== codeLength(card.number)) { await close(page); return { code: 'card_not_valid' }; }
  await quietly(() => page.goto(snapshot.page, { timeout: 25_000 }));
  if (snapshot.page.includes('#')) await quietly(() => page.reload({ timeout: 25_000 })); // to the same address with a # it only jumps
  const look1 = await settled(page, input, snapshot.amount_minor, tag, run.total);
  // The page may show the total as an item's price too, so the total is there only when it is there as often as before.
  const differs = (now: Seen | null | undefined, later = false): string | null => {
    if (!now) return 'page_not_readable';
    if (now.origin !== snapshot.shop) return 'changed_shop';
    const { total } = now;
    if ('missing' in total || added(now, run.total).length > 0 || total.on_button && !run.total.on_button && total.higher.length > 0 || total.notes.some(note => !snapshot.notes.includes(note))) return 'changed_total'; // what he wasn't told to look at
    if (!later && !total.on_button && (run.total.on_button || total.times < run.total.times)) return 'changed_total';
    return now.goes_to.some(origin => !snapshot.card_goes_to.includes(origin)) ? 'changed_card_form' : null;
  };
  const first = look1?.origin !== snapshot.shop ? differs(look1) : flaw(look1, buttons) ?? differs(look1) ?? (look1.filled !== snapshot.filled_sha256 ? 'changed_filled' : null);
  if (first || !look1) { if (look1?.origin === snapshot.shop) await picture(page); await close(page); return { code: first ?? 'page_not_readable' }; }
  if (Date.now() > Date.parse(snapshot.expires_at)) { await close(page); return { code: 'too_late' }; }

  let { fields } = look1, complete = false;
  const { number, cvc } = card;
  const learn = (now: Seen | null | undefined): void => { for (const line of now?.said ?? []) run.said.add(lineKey(line)); };
  learn(look1);
  const read = () => quietly(() => look(page, input, snapshot.amount_minor, newTag()));
  /** Empties the fields. What the form says about that, such as "Enter a card number", is no answer to the payment. */
  const clear = async (): Promise<void> => {
    const before = await read();
    await empty(fields);
    await sleep(300);
    const now = await read(), known = new Set(before?.said.map(lineKey));
    if (before && now?.page === before.page) for (const line of now.said) if (!known.has(lineKey(line))) run.complaints.add(lineKey(line));
  };
  /** The shop's own words, once the fields are empty. */
  const says = async (): Promise<{ shop_says?: string }> => {
    const now = await read(), lines = now?.origin === snapshot.shop ? newLines(now, run) : [];
    hear(lines, run);
    const text = lines.length > 0 ? forOwner(lines.filter(line => !run.complaints.has(lineKey(line)) || isAnswer(line)), number, cvc) : null;
    return text ? { shop_says: text } : {};
  };
  const stop = async (code: string): Promise<Record<string, unknown>> => {
    await clear();
    if (complete) await sleep(3000);
    const left = await outcome(page, input, run) !== 'checkout', unsure = complete || left, said = unsure ? await says() : {};
    await close(page);
    return unsure ? { code: 'unknown', still_open: !left, refused: run.refused, ...said } : { code };
  };
  let able = false;
  const keep = (now: Seen | null | undefined): void => {
    if (now?.fields.month && !now.fields.exp) delete fields.exp; // some swap one field for two lists once they know the brand
    if (now?.fields.exp) { delete fields.month; delete fields.year; }
    fields = { ...fields, ...now?.fields };
    if (!complete) learn(now);
  };
  const moved = async (): Promise<string | null> => { await sleep(300); const now = await lookTwice(page, input, tag, run.total); keep(now); able = (buttons.next ? now?.next : now?.pay)?.able ?? false; return differs(now); };
  const put = async (field: Field, value: string): Promise<string | null> => {
    const place = fields[field];
    if (!place || !value) return null;
    if (['number', 'exp', 'month', 'year', 'cvc'].includes(field) && !snapshot.card_goes_to.includes(place.origin)) return 'changed_card_form';
    const typed = await type(place, field, value);
    return !typed ? 'changed_card_form' : typed.done || ['type', 'name', 'first', 'last', 'zip'].includes(field) ? null : 'fill_failed';
  };
  const refused = await put('type', brandWords(number)) ?? await put('number', number);
  if (refused) return stop(refused);
  // Many forms show the date and the code only once the number is in.
  const until = async (there: () => unknown): Promise<void> => {
    for (const end = Date.now() + 4000; ; await sleep(400)) { keep(await quietly(() => look(page, input, snapshot.amount_minor, tag, true))); if (there() || Date.now() > end) return; }
  };
  await until(() => (fields.exp || fields.month) && fields.cvc);
  if (!fields.exp && !fields.month) return stop('no_date_field');
  const grown = await moved();
  if (grown) return stop(grown);
  const names = card.name.split(' '), last = names.length > 1 ? names.pop()! : card.name;
  for (const [field, value] of [['name', card.name], ['first', names.join(' ')], ['last', last], ['zip', card.zip]] as [Field, string][]) await put(field, value);
  const before = await moved();
  let was_able = able;
  if (before) return stop(before);
  // From here on a shop can send the order off by itself, and nobody knows for certain that nothing was paid. Some don't need the code for that.
  complete = true;
  for (const [field, value] of [['exp', card.exp], ['month', card.exp.slice(0, 2)], ['year', card.exp.slice(2)], ['cvc', card.cvc]] as [Field, string][]) {
    let failed = await put(field, value);
    if (field === 'month' && !failed && fields.month && !fields.year) { await until(() => fields.year); failed = fields.year ? await moved() : 'no_date_field'; }
    if (field === 'year' && !failed) { await until(() => fields.cvc); if (fields.cvc) failed = await moved(); } // some show the code only after the date
    if (failed) return stop(failed);
    was_able ||= able;
  }
  card = { number: '', exp: '', cvc: '', name: '', zip: '' };
  await sleep(1000);
  let how = await press(page, input, buttons.next ? 1 : 0, tag, was_able, run.total, now => differs(now));
  if (how !== 'pressed' && how !== 'sent') return stop(how);
  if (buttons.next && how === 'pressed') {
    const last = { ...input, buttons: { ...buttons, next: null } };
    let there: Seen | null = null;
    for (const end = Date.now() + 20_000; Date.now() < end && !there?.pay; await sleep(700)) there = await quietly(() => look(page, last, snapshot.amount_minor, tag)) ?? null;
    // Without a last button nobody knows: the one before it may have paid, or the shop still waits for one that has another name.
    if (there?.pay) { how = await press(page, last, 0, tag, false, run.total, now => differs(now, true)); if (how !== 'pressed') return stop(how); run.finished = true; }
  }
  let end: Awaited<ReturnType<typeof outcome>> = 'unreadable';
  const started = Date.now();
  // The form's own code reads the fields in the moment of the click. Three seconds later nothing needs them any more.
  await sleep(3000);
  await clear();
  // Aside ends a call after 120 seconds.
  for (; Date.now() - started < input.wait_ms && Date.now() - began < 88_000; await sleep(1000)) {
    end = await outcome(page, input, run);
    const order = end === 'order' ? await orderShown(input, run) : null;
    if (order) return { code: 'confirmed', ...confirmed(order, number, cvc) };
    if ((end === 'other_window' || end === 'elsewhere') && Date.now() - started > 4000) { if (run.refused) break; return { code: 'bank' }; }
  }
  // The tab stays for the owner to look at, but not with the card in it.
  if (await cardInSight(page, number)) { await clear(); await sleep(200); if (await cardInSight(page, number)) await close(page); }
  const said = await says();
  return { code: 'unknown', still_open: end === 'checkout', refused: run.refused, ...said };
}

/** After the bank or an unclear end: looks at the open tab once more. It never clicks. */
async function lookAgain(input: LookInput): Promise<Record<string, unknown>> {
  const run = runs.get(input.snapshot.id);
  if (!run) return { code: 'unknown' };
  const order = await orderShown(input, run);
  if (order) return { code: 'confirmed', ...confirmed(order) };
  const now = await outcome(run.page, input, run);
  return run.refused ? { code: 'unknown', refused: true } : { code: now === 'other_window' || now === 'elsewhere' ? 'bank' : 'unknown' };
}

/** Closes the tab of a purchase that is not going to be paid. After a yes it stays, because the bank may be asking there. */
async function drop({ id }: { id: string }): Promise<Record<string, unknown>> {
  const run = runs.get(id);
  if (run && !run.used) { runs.delete(id); await close(run.page); }
  return { code: 'dropped' };
}

const answering = <A>(run: (input: A) => Promise<Record<string, unknown>>) => async (input: A): Promise<Record<string, unknown>> => {
  let answer: Record<string, unknown>;
  try { answer = await run(input); } catch { answer = { code: 'browser_failed' }; } // silent-read-ok: the text of the error can hold a field's content
  console.log(ANSWER + JSON.stringify(answer));
  return answer;
};
store.gbrainPay = { runs, prepare: answering(prepare), pay: answering(pay), lookAgain: answering(lookAgain), drop: answering(drop) };
