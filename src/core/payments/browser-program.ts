/**
 * The part of a card payment that runs inside the Aside browser's script area, outside the shop's page. It is bundled
 * into `browser-program.generated.ts` by `bun run build:payment-browser` and sent there as text.
 *
 * Nothing in here may let a card number out: every answer is one of the fixed codes below, and an error text of the
 * browser is dropped, because Aside writes the content of a field into it.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ANSWER } from './answer.ts';
import { amountsIn, canonicalSnapshot, isTestCard, SEAL_KEY_INFO, type CardForBrowser, type CurrencyForm, type PurchaseSnapshot, type SealedCard } from './shared.ts';

interface Locator { click(o?: object): Promise<unknown> }
interface Frame { evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<Awaited<T>> }
interface Page extends Frame { locator(selector: string): Locator; frames(): Frame[]; mainFrame(): Frame; goto(url: string, o?: object): Promise<unknown>; screenshot(o?: object): Promise<unknown> }
declare const openTab: (url: string) => Promise<Page>;
declare const closeTab: (page: Page) => Promise<void>;
declare const sleep: (ms: number) => Promise<void>;
declare const display: (image: unknown) => unknown;

/** The payment companies whose own card frames get filled. A card field anywhere else is refused. */
const CARD_FRAME_ORIGINS = ['https://js.stripe.com', 'https://checkout.pci.shopifyinc.com', 'https://checkout.shopifycs.com'];
const MARK = 'data-gbrain-pay';
type Field = 'number' | 'exp' | 'cvc' | 'name' | 'zip';
/** The frame of a card field and the payment company it belonged to when it was found. */
type Place = { frame: Frame; origin: string };
type Seen = { ok: true; origin: string; page: string; text: string; button: string; amounts: number[]; frames: string[]; fields: Partial<Record<Field, Place>> } | { ok: false; code: string };
export interface PrepareInput { id: string; url: string; button: string; amount_minor: number; form: CurrencyForm; seed: string }
export interface PayInput { snapshot: PurchaseSnapshot; form: CurrencyForm; sealed: SealedCard; wait_ms: number }
export interface LookInput { snapshot: PurchaseSnapshot; form: CurrencyForm }
interface Run { page: Page; secret: Uint8Array; used: boolean; frames: number; button: string }

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const toBase64url = (value: Uint8Array): string => btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (value: string): Uint8Array => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
const quietly = async <T>(run: () => Promise<T>): Promise<T | undefined> => { try { return await run(); } catch { return undefined; } }; // silent-read-ok: an error text of the browser can hold a field's content
const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Runs inside a frame. Without `put` it says which card fields are there. With `put` it types one value into one field,
 * and does it in the same step in which it checks whose frame this is: a shop can swap a payment company's frame for its
 * own at any moment, also between a check and a separate filling. It leaves no mark that a page could read.
 */
function inFrame({ put }: { put: { origin: string; field: string; value: string; hide: boolean } | null }) {
  if (put && location.origin !== put.origin) return null;
  const shown = (el: Element): boolean => { const box = el.getBoundingClientRect(); return box.width > 8 && box.height > 4 && getComputedStyle(el).visibility !== 'hidden' && el.getAttribute('aria-hidden') !== 'true'; };
  const kinds: [string, RegExp, RegExp][] = [
    ['number', /\bcc-number\b/, /^(card-?_?number|number)$/i], ['exp', /\bcc-exp\b/, /^(exp-date|cardExpiry|expiry)$/i],
    ['cvc', /\bcc-csc\b/, /^(cvc|cardCvc|verification_value)$/i], ['name', /\bcc-name\b/, /^(name|billingName)$/i], ['zip', /\bpostal-code\b/, /^(postal|postalCode)$/i],
  ];
  const emptying = put?.value === '', fields: string[] = [], own: string[] = [], found: HTMLInputElement[] = [];
  for (const el of Array.from(document.querySelectorAll('input'))) {
    if (el.type === 'hidden' || !shown(el) && !emptying) continue;
    const kind = kinds.find(([, filled, named]) => filled.test(el.autocomplete || el.getAttribute('autocomplete') || '') || named.test(el.name));
    if (!kind) continue;
    fields.push(kind[0]);
    // On a shop's own page a field called "number" may well be a house number.
    if (/^cc-(number|csc)$/.test(el.autocomplete) || /card/i.test(el.name) && (kind[0] === 'number' || kind[0] === 'cvc')) own.push(kind[0]);
    if (put && kind[0] === put.field) found.push(el);
  }
  if (put && !emptying && found.length !== 1) return null;
  if (put) for (const el of found) {
    // Dots instead of digits, for a screenshot or a reading of the page by anyone else in this moment.
    if (put.hide) el.type = 'password';
    el.focus();
    el.select();
    document.execCommand(emptying ? 'delete' : 'insertText', false, put.value);
    if (emptying && !el.value && el.type === 'password') el.type = 'text'; // so no password manager takes it for a sign-in
  }
  const typed = found.map(el => el.value).join('');
  return { origin: location.origin, fields, own, digits: typed.replace(/\D/g, '').length, left: typed.length };
}

