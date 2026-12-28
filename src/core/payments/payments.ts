/**
 * One card payment from the agent's request to the receipt. The order of the steps is what keeps it to one payment per
 * yes: check the passkey, use the yes up on disk, write down "paying", and only then hand the encrypted card over.
 * Nothing after that is ever sent twice.
 */
import { randomBytes } from 'node:crypto';
import type { BrowserAnswer, ConnectBrowser, PaymentBrowser } from './aside.ts';
import { BROWSER_PROGRAM } from './browser-program.generated.ts';
import { verifyApproval, type Assertion } from './passkey.ts';
import { canonicalSnapshot, type CurrencyForm, type PurchaseSnapshot, type SealedCard, type TotalNote } from './shared.ts';
import { APPROVAL_MINUTES, type PaymentFiles, type Purchase } from './store.ts';

export class PaymentRefused extends Error { constructor(readonly code: string) { super(code); } }

/** The browser program ends with one of these only when it has not pressed the button. `already_used` isn't one: the first call may have. */
const NOT_SENT = new Set(['browser_restarted', 'card_not_readable', 'card_not_valid', 'changed_shop', 'changed_total', 'changed_card_form', 'changed_filled', 'too_late',
  'fill_failed', 'button_not_ready', 'page_not_readable', 'no_card_form', 'no_date_field', 'no_pay_button', 'more_than_one_pay_button', 'next_not_needed']);
/** How long the program watches the page after the click. With loading twice before it, a call stays under Aside's 120 seconds. */
const WATCH_MS = 40_000;
const KEEP_OPEN_MS = 14 * 60_000;

/**
 * The signs that mean this currency and no other. A bare $ is only the US dollar and never a peso, and a bare ¥ is
 * nobody's, because shops write yen and yuan the same way.
 */
export function currencyForm(code: string): CurrencyForm {
  allSigns ??= new Map(Intl.supportedValuesOf('currency').map(currency => [currency, signsOf(currency)]));
  const signs = allSigns.get(code) ?? signsOf(code), home = homeSign(code), shared = home && [...allSigns].some(([currency, other]) => currency !== code && (homeSign(currency) === home || other.includes(home))) ? [home] : [];
  // Shops also write S$ or C$, and more than one country can mean that.
  const short = `${code[0]}$`;
  if (partOf(code, 'narrowSymbol') === '$' && !signs.includes(short)) shared.push(short);
  const mine = [...new Set([...signs, ...(home ? [home] : []), ...shared])];
  // One letter alone, as the K of Zambia, is mostly something else on a page.
  const foreign = [...allSigns].flatMap(([currency, other]) => currency === code ? [] : [currency, ...other, ...[homeSign(currency) ?? ''].filter(sign => /../.test(sign) || /[^A-Za-z]/.test(sign))]);
  return { code, signs: mine.filter(sign => sign !== '¥' && !shared.includes(sign)), shared, decimals: new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2,
    others: [...new Set([...foreign.filter(sign => sign !== '¥' && !mine.includes(sign)), '¥'])] };
}
let allSigns: Map<string, string[]> | undefined;
const partOf = (code: string, currencyDisplay: 'symbol' | 'narrowSymbol'): string => new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay }).formatToParts(1).find(part => part.type === 'currency')!.value;
function signsOf(code: string): string[] {
  const narrow = partOf(code, 'narrowSymbol');
  return [...new Set([partOf(code, 'symbol'), ...(/[A-Za-z]/.test(narrow) ? [] : [`${code.slice(0, 2)}${narrow}`])])].filter(entry => entry !== code && !entry.includes('¤'));
}
/** What a country writes at home, such as Kč, kr or ₺. The $ and the ¥ of many countries are settled above. */
function homeSign(code: string): string | undefined {
  const narrow = partOf(code, 'narrowSymbol');
  return [code, partOf(code, 'symbol'), '$', '¥'].includes(narrow) || narrow.includes('¤') ? undefined : narrow;
}
export function moneyText(minor: number, currency: string): string {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  return format.format(minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}
/** A total as the agent writes it, such as 19.99, in the smallest unit. */
export function readTotal(total: string, currency: string): number | null {
  const { decimals } = currencyForm(currency), match = /^(\d{1,9})(?:\.(\d+))?$/.exec(total.trim());
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  const minor = Number(match[1]! + (match[2] ?? '').padEnd(decimals, '0'));
  return minor > 0 ? minor : null;
}
/** A checkout has to be encrypted on its way. Only a shop on this computer itself, as in a test, may do without. */
export function checkoutUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) ? url : null;
  } catch { return null; } // silent-read-ok: the caller says that the address is wrong
}

const NOTES: TotalNote[] = ['unclear_amount', 'higher_amounts', 'other_currency'];
const buttonsOf = ({ pay_button, next_button, card_choice }: Purchase) => ({ pay: pay_button, next: next_button, choice: card_choice });
const text = (value: unknown, max: number): string | null => typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;

export class CardPayments {
  private readonly open = new Map<string, { browser: PaymentBrowser; timer: ReturnType<typeof setTimeout> }>();
  private readonly opening = new Map<string, Promise<Purchase>>();
  private readonly looking = new Map<string, Promise<Purchase>>();
  constructor(private readonly deps: { files: PaymentFiles; connect: ConnectBrowser; token: () => Promise<string | null>; log: (line: string) => void; watchMs?: number }) {}

  private async browserFor(id: string): Promise<PaymentBrowser> {
    const { browser_url } = this.deps.files.settings();
    if (!browser_url) throw new PaymentRefused('browser_not_set');
    let browser: PaymentBrowser;
    try { browser = await this.deps.connect(browser_url, await this.deps.token()); } catch { // silent-read-ok: the error can hold the address and token
      throw new PaymentRefused('browser_offline');
    }
    await this.letGo(id);
    const timer = setTimeout(() => void this.letGo(id, true), KEEP_OPEN_MS);
    timer.unref?.();
    this.open.set(id, { browser, timer });
    return browser;
  }
  /** `drop` also closes the checkout's tab, for a purchase that nobody said yes to. */
  private async letGo(id: string, drop = false): Promise<void> {
    const held = this.open.get(id);
    if (!held) return;
    this.open.delete(id);
    clearTimeout(held.timer);
    if (drop) await this.call(held.browser, 'drop', { id });
    await held.browser.close();
  }
  async close(): Promise<void> { await Promise.all([...this.open.keys()].map(id => this.letGo(id))); }

  private call(browser: PaymentBrowser, name: 'prepare' | 'pay' | 'lookAgain' | 'drop', input: unknown): Promise<BrowserAnswer> {
    return browser.run(`${BROWSER_PROGRAM}\nawait globalThis.gbrainPay.${name}(${JSON.stringify(input)});`);
  }
  private find(id: string): Purchase {
    const purchase = this.deps.files.purchase(id);
    if (!purchase) throw new PaymentRefused('not_found');
    return purchase;
  }

  /** The owner opened the link: GBrain looks at the checkout itself. Nothing is filled in. */
  prepare(id: string): Promise<Purchase> {
    const running = this.opening.get(id);
    if (running) return running;
    const run = this.look(id).finally(() => this.opening.delete(id));
    this.opening.set(id, run);
    return run;
  }
  private async look(id: string): Promise<Purchase> {
    const { files } = this.deps, purchase = this.find(id);
    const over = purchase.status === 'ready' && (Date.parse(purchase.snapshot!.expires_at) < files.now() || !this.open.has(id));
    if (purchase.status !== 'requested' && !over) return purchase;
    const back = (code: string): Purchase => files.change(id, { status: 'requested', code, snapshot: null });
    if (!files.settings().enabled) return back('payments_off');
    if (!files.card()) return back('no_card');
    files.change(id, { status: 'opening', code: null, snapshot: null });
    if (over) await this.letGo(id, true);
    let browser: PaymentBrowser;
    try { browser = await this.browserFor(id); } catch (error) { return back(error instanceof PaymentRefused ? error.code : 'browser_offline'); }
    const found = await this.call(browser, 'prepare', { id, url: purchase.url, buttons: buttonsOf(purchase), amount_minor: purchase.amount_minor, form: currencyForm(purchase.currency), seed: randomBytes(32).toString('base64url') });
    if (found.picture) files.savePicture(id, 'before', found.picture);
    if (this.find(id).status !== 'opening') { await this.letGo(id, true); return this.find(id); } // he said no meanwhile
    if (found.code === 'no_answer' || found.code === 'browser_failed') { await this.letGo(id); return back(found.code === 'no_answer' ? 'browser_offline' : 'browser_failed'); }
    const shop = text(found.shop, 300), page = text(found.page, 4000), button = text(found.button, 300), browser_key = text(found.browser_key, 60), filled_sha256 = text(found.filled_sha256, 60), goes_to = found.card_goes_to;
    if (found.code !== 'ready' || !shop || !page || !button || !browser_key || !filled_sha256 || !Array.isArray(goes_to) || goes_to.length === 0 || !checkoutUrl(page) || new URL(page).origin !== shop) {
      await this.letGo(id);
      return files.change(id, { status: 'refused', code: found.code === 'ready' ? 'page_not_readable' : found.code, found_minor: typeof found.amount_minor === 'number' ? found.amount_minor : null });
    }
    const snapshot: PurchaseSnapshot = { id, shop, page, item: purchase.item, amount_minor: purchase.amount_minor, currency: purchase.currency, button, card_goes_to: goes_to.map(String), notes: NOTES.filter(note => Array.isArray(found.notes) && found.notes.includes(note)), filled_sha256, browser_key,
      expires_at: new Date(files.now() + APPROVAL_MINUTES * 60_000).toISOString() };
    return files.change(id, { status: 'ready', snapshot });
  }