/** Runs in the shop's page. */
function inPage({ mark, tag, wanted }: { mark: string; tag: string; wanted: string }) {
  const squeeze = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const shown = (el: Element): boolean => { const box = el.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const label = (el: Element): string => squeeze(el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText ?? '');
  const want = squeeze(wanted).toLowerCase();
  const buttons = Array.from(document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')).filter(el => {
    const text = label(el).toLowerCase();
    return shown(el) && (text === want || text.startsWith(`${want} `));
  });
  if (buttons.length === 1) buttons[0]!.setAttribute(mark, `${tag}-pay`);
  const filled = Array.from(document.querySelectorAll('input, select, textarea')).filter(el => shown(el) && !['password', 'submit', 'button'].includes((el as HTMLInputElement).type))
    .map(el => { const field = el as HTMLInputElement; return `${field.name}=${field.type === 'checkbox' || field.type === 'radio' ? String(field.checked) + field.value : field.value}`; });
  const big = Array.from(document.querySelectorAll('iframe')).filter(el => { const box = el.getBoundingClientRect(); return shown(el) && box.width >= 240 && box.height >= 240; }).length;
  return { origin: location.origin, page: location.href.split('#')[0]!, text: squeeze(document.body.innerText), filled: filled.join('\n'), button: buttons.length === 1 ? label(buttons[0]!) : null, buttons: buttons.length, big };
}

/**
 * Runs in the shop's page right before the click. Says whether the button can be pressed, and lets only the first press
 * through: two presses can be two payments. Aside presses the button even when asked for a trial click, so never use one.
 */