  /** Checks and uses up the owner's yes, then pays. Returns as soon as the payment has started; `done` ends with it. */
  approve(id: string, assertion: Assertion, sealed: SealedCard): { purchase: Purchase; done: Promise<Purchase> } {
    const { files } = this.deps, purchase = this.find(id), card = files.card(), held = this.open.get(id), { snapshot } = purchase;
    if (files.claimed(id)) throw new PaymentRefused('already_used');
    if (!files.settings().enabled) throw new PaymentRefused('payments_off');
    if (!card) throw new PaymentRefused('no_card');
    if (purchase.status !== 'ready' || !snapshot) throw new PaymentRefused('too_late');
    if (Date.parse(snapshot.expires_at) <= files.now()) throw new PaymentRefused('too_late');
    if (!held) throw new PaymentRefused('browser_restarted');
    if (!verifyApproval(assertion, card, canonicalSnapshot(snapshot))) throw new PaymentRefused('yes_not_valid');
    if (!files.claim(id)) throw new PaymentRefused('already_used');
    const paying = files.change(id, { status: 'paying', code: null, approved_at: new Date(files.now()).toISOString(), card_last4: card.last4 });
    return { purchase: paying, done: this.send(paying, snapshot, sealed, held.browser) };
  }
  private async send(purchase: Purchase, snapshot: PurchaseSnapshot, sealed: SealedCard, browser: PaymentBrowser): Promise<Purchase> {
    const { files, log, watchMs = WATCH_MS } = this.deps, { id } = purchase, form = currencyForm(purchase.currency), buttons = buttonsOf(purchase);
    try {
      if (!files.settings().enabled) { await this.letGo(id); return files.change(id, { status: 'refused', code: 'payments_off' }); }
      let end = await this.call(browser, 'pay', { snapshot, buttons, form, sealed, wait_ms: watchMs });
      if (end.code === 'no_answer') {
        const seen = await this.call(browser, 'lookAgain', { snapshot, buttons, form }); // only this connection knows the tab
        end = seen.code === 'confirmed' || seen.code === 'bank' ? seen : { ...seen, code: 'unknown' }; // whatever it says now, the button may have been pressed
      }
      return await this.settle(id, end);
    } catch {
      log(`[payments] ${id} ended without an answer`);
      return files.change(id, { status: 'unknown', code: null });
    }
  }
  private async settle(id: string, end: BrowserAnswer): Promise<Purchase> {
    const { files } = this.deps;
    if (end.picture) files.savePicture(id, 'after', end.picture);
    if (end.code === 'confirmed') { await this.letGo(id); return files.change(id, { status: 'confirmed', code: null, shop_says: text(end.shop_says, 200), order_number: text(end.order_number, 40) }); }
    if (NOT_SENT.has(end.code)) { await this.letGo(id); return files.change(id, { status: 'refused', code: end.code }); }
    if (end.code === 'bank') return files.change(id, { status: 'bank', code: null });
    const says = text(end.shop_says, 600);
    if (says) files.saveShopSays(id, says);
    return files.change(id, { status: 'unknown', code: end.refused === true ? 'shop_refused' : end.still_open === true ? 'checkout_still_open' : null });
  }

  /** Looks for the order once more after the bank or an unclear end. It only reads, and only the tab in which it paid. Once the shop said that the payment was refused, no later page counts as the order. */
  lookAgain(id: string): Promise<Purchase> {
    const running = this.looking.get(id);
    if (running) return running;
    const run = this.search(id).finally(() => this.looking.delete(id));
    this.looking.set(id, run);
    return run;
  }
  private async search(id: string): Promise<Purchase> {
    const { files } = this.deps, purchase = this.find(id);
    if ((purchase.status !== 'bank' && purchase.status !== 'unknown') || !purchase.snapshot || purchase.code === 'shop_refused') return purchase;
    const browser = this.open.get(id)?.browser;
    if (!browser) return purchase;
    const end = await this.call(browser, 'lookAgain', { snapshot: purchase.snapshot, buttons: buttonsOf(purchase), form: currencyForm(purchase.currency) });
    if (end.code === 'confirmed' || end.refused === true) return this.settle(id, end);
    if (end.code === 'no_answer') await this.letGo(id);
    return end.code === 'bank' && purchase.status !== 'bank' ? files.change(id, { status: 'bank', code: null }) : this.find(id);
  }

  async decline(id: string): Promise<Purchase> {
    const purchase = this.find(id);
    if (!['requested', 'opening', 'ready'].includes(purchase.status) || this.deps.files.claimed(id)) return purchase;
    if (!this.opening.has(id)) void this.letGo(id, true); // otherwise `look` does it, once the tab is there
    return this.deps.files.change(id, { status: 'declined', code: null, snapshot: null });
  }
}