function readyForOneClick({ selector }: { selector: string }): boolean {
  const button = document.querySelector<HTMLElement>(selector);
  if (!button || (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true') return false;
  button.scrollIntoView({ block: 'center' });
  const box = button.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || !button.contains(hit)) return false;
  let pressed = 0;
  window.addEventListener('click', event => {
    if (pressed > 0 && Date.now() - pressed < 15_000) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (event.composedPath().includes(button)) pressed = Date.now();
  }, true);
  return true;
}

/** The mark on the pay button. The shop's page can read it, and it opens nothing. */
const newTag = (): string => toBase64url(sha256(bytes(`${Math.random()}${Date.now()}${Math.random()}`))).slice(0, 12);

/** Reads the checkout as it is now. The total has to be the one on the pay button, or else the highest amount on the page. */
async function look(page: Page, wanted: string, form: CurrencyForm, tag: string): Promise<Seen & { big?: number }> {
  const top = await page.evaluate(inPage, { mark: MARK, tag, wanted });
  const fields: Partial<Record<Field, Place>> = {}, origins: string[] = [], main = page.mainFrame();
  let own = false, twice = false;
  for (const frame of page.frames()) {
    const seen = await quietly(() => frame.evaluate(inFrame, { put: null }));
    if (!seen) continue;
    if (frame === main || !CARD_FRAME_ORIGINS.includes(seen.origin)) { if (seen.own.length > 0) own = true; continue; }
    for (const field of seen.fields as Field[]) { if (fields[field]) twice = true; fields[field] = { frame, origin: seen.origin }; }
    if (seen.fields.some(field => field !== 'zip' && field !== 'name') && !origins.includes(seen.origin)) origins.push(seen.origin);
  }
  if (own) return { ok: false, code: 'card_fields_not_protected' };
  if (!fields.number || !fields.exp || !fields.cvc) return { ok: false, code: 'no_card_form' };
  if (twice) return { ok: false, code: 'more_than_one_card_form' };
  if (top.button === null) return { ok: false, code: top.buttons === 0 ? 'no_pay_button' : 'more_than_one_pay_button' };
  const onButton = amountsIn(top.button, form), amounts = amountsIn(top.text, form);
  return { ok: true, origin: top.origin, page: top.page, text: toBase64url(sha256(bytes(`${top.text}\n${top.filled}`))), button: top.button,
    amounts: onButton.length > 0 ? onButton : amounts.length > 0 ? [Math.max(...amounts)] : [], frames: origins.sort(), fields, big: top.big };
}

/** Waits until the checkout is complete and has stopped changing. */
async function settled(page: Page, wanted: string, form: CurrencyForm, tag: string): Promise<Seen & { big?: number }> {
  let before = '', seen: Seen & { big?: number } = { ok: false, code: 'no_card_form' };
  for (const end = Date.now() + 25_000; Date.now() < end; await sleep(700)) {
    seen = await quietly(() => look(page, wanted, form, tag)) ?? { ok: false, code: 'page_not_readable' };
    if (!seen.ok) { if (seen.code === 'card_fields_not_protected') return seen; before = ''; continue; }
    const now = JSON.stringify([seen.page, seen.text, seen.button, seen.amounts, seen.frames]);
    if (now === before) return seen;
    before = now;
  }
  return seen;
}

const picture = async (page: Page, fine: () => Promise<boolean> = async () => true): Promise<void> => { const image = await quietly(() => page.screenshot({ type: 'jpeg', quality: 60 })); if (image && await fine()) await quietly(async () => display(image)); };
/** Runs in a frame of another site inside the checkout: `clear` empties it, and the answer says whether it is empty. */
function inForeignFrame({ allowed, clear }: { allowed: string[]; clear: boolean }): boolean {
  if (allowed.includes(location.origin)) return true;
  if (clear) document.documentElement?.replaceChildren();
  return !document.documentElement?.hasChildNodes() || document.body?.childElementCount === 0 && !document.body.innerText.trim();
}
/** Before the yes, whoever asked can see the picture too. So it shows the checkout, but no other site that the page put into a frame. */
async function checkoutPicture(page: Page, origin: string): Promise<void> {
  const allowed = [origin, ...CARD_FRAME_ORIGINS], main = page.mainFrame();
  const foreign = async (clear: boolean): Promise<boolean> => {
    let empty = true;
    for (const frame of page.frames()) if (frame !== main && !await quietly(() => frame.evaluate(inForeignFrame, { allowed, clear }))) empty = false;
    return empty;
  };
  await foreign(true);
  await picture(page, () => foreign(false));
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
  const seen = await settled(page, input.button, input.form, newTag());
  // A picture only of a checkout. Any other page, a signed-in one for instance, is nobody's business here.
  if (!seen.ok) { await close(page); return { code: seen.code }; }
  await checkoutPicture(page, seen.origin);
  if (seen.amounts.length !== 1 || seen.amounts[0] !== input.amount_minor) { await close(page); return { code: seen.amounts.length === 0 ? 'no_total' : 'other_total', amount_minor: seen.amounts[0] ?? null }; }
  // Two halves, so that neither the shop's page nor whoever carries this call knows the key.
  const half = await quietly(() => page.evaluate(() => Array.from(crypto.getRandomValues(new Uint8Array(32))), null));
  if (!half || half.length !== 32) { await close(page); return { code: 'page_not_readable' }; }
  const secret = hkdf(sha256, new Uint8Array([...half, ...fromBase64url(input.seed)]), undefined, bytes('gbrain-browser-key-1'), 32);
  runs.set(input.id, { page, secret, used: false, frames: seen.big ?? 0, button: input.button });
  return { code: 'ready', shop: seen.origin, page: seen.page, button: seen.button, card_frames: seen.frames, text_sha256: seen.text, browser_key: toBase64url(x25519.getPublicKey(secret)) };
}

function open(run: Run, snapshot: PurchaseSnapshot, sealed: SealedCard): CardForBrowser {
  const digest = sha256(bytes(canonicalSnapshot(snapshot)));
  const key = hkdf(sha256, x25519.getSharedSecret(run.secret, fromBase64url(sealed.key)), digest, bytes(SEAL_KEY_INFO), 32);
  return JSON.parse(new TextDecoder().decode(gcm(key, fromBase64url(sealed.iv), digest).decrypt(fromBase64url(sealed.data)))) as CardForBrowser;
}

/** Types into one card field, or empties it. Undefined when the frame is not the payment company's any more. */
const type = async (place: Place, field: Field, value: string, hide: boolean) => await quietly(() => place.frame.evaluate(inFrame, { put: { origin: place.origin, field, value, hide } })) ?? undefined;

async function empty(fields: Partial<Record<Field, Place>>): Promise<boolean> {
  let done = true;
  for (const field of ['number', 'cvc', 'exp', 'name', 'zip'] as Field[]) {
    const place = fields[field];
    if (!place) continue;
    if (((await type(place, field, '', false))?.left ?? 0) > 0) done = false;
  }
  return done;
}

/** What the tab shows now. Only the shop's own page, without a card form or pay button, and with this total, counts as an order. */
async function outcome(page: Page, snapshot: PurchaseSnapshot, form: CurrencyForm, bigBefore: number): Promise<'order' | 'other_window' | 'checkout' | 'elsewhere' | 'unreadable'> {
  const tag = newTag(), top = await quietly(() => page.evaluate(inPage, { mark: MARK, tag, wanted: snapshot.button }));
  if (!top) return 'unreadable';
  if (top.origin !== snapshot.shop) return 'elsewhere';
  if (top.big > bigBefore) return 'other_window';
  for (const frame of page.frames()) { const seen = await quietly(() => frame.evaluate(inFrame, { put: null })); if (seen && (seen.own.length > 0 || CARD_FRAME_ORIGINS.includes(seen.origin) && seen.fields.includes('number'))) return 'checkout'; }
  if (top.buttons > 0) return 'checkout';
  return amountsIn(top.text, form).includes(snapshot.amount_minor) ? 'order' : 'unreadable';
}

async function orderShown(page: Page, snapshot: PurchaseSnapshot, form: CurrencyForm, bigBefore: number): Promise<boolean> {
  if (await outcome(page, snapshot, form, bigBefore) !== 'order') return false;
  await sleep(1500);
  return await outcome(page, snapshot, form, bigBefore) === 'order';
}

/** Loads the checkout again, compares it with what the owner approved, fills, clicks once and empties the fields. */
async function pay(input: PayInput): Promise<Record<string, unknown>> {
  const { snapshot, form } = input, run = runs.get(snapshot.id);
  if (!run) return { code: 'browser_restarted' };
  if (run.used) return { code: 'already_used' };
  run.used = true;
  const { page } = run, tag = newTag();
  let card: CardForBrowser;
  try { card = open(run, snapshot, input.sealed); } catch { await close(page); return { code: 'card_not_readable' }; } finally { run.secret.fill(0); }
  if (!isTestCard(card.number)) { await close(page); return { code: 'not_a_test_card' }; }
  await quietly(() => page.goto(snapshot.page, { timeout: 25_000 }));
  const seen = await settled(page, run.button, form, tag);
  const same = (now: Seen): string | null => !now.ok ? now.code
    : now.origin !== snapshot.shop || now.page !== snapshot.page ? 'changed_shop'
    : now.amounts.length !== 1 || now.amounts[0] !== snapshot.amount_minor ? 'changed_total'
    : now.frames.join() !== snapshot.card_frames.join() ? 'changed_card_form'
    : now.button !== snapshot.button ? 'changed_button' : null;
  const differs = same(seen) ?? (seen.ok && seen.text !== snapshot.text_sha256 ? 'changed_page' : null);
  if (differs || !seen.ok) { if (seen.ok && seen.origin === snapshot.shop) await picture(page); await close(page); return { code: differs }; }
  if (Date.now() > Date.parse(snapshot.expires_at)) { await close(page); return { code: 'too_late' }; }

  const values: [Field, string, number][] = [['number', card.number, card.number.length], ['exp', card.exp, 4], ['cvc', card.cvc, card.cvc.length], ['name', card.name, 0], ['zip', card.zip, 0]];
  const stop = async (code: string): Promise<Record<string, unknown>> => { await empty(seen.fields); await picture(page); await close(page); return { code }; };
  for (const [field, value, digits] of values) {
    const place = seen.fields[field];
    if (!place || !value) continue;
    const typed = await type(place, field, value, digits > 0);
    if (!typed) return stop('changed_card_form');
    if (digits > 0 && typed.digits !== digits) return stop('fill_failed');
  }
  card = { number: '', exp: '', cvc: '', name: '', zip: '' };
  for (const value of values) value[1] = '';
  await sleep(300);
  const again = await quietly(() => look(page, run.button, form, tag));
  const moved = again ? same(again) : 'page_not_readable';
  if (moved) return stop(moved);
  const payButton = `[${MARK}="${tag}-pay"]`;
  if (!await quietly(() => page.evaluate(readyForOneClick, { selector: payButton }))) return stop('button_not_ready');
  await quietly(() => page.locator(payButton).click({ timeout: 5000 }));
  let last: Awaited<ReturnType<typeof outcome>> = 'unreadable';
  const started = Date.now();
  // The form's own code reads the fields in the moment of the click. Three seconds later nothing needs them any more.
  await sleep(3000);
  const cleared = await empty(seen.fields);
  for (; Date.now() - started < input.wait_ms; await sleep(1000)) {
    last = await outcome(page, snapshot, form, run.frames);
    if (last === 'order' && await orderShown(page, snapshot, form, run.frames)) { await picture(page); await close(page); return { code: 'paid' }; }
    if ((last === 'other_window' || last === 'elsewhere') && Date.now() - started > 4000) { if (cleared) await picture(page); return { code: 'bank' }; }
  }
  if (cleared) await picture(page); else await close(page);
  const found = await findOrder(input, run.frames);
  return { code: found ? 'paid' : 'unknown', ...(found ? {} : { still_open: last === 'checkout' }) };
}

/** Opens the checkout's address in a new tab and only reads. It never clicks. */
async function findOrder({ snapshot, form }: LookInput, big: number): Promise<boolean> {
  const page = await quietly(() => openTab(snapshot.page));
  if (!page) return false;
  await sleep(4000);
  const shown = await orderShown(page, snapshot, form, big);
  if (shown) await picture(page);
  await close(page);
  return shown;
}

/** After the bank or an unclear end: looks at the open tab, then at the checkout's address. */
async function lookAgain(input: LookInput): Promise<Record<string, unknown>> {
  const run = runs.get(input.snapshot.id);
  if (run && await orderShown(run.page, input.snapshot, input.form, run.frames)) { await picture(run.page); await close(run.page); return { code: 'paid' }; }
  if (await findOrder(input, run?.frames ?? 0)) return { code: 'paid' };
  const now = run ? await outcome(run.page, input.snapshot, input.form, run.frames) : 'unreadable';
  if (run) await picture(run.page);
  return { code: now === 'other_window' || now === 'elsewhere' ? 'bank' : 'unknown' };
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
