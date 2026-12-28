import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAnswer, type BrowserAnswer, type PaymentBrowser } from '../src/core/payments/aside.ts';
import { tell } from '../src/core/payments/messages.ts';
import { verifyApproval, type Assertion } from '../src/core/payments/passkey.ts';
import { CardPayments, checkoutUrl, currencyForm, readTotal } from '../src/core/payments/payments.ts';
import { amountsIn, canonicalSnapshot, brandWords, cardFlaw, codeLength, findTotal, type CurrencyForm } from '../src/core/payments/shared.ts';
import { forOwner, isAnswer, isOrder, isRefusal, isTrouble, confirmation, lineKey, owes, quoted, verdict } from '../src/core/payments/shop-says.ts';
import { PaymentFiles, type Purchase } from '../src/core/payments/store.ts';
import { paymentsOperations } from '../src/core/ops/payments.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const ORIGIN = 'https://brain.example';
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const passkey = { credential_id: 'cred', public_key: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), origin: ORIGIN };
const sha = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();

function yes(canonical: string, change: { client?: object; flags?: number; host?: string; key?: typeof keys.privateKey; id?: string } = {}): Assertion {
  const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: sha(canonical).toString('base64url'), origin: ORIGIN, crossOrigin: false, ...change.client }));
  const authenticator = Buffer.concat([sha(change.host ?? 'brain.example'), Buffer.from([change.flags ?? 0x05, 0, 0, 0, 1])]);
  return { credential_id: change.id ?? 'cred', client_data: client.toString('base64url'), authenticator_data: authenticator.toString('base64url'),
    signature: sign('sha256', Buffer.concat([authenticator, sha(client)]), change.key ?? keys.privateKey).toString('base64url') };
}

const dirs: string[] = [];
const folder = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-payments-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const saveCard = (files: PaymentFiles): void => {
  files.saveCard({ version: 1, last4: '4242', ...passkey, prf_salt: 'x', iv: 'x', data: 'x', saved_at: '2026-01-01T00:00:00.000Z', viewer_sha256: 'x' });
  files.saveSettings({ version: 1, enabled: true, browser_url: 'http://127.0.0.1:1/mcp' });
};
const request = { url: 'https://shop.example/checkout', item: '1 paper lamp', amount_minor: 2000, currency: 'USD', pay_button: 'Pay', next_button: null, card_choice: null, requested_by: 'client:a' };

/** A browser that answers from a list and remembers what it was asked. */
class FakeBrowser implements PaymentBrowser {
  asked: string[] = [];
  constructor(private readonly answers: Partial<Record<'prepare' | 'pay' | 'lookAgain', () => Promise<Partial<BrowserAnswer>>>>) {}
  async run(program: string): Promise<BrowserAnswer> {
    const name = /await globalThis\.gbrainPay\.(\w+)\(/.exec(program.slice(program.lastIndexOf('\n')))![1] as 'prepare' | 'pay' | 'lookAgain';
    this.asked.push(name);
    return { code: 'no_answer', picture: null, ...await this.answers[name]?.() };
  }
  async close(): Promise<void> {}
}
const ready = async () => ({ code: 'ready', shop: 'https://shop.example', page: 'https://shop.example/checkout', button: 'Pay $20.00', card_goes_to: ['https://js.stripe.com'], notes: [], filled_sha256: 'abc', browser_key: 'key' });
async function atTheYes(answers: ConstructorParameters<typeof FakeBrowser>[0], clock = { now: Date.now() }) {
  const files = new PaymentFiles(folder(), () => clock.now), browser = new FakeBrowser({ prepare: ready, ...answers });
  saveCard(files);
  const payments = new CardPayments({ files, connect: async () => browser, token: async () => null, log: () => {} });
  const { id } = files.create(request), purchase = await payments.prepare(id);
  expect(purchase.status).toBe('ready');
  return { files, browser, payments, id, clock, assertion: yes(canonicalSnapshot(purchase.snapshot!)), sealed: { key: 'k', iv: 'i', data: 'd' } };
}

describe('the yes', () => {
  test('only the owner’s passkey, on this address, for exactly this purchase, with Face ID', () => {
    expect(verifyApproval(yes('a'), passkey, 'a')).toBe(true);
    const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    const wrong: [string, Assertion][] = [
      ['another purchase', yes('b')], ['another key', yes('a', { key: stranger })], ['another passkey', yes('a', { id: 'other' })],
      ['another address', yes('a', { client: { origin: 'https://evil.example' } })], ['another host', yes('a', { host: 'evil.example' })],
      ['inside another page', yes('a', { client: { crossOrigin: true } })], ['a sign-up, not a yes', yes('a', { client: { type: 'webauthn.create' } })],
      ['without Face ID', yes('a', { flags: 0x01 })], ['nobody there', yes('a', { flags: 0x04 })], ['no signature', { ...yes('a'), signature: '' }], ['nothing', { credential_id: 'cred', client_data: '', authenticator_data: '', signature: '' }],
    ];
    for (const [name, given] of wrong) expect(verifyApproval(given, passkey, 'a'), name).toBe(false);
  });

  test('covers every field of the purchase', () => {
    const base = { id: '1', shop: 's', page: 'p', item: 'i', amount_minor: 1, currency: 'USD', button: 'b', card_goes_to: ['f'], notes: [], filled_sha256: 't', browser_key: 'k', expires_at: 'e' };
    for (const field of Object.keys(base) as (keyof typeof base)[]) {
      expect(canonicalSnapshot({ ...base, [field]: field === 'amount_minor' ? 2 : field === 'card_goes_to' ? ['f', 'g'] : field === 'notes' ? ['higher_amounts'] : 'x' } as typeof base), field).not.toBe(canonicalSnapshot(base));
    }
  });

  test('pays once, however often it is sent', async () => {
    const it = await atTheYes({ pay: async () => ({ code: 'confirmed' }) });
    const { done } = it.payments.approve(it.id, it.assertion, it.sealed);
    expect(() => it.payments.approve(it.id, it.assertion, it.sealed)).toThrow('already_used');
    expect((await done).status).toBe('confirmed');
    expect(() => it.payments.approve(it.id, it.assertion, it.sealed)).toThrow('already_used');
    expect(it.browser.asked).toEqual(['prepare', 'pay']);
  });

  test('runs out after ten minutes, and a wrong one leaves the purchase untouched', async () => {
    const it = await atTheYes({ pay: async () => ({ code: 'confirmed' }) });
    expect(() => it.payments.approve(it.id, yes('something else'), it.sealed)).toThrow('yes_not_valid');
    expect(it.files.claimed(it.id)).toBe(false);
    it.clock.now += 10 * 60_000;
    expect(() => it.payments.approve(it.id, it.assertion, it.sealed)).toThrow('too_late');
    expect(it.browser.asked).toEqual(['prepare']);
  });
});

describe('when the answer is lost while paying', () => {
  test('it looks for the order and never pays again', async () => {
    for (const [found, status] of [['confirmed', 'confirmed'], ['unknown', 'unknown'], ['bank', 'bank'], ['no_answer', 'unknown'], ['browser_restarted', 'unknown'], ['page_not_readable', 'unknown']] as const) {
      const it = await atTheYes({ lookAgain: async () => ({ code: found }) });
      const end = await it.payments.approve(it.id, it.assertion, it.sealed).done;
      expect(end.status, found).toBe(status);
      expect(it.browser.asked).toEqual(['prepare', 'pay', 'lookAgain']);
    }
  });

  test('a browser that breaks, or says the yes was used, ends as not sure and not as unpaid', async () => {
    for (const pay of [async () => { throw new Error('gone'); }, async () => ({ code: 'already_used' }), async () => ({ code: 'browser_failed' }), async () => ({ code: 'something new' })]) {
      const it = await atTheYes({ pay });
      expect((await it.payments.approve(it.id, it.assertion, it.sealed).done).status).toBe('unknown');
    }
  });

  test('a GBrain that stopped in the middle says not sure after it is back', () => {
    const clock = { now: Date.now() }, files = new PaymentFiles(folder(), () => clock.now), { id } = files.create(request);
    expect(files.claim(id)).toBe(true);
    files.change(id, { status: 'paying' });
    clock.now += 5 * 60_000;
    const back = new PaymentFiles(files.dir, () => clock.now);
    expect(back.purchase(id)).toMatchObject({ status: 'unknown' });
    expect(back.claim(id)).toBe(false);
  });
});

test('a GBrain that stopped between the yes and the payment says that nothing was paid', () => {
  const clock = { now: Date.now() }, files = new PaymentFiles(folder(), () => clock.now), { id } = files.create(request);
  files.change(id, { status: 'ready' });
  expect(files.claim(id)).toBe(true);
  expect(files.purchase(id)).toMatchObject({ status: 'paying' });
  clock.now += 2 * 60_000;
  expect(files.purchase(id)).toMatchObject({ status: 'refused', code: 'stopped_before_paying' });
  expect(tell(files.purchase(id)!)).toContain('Nothing was paid');
});

test('a request nobody opens runs out after a day, and its files are only for the owner', () => {
  const clock = { now: Date.now() }, files = new PaymentFiles(folder(), () => clock.now), { id } = files.create(request);
  clock.now += 24 * 3_600_000 + 1;
  expect(files.purchase(id)?.status).toBe('expired');
  expect(files.purchase('../../etc/passwd')).toBeNull();
  expect(statSync(join(files.dir, 'purchases', id, 'purchase.json')).mode & 0o777).toBe(0o600);
});

/** The amounts that are in this currency for certain. */
const own = (text: string, form: CurrencyForm) => amountsIn(text, form).filter(amount => amount.currency === 'own').map(amount => amount.readings.length === 1 ? amount.readings[0] : amount.readings);
test('reads amounts as shops write them', () => {
  const usd = currencyForm('USD'), eur = currencyForm('EUR'), jpy = currencyForm('JPY');
  expect(own('Pay $1,234.50', usd)).toEqual([123450]);
  expect(own('Total US$ 20, $4.5', usd)).toEqual([2000, 450]);
  expect(own('CA$20.00 A$20.00', usd)).toEqual([]);
  expect(own('Summe 1.234,50 €', eur)).toEqual([123450]);
  expect(own('1 299,00 € 1\u202f299,00 €, 1.299,- €', eur)).toEqual([129900, 129900, 129900]);
  expect(own('$1 299.00', usd)).toEqual([129900]);
  expect(own('1\n299,00 €', eur)).toEqual([29900]);
  expect(own('JP¥1,200, 1,200 JPY', jpy)).toEqual([1200, 1200]);
  expect(own('₹1,23,456.00', currencyForm('INR'))).toEqual([12345600]);
  expect([readTotal('19.99', 'USD'), readTotal('20', 'USD'), readTotal('1200', 'JPY')]).toEqual([1999, 2000, 1200]);
  for (const bad of ['0', '-5', '19.999', '1,000', '$5', '1e3', '']) expect(readTotal(bad, 'USD'), bad).toBeNull();
});

test('a sign that several currencies share is never taken for one of them without saying so', () => {
  const owners = new Map<string, string>();
  // Cuba's convertible peso, withdrawn in 2021, would share CU$ with the peso.
  for (const code of Intl.supportedValuesOf('currency').filter(code => code !== 'CUC')) for (const sign of currencyForm(code).signs) {
    expect(owners.get(sign), `${sign} means ${code} and another currency`).toBeUndefined();
    owners.set(sign, code);
  }
  for (const code of ['COP', 'MXN', 'CLP', 'CAD', 'AUD']) expect(findTotal('Pay $1,000.00', '', currencyForm(code), readTotal('1000', code)!), code).toMatchObject({ on_button: true, notes: ['unclear_amount'] });
  for (const code of ['CNY', 'JPY']) expect(findTotal('Pay ¥1,000', '', currencyForm(code), readTotal('1000', code)!), code).toMatchObject({ on_button: true, notes: ['unclear_amount'] });
  expect(findTotal('Pay CO$1,000.00', '', currencyForm('COP'), 100000)).toMatchObject({ notes: [] });
  // A yes in one currency never covers a total that the shop clearly writes in another.
  for (const button of ['Pay CA$20.00', 'Pay 20.00 EUR', 'Pay €20.00', 'Pay C$20.00']) expect(findTotal(button, 'Total $20.00', currencyForm('USD'), 2000), button).toMatchObject({ missing: true });
});

test('finds the total on the button or on the page, and says what it can’t tell', () => {
  const usd = currencyForm('USD'), kwd = currencyForm('KWD');
  expect(findTotal('Pay $20.00', 'Lamp $89.00', usd, 2000)).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('Pay $25.00', 'Lamp $20.00', usd, 2000)).toEqual({ missing: true, instead: 2500 });
  expect(findTotal('Pay', 'Lamp $20.00\nTotal $20.00', usd, 2000)).toMatchObject({ on_button: false, times: 2, notes: [] });
  expect(findTotal('Pay', 'Before $30.00\nTotal $20.00 (€18.00)', usd, 2000)).toMatchObject({ times: 1, higher: [3000], notes: ['higher_amounts', 'other_currency'] });
  expect(findTotal('Pay', 'Subtotal $20.00\nTotal 25.00', usd, 2000)).toMatchObject({ higher: [2500], notes: ['higher_amounts'] });
  expect(findTotal('Pay', 'Total $20.00\nRated 4.8 by 1,234 people', usd, 2000)).toMatchObject({ higher: [], notes: [] });
  expect(findTotal('Pay $20.00', 'Total CAD 20.00', usd, 2000)).toMatchObject({ on_button: true, notes: ['other_currency'] });
  expect(findTotal('Pay $100.00 (save $20.00)', '', usd, 2000)).toMatchObject({ notes: ['higher_amounts'] });
  expect(findTotal('Pay €100.00 ($20.00 off)', '', usd, 2000)).toMatchObject({ notes: ['other_currency'] });
  for (const wanted of [1900, 1999]) expect(findTotal('Pay $19 99', '', usd, wanted)).toMatchObject({ on_button: true, notes: ['unclear_amount'] });
  for (const page of ['Item $19.00\nTotal $19 99.', 'Item $1,900.00\nTotal $1,900 50']) expect(findTotal('Pay', page, usd, page.includes('1,') ? 190000 : 1900), page).toMatchObject({ times: 2, notes: ['unclear_amount'] });
  for (const [page, code, wanted] of [['Item KWD 1.20\nTotal 1.200', 'KWD', 1200], ['Item CA$20.00\nTotal $20.00', 'CAD', 2000], ['Item JPY 2,000\nTotal ¥2,000', 'JPY', 2000]] as const) expect(findTotal('Pay', page, currencyForm(code), wanted), page).toMatchObject({ on_button: false, notes: ['unclear_amount'] });
  expect(findTotal('Pay', 'Lamp 20.00\nTotal $20.00', usd, 2000)).toMatchObject({ notes: [] });
  expect(findTotal('USD$20.00', '', usd, 2000)).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('PAY$20.00', '', usd, 2000)).toMatchObject({ on_button: true, notes: ['unclear_amount'] });
  expect(findTotal('CAD$20.00', '', usd, 2000)).toMatchObject({ missing: true });
  for (const text of ['USD\u20ac20.00', 'USD\u00a320.00', 'PAY\u20ac20.00']) expect(findTotal(text, '', usd, 2000), text).toMatchObject({ missing: true });
  expect(findTotal('JPY$2000', '', currencyForm('JPY'), 2000)).toMatchObject({ notes: ['unclear_amount'] });
  for (const text of ['CAD $20.00', 'Total (CAD) $20.00', 'Total CAD: $20.00', '$20.00 (CAD)', 'MXN $20.00']) expect(findTotal(text, '', usd, 2000), text).toMatchObject({ missing: true });
  for (const text of ['USD $20.00', 'Total (USD): $20.00', 'TRY $20.00', 'NOW $20.00', '$20.00 (USD)']) expect(findTotal(text, '', usd, 2000), text).toMatchObject({ on_button: true, notes: [] });
  const eur = currencyForm('EUR');
  for (const [text, wanted] of [['Payer 149\u20ac99', 14999], ['Payer 1.299\u20ac00', 129900], ['Payer 15\u20ac10\u20ac', 1000]] as const) expect(findTotal(text, '', eur, wanted), text).toMatchObject({ on_button: true, notes: [] });
  for (const text of ['Payer 149\u20ac99', 'Payer 149\u20ac99, TVA incluse', 'Payer 149\u20ac99.']) expect(findTotal(text, '', eur, 9900), text).toMatchObject({ missing: true, instead: 14999 });
  for (const page of ['Total (CAD)\n$20.00', 'Total CAD\n$20.00']) expect(findTotal('Pay', page, usd, 2000), page).toMatchObject({ missing: true });
  expect(findTotal('Pay', 'Before 27.00 CAD\n$20.00', usd, 2000)).toMatchObject({ times: 1 });
  for (const [text, code, wanted, notes] of [['Zaplatit 1\u00a0299 K\u010d', 'CZK', 129900, []], ['Zap\u0142a\u0107 99 z\u0142', 'PLN', 9900, []], ['Betala 1 299 kr', 'SEK', 129900, ['unclear_amount']], ['Fizet\u00e9s 9 990 Ft', 'HUF', 999000, []]] as const) expect(findTotal(text, '', currencyForm(code), wanted), text).toMatchObject({ on_button: true, notes: [...notes] });
  expect(findTotal('Betala 20,00 kr', '', usd, 2000)).toMatchObject({ missing: true });
  // The quantity in the cell before the currency isn't that currency's amount.
  expect(findTotal('Pay', '1\nCAD\n$20.00', usd, 2000)).toMatchObject({ missing: true });
  expect(findTotal('Payer 149\u00a0\u20ac99', '', eur, 14999)).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('Payer 149\u00a0\u20ac99', '', eur, 9900)).toMatchObject({ notes: ['higher_amounts'] });
  for (const text of ['Payer 1.149 \u20ac99', 'Payer 1,149 \u20ac99']) { expect(findTotal(text, '', eur, 114999), text).toMatchObject({ on_button: true, notes: [] }); expect(findTotal(text, '', eur, 9900), text).toMatchObject({ notes: ['higher_amounts'] }); }
  for (const [text, code, wanted] of [['Pay S$20.00', 'SGD', 2000], ['Pay C$20.00', 'CAD', 2000], ['\uffe5980', 'JPY', 980], ['\uffe5\uff11\uff0c\uff12\uff13\uff14', 'JPY', 1234], ['\u0661\u066c\u0662\u0663\u0664\u066b\u0665\u0666 AED', 'AED', 123456], ['\u06f1\u06f2\u06f3\u066b\u06f4\u06f5', 'AED', 12345]] as const) expect(findTotal(text, text, currencyForm(code), wanted), text).toMatchObject({ on_button: true });
  // Between plain digits a wide full stop is a decimal point.
  expect(findTotal('Pay', 'Total $19\uff0e99', usd, 1999)).toMatchObject({ times: 1, notes: [] });
  // The comma belongs to the sentence, not to the amount.
  for (const page of ['Total $19. 99 incl. tax', 'Total $19.\n99']) expect(findTotal('Pay', page, usd, 1999), page).toMatchObject({ times: 1, notes: ['unclear_amount'] });
  for (const page of ['Total: 99,\n19 \u20ac', 'Total: 99, 19 \u20ac', 'Total: 99\n.\n19 \u20ac']) for (const wanted of [1900, 9919]) expect(findTotal('Pay', page, currencyForm('EUR'), wanted), page).toMatchObject({ times: 1, notes: ['unclear_amount'] });
  expect(findTotal('Pay', '2\n19 \u20ac', currencyForm('EUR'), 1900)).toMatchObject({ notes: [] });
  // In running text a wide comma only ends a clause.
  for (const [text, code, wanted] of [['\u5408\u8a08\uff1aJPY 980\uff0c100\u30dd\u30a4\u30f3\u30c8', 'JPY', 980], ['\u5408\u8a08\uff1aJPY 980\uff0c2\u4ef6', 'JPY', 980], ['2\u4ef6\uff0c1500 JPY', 'JPY', 1500]] as const) expect(findTotal('Pay', text, currencyForm(code), wanted), text).toMatchObject({ times: 1, notes: [] });
  for (const end of ['', '.', '\uff0e']) expect(findTotal('Pay', `Total $10.00\nList price 12.34${end}`, usd, 1000), end).toMatchObject({ notes: ['higher_amounts'] });
  // The cents can stand apart, with the point on either side.
  for (const page of ['Total: $19.\n99', 'Total: $19. 99', 'Total: $19 .99', 'Total: $19\n.\n99']) for (const wanted of [1900, 1999]) expect(findTotal('Pay', page, usd, wanted), page).toMatchObject({ times: 1, notes: ['unclear_amount'] });
  // A button can name an amount that the page's text leaves out.
  expect(findTotal('Pay 99.00', 'Subtotal: $10.00', usd, 1000)).toMatchObject({ on_button: false, notes: ['higher_amounts'] });
  for (const text of ['Pay S$20.00', 'Pay C$20.00']) { expect(findTotal(text, '', usd, 2000), text).toMatchObject({ missing: true }); expect(findTotal(text, '', currencyForm(text.includes('S$') ? 'SGD' : 'CAD'), 2000), text).toMatchObject({ notes: ['unclear_amount'] }); }
  expect(findTotal('Payer', 'Lampe 2 \u20ac99', eur, 9900)).toMatchObject({ times: 1, notes: [] });
  for (const [text, code] of [['\u00d6de \u20ba500', 'TRY'], ['500 \u20bd', 'RUB'], ['\u20a6500', 'NGN']] as const) { expect(findTotal(text, '', currencyForm(code), 50000), text).toMatchObject({ on_button: true, notes: [] }); expect(findTotal(text, '$500', usd, 50000), text).toMatchObject({ missing: true }); }
  for (const wanted of [14900, 14999]) expect(findTotal('Payer 149 \u20ac 99', '', eur, wanted)).toMatchObject({ notes: ['unclear_amount'] });
  expect(findTotal('Payer 149 \u20ac 99', '', eur, 9900)).toMatchObject({ notes: ['higher_amounts'] });
  for (const [text, code, wanted] of [['CAD$20.00', 'CAD', 2000], ['JPY\u00a52,000', 'JPY', 2000]] as const) expect(findTotal(text, '', currencyForm(code), wanted), text).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('Pay $20 00', '', usd, 2000)).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('Pay $999.00 (save $20.00)', 'Before $30.00\nTotal $20.00', usd, 2000)).toMatchObject({ on_button: true, higher: [99900], notes: ['higher_amounts'] });
  expect(findTotal('Pay USD 20.00', 'Total CAD 27.00', usd, 2000)).toMatchObject({ on_button: true, notes: [] });
  expect(findTotal('Pay', 'Total (USD) 20.00', usd, 2000)).toMatchObject({ times: 1, notes: ['unclear_amount'] });
  expect(findTotal('Pay', 'Lamp $15.00, shipping $5.00', usd, 2000)).toEqual({ missing: true, instead: 1500 });
  expect(findTotal('Pay', 'Quantity 20', usd, 2000)).toEqual({ missing: true, instead: null });
  expect(findTotal('Pay', '1 299,00 €', currencyForm('EUR'), 29900)).toEqual({ missing: true, instead: 129900 });
  expect(findTotal('Pay KWD 1.234', '', kwd, 1234)).toMatchObject({ on_button: true, notes: ['unclear_amount'] });
  expect(own('KWD 1.234, KWD 1,234.500, KWD 1.234,500, 1,234,567 KWD', kwd)).toEqual([[1234, 1234000], 1234500, 1234500, 1234567000]);
  expect(own('Lamp $20.00, total $1.2.3 or $1,234,56', usd)).toEqual([2000, [], []]);
});

test('a kind of card GBrain doesn’t know is left to the shop’s own list', () => {
  const chosen = (number: string) => ['Visa', 'MasterCard', 'Maestro', 'American Express', 'Diners Club', 'JCB', 'Discover', 'UnionPay'].filter(name => brandWords(number) !== '' && new RegExp(brandWords(number), 'i').test(name));
  for (const [number, name] of [['4242424242424242', 'Visa'], ['2223003122003222', 'MasterCard'], ['378282246310005', 'American Express'], ['3056930009020004', 'Diners Club'], ['3566002020360505', 'JCB'], ['6011111111111117', 'Discover'], ['6200000000000005', 'UnionPay'], ['6759649826438453', 'Maestro']] as const) expect(chosen(number), number).toEqual([name]);
  for (const other of ['9999999999999995', '2200000000000004']) expect(chosen(other)).toEqual([]);
});

test('a card is checked as a shop would check it', () => {
  const now = new Date(2026, 11, 27), flaw = (number: string, exp = '1230') => cardFlaw({ number, exp }, now);
  for (const good of ['4242424242424242', '5555555555554444', '2223003122003222', '378282246310005', '6011111111111117', '3056930009020004']) expect(flaw(good), good).toBeNull();
  for (const bad of ['4242424242424241', '424242424242424', '37828224631000', '0000000000000000', '', '42424242x4242424']) expect(flaw(bad), bad).toBe('number');
  expect(['1226', '1126', '1326', '0030', '123', '1260'].map(exp => flaw('4242424242424242', exp))).toEqual([null, 'over', 'date', 'date', 'date', 'date']);
  expect([codeLength('378282246310005'), codeLength('4242424242424242')]).toEqual([4, 3]);
});

test('a page full of separators is read in one pass', () => {
  const started = performance.now();
  for (const [text, amounts] of [["1'".repeat(200_000), []], [`$1${"'".repeat(200_000)}1`, [[]]], [`5 \u20ac1${"'".repeat(200_000)}1`, null]] as const) { const found = own(text, currencyForm('USD')); if (amounts) expect(found).toEqual([...amounts] as never); }
  expect(performance.now() - started).toBeLessThan(2_000);
});

test('a checkout has to be https unless it is on this computer', () => {
  expect(checkoutUrl('https://shop.example/c')?.href).toBe('https://shop.example/c');
  expect(checkoutUrl('http://127.0.0.1:1/c')).not.toBeNull();
  for (const bad of ['http://shop.example/c', 'file:///etc/passwd', 'javascript:alert(1)', 'https://a:b@shop.example', 'nonsense']) expect(checkoutUrl(bad), bad).toBeNull();
});

test('what the browser says is only taken in the program’s own words', () => {
  expect(readAnswer([{ type: 'text', text: 'Error: fill("4242424242424242") failed' }])).toEqual({ code: 'browser_failed', picture: null });
  expect(readAnswer([{ type: 'text', text: 'noise\ngbrain-pay {"code":"confirmed"}' }]).code).toBe('confirmed');
});

test('an agent can only ask, sees only its own purchases, and hears what is missing', async () => {
  const home = folder(), op = (name: string) => paymentsOperations.find(entry => entry.name === name)!;
  const as = (clientId: string) => ({ remote: true, auth: { clientId } }) as unknown as OperationContext;
  await withEnv({ GBRAIN_HOME: home }, async () => {
    const ask = { url: request.url, item: request.item, total: '20.00', currency: 'usd', pay_button: 'Pay' };
    await expect(op('request_purchase').handler(as('a'), ask)).rejects.toMatchObject({ code: 'payments_not_ready' });
    const files = new PaymentFiles();
    expect(files.dir.startsWith(home)).toBe(true);
    saveCard(files);
    const asked = await op('request_purchase').handler(as('a'), ask) as { purchase_id: string; approve_url: string; status: string };
    expect(asked).toMatchObject({ status: 'requested', total: '$20.00', card: null });
    expect(asked.approve_url).toBe(`${ORIGIN}/pay/${asked.purchase_id}`);
    expect(await op('purchase_status').handler(as('a'), { purchase_id: asked.purchase_id })).toMatchObject({ status: 'requested' });
    await expect(op('purchase_status').handler(as('b'), { purchase_id: asked.purchase_id })).rejects.toMatchObject({ code: 'not_found' });
    expect(await op('purchase_status').handler(as('b'), {})).toEqual({ purchases: [] });
    files.change(asked.purchase_id, { status: 'unknown' });
    expect(await op('request_purchase').handler(as('a'), ask)).toMatchObject({ earlier_unclear: [{ purchase_id: asked.purchase_id }] });
    expect(await op('request_purchase').handler(as('b'), ask)).not.toHaveProperty('earlier_unclear');
    expect(await op('request_purchase').handler({ remote: false } as OperationContext, ask)).toHaveProperty('earlier_unclear');
    files.saveSettings({ ...files.settings(), enabled: false });
    await expect(op('request_purchase').handler(as('a'), ask)).rejects.toMatchObject({ code: 'payments_not_ready' });
  });
});

test('every end says plainly whether money moved', () => {
  const say = (status: Purchase['status'], code: string | null = null) => tell({ status, code });
  for (const status of ['requested', 'opening', 'ready'] as const) expect(say(status)).toContain('Nothing is paid yet');
  for (const status of ['refused', 'declined', 'expired'] as const) expect(say(status, 'changed_total')).toContain('Nothing was paid');
  expect(say('confirmed')).toContain('not proof that the money was taken');
  expect(say('unknown')).toContain('Not sure');
});

describe('what a shop says after the button', () => {
  const said: [language: string, thanks: string[], refused: string[], waiting: string[]][] = [
    ['en', ['Thank you CreditCard 1111 Total $20.00', 'THANK YOU FOR YOUR ORDER!', 'Payment Successful', 'Order received', 'Your payment was successfully processed.', 'Thank you!\nCheck your email for a receipt.', 'Payment accepted'],
      ['Your card was declined.', 'Payment not completed', 'Payment was not successful. Thank you for your patience.', 'Your payment couldn’t be processed', 'Your card has not been charged', 'Payment failed\nOrder 1042', 'The transaction was unsuccessful', 'Thank you for shopping with us. Unfortunately, please try another card.', 'We haven’t received your payment'],
      ['Thank you! Your payment is pending', 'Processing your order…', 'Please wait', 'Thanks for your order. Amount due: $20.00', 'Do not close this window', 'Thank you! Please review your order and place order']],
    ['de', ['Vielen Dank für Ihre Bestellung!', 'Ihre Zahlung war erfolgreich', 'Bestellung aufgegeben'], ['Ihre Karte wurde abgelehnt.', 'Die Zahlung konnte nicht abgeschlossen werden. Vielen Dank für Ihr Verständnis.', 'Zahlung fehlgeschlagen', 'Ihre Zahlung war leider nicht erfolgreich'], ['Vielen Dank! Ihre Zahlung wird geprüft', 'Bitte warten']],
    ['fr', ['Merci pour votre commande', 'Merci !', 'Paiement réussi', 'Commande confirmée'], ['Votre carte a été refusée.', 'Le paiement a échoué. Merci de réessayer.', 'Votre paiement n’a pas abouti', 'Le paiement n’a pas été accepté'], ['Merci de patienter', 'Merci ! Paiement en attente']],
    ['es', ['¡Gracias por tu compra!', 'Pago realizado con éxito', 'Pedido confirmado'], ['Tu tarjeta ha sido rechazada.', 'No se ha podido procesar el pago', 'El pago no se realizó con éxito', 'Pago fallido'], ['Gracias. Tu pago está pendiente', 'Espere un momento']],
    ['pt', ['Obrigado pela sua compra!', 'Pagamento aprovado', 'Pedido realizado com sucesso'], ['Seu cartão foi recusado.', 'O pagamento não foi concluído', 'Pagamento falhou. Tente novamente'], ['Obrigada! Aguardando pagamento']],
    ['it', ['Grazie per il tuo ordine!', 'Pagamento completato con successo'], ['La carta è stata rifiutata.', 'Il pagamento non è andato a buon fine', 'Pagamento fallito'], ['Grazie! Pagamento in attesa']],
    ['nl', ['Bedankt voor je bestelling!', 'Betaling geslaagd'], ['Je kaart is geweigerd.', 'De betaling is niet gelukt', 'Betaling mislukt. Probeer het opnieuw.'], ['Bedankt! Je betaling wordt verwerkt']],
    ['ja', ['ご注文ありがとうございます', '決済が完了しました', '注文を確定しました'], ['カードが拒否されました', '決済に失敗しました', 'お支払いを完了できませんでした'], ['ありがとうございます。処理中です', '注文を確定する']],
    ['zh', ['感谢您的订购', '支付成功', '訂單已確認'], ['您的卡被拒绝', '支付失败', '付款未成功'], ['谢谢！订单待支付', '请稍候']],
    ['ko', ['주문해 주셔서 감사합니다', '결제가 완료되었습니다'], ['카드가 거절되었습니다', '결제에 실패했습니다', '결제가 완료되지 않았습니다'], ['감사합니다. 결제 대기']],
  ];
  test('thanks, a refusal and a payment that isn’t over are told apart, in ten languages', () => {
    for (const [language, ...kinds] of said) for (const [index, wanted] of (['thanks', 'refused', 'waiting'] as const).entries()) for (const text of kinds[index]!) expect(verdict(text.split('\n')), `${language}: ${text}`).toBe(wanted);
  });

  test('a payment that didn’t happen never counts as thanks, however the shop puts it', () => {
    for (const text of ['Payment not received', 'Payment has not been received.', 'Thank you, John! No payment was taken.', 'Thank you. The payment was not captured.', 'Thank you! Your payment is incomplete.', 'Thank you. Your transaction has been voided.', 'Thank you. Your payment has been reversed.', 'Thank you! Payment status: Canceled.', 'Thank you\nNot approved', 'Thank you\nRefunded', 'Thank you!\nPayment\nCanceled', 'Thank you. Your order has been received.\nInsufficient Funds', 'Your order has been received.\nNot enough funds', 'Thank you. Your order has been received.\nThere was an error processing your payment, please try again.', 'Thank you!\nError with your card, please use another card', 'Vielen Dank!\nFehler bei der Zahlung, bitte versuchen Sie es erneut', 'Thank you!\nAn error occurred with your payment, see your email', 'Order received\nOrder status: Refunded', 'Vielen Dank. Deine Bestellung ist eingegangen.\nBestellstatus: Storniert', 'Bedankt! Uw bestelling is ontvangen.\nBestelstatus: Geannuleerd', 'Bedankt! Uw bestelling is ontvangen.\nBestelstatus: Mislukt', 'Thank you!\nYour order has been received.\nStatus: Failed', 'Thank you!\nOrder received\nStatus: Cancelled', 'Gracias por tu compra\nEstado: Cancelado', 'Thank you!\nNo money was taken.', 'Thank you!\nWe have not received your funds.', 'There was an error processing your order', 'Your bank declined it. Thank you.',
      'Zahlung nicht eingegangen', 'Zahlung noch nicht erhalten.', 'Bestellung nicht aufgegeben', 'Paiement non reçu.', 'Paiement non accepté', 'Paiement non effectué.', 'Commande non confirmée', 'Pago no recibido.', 'Pago no aprobado', 'Pago no completado', 'Pagamento não aprovado', 'Pagamento não efetuado.', 'Pagamento non ricevuto.', 'Pagamento non approvato', 'Ordine non confermato', 'Betaling niet ontvangen.', 'Bestelling niet ontvangen.',
      '決済未完了', '決済が完了していません', '支払いが完了していません', '支付没有成功', '付款沒有完成', '未收到付款', '결제 미완료', '주문 미완료']) expect(verdict(text.split('\n')), text).toBe('refused');
    // A refusal has to be about the payment. An order that didn't come about is only not certain.
    for (const text of ['Thank you!\nThere was an error processing your order, please try again.', 'Thank you!\nYour order was not created.', 'Vielen Dank!\nBestellung storniert.', 'Merci !\nCommande annulée.', 'Gracias.\nPedido cancelado.', 'Obrigado!\nPedido cancelado.', 'Grazie!\nOrdine annullato.', 'Bedankt!\nBestelling geannuleerd.', 'Pedido no confirmado', 'Pedido não confirmado', 'Thank you for your order\nOrder failed, we sent you an email.']) expect(verdict(text.split('\n')), text).toBe('waiting');
    for (const text of ['Your payment will be confirmed shortly.', 'Thank you! Your payment requires additional action.', 'Thank you. Your order has been received.\nMake your payment directly into our bank account.', 'Your bank blocked this transaction. Thank you for your patience.', 'Your payment must be approved in your bank app', 'Your payment must be completed in your bank app', 'Thank you. Your payment is under consideration.', 'Thank you. Your payment has been refunded.', 'Thank you! We are contacting your bank', 'Thank you. Your card ran into a small hiccup', 'Thank you! One more step', 'Thank you for your order!\nPayment status: Received', 'Thank you!\nYour order has been received.\nStatus: Requires action', 'Thank you!\nSomething went wrong.', 'Thank you!\nYour order will be confirmed shortly.', 'Thank you! Your order was blocked.', 'Thank you! Unfortunately, there was a problem with your order.', 'Thank you!\nComplete 3DS in your bank app', 'Complete checkout to pay', 'Thank you! We’ll send a payment link for $20.00', 'Thank you!\nPayment of $20.00 was returned.', 'Thank you!\nSubmitted for Settlement', 'After your payment is confirmed, we’ll send a receipt.', 'Vielen Dank!\nIhre Bestellung wird in Kürze bestätigt.', 'Merci !\nVotre commande sera confirmée demain.', '決済を完了する', '決済完了後にメールを送信します。', '支付成功后自动发货。', '결제 완료 후 이메일을 보내드립니다.', 'Thank you!\nPłatność odrzucona.', 'Thank you!\nBetalningen nekades', 'Payment partially received', 'Order confirmed subject to payment', 'Transaction timed out. Thank you', 'Thank you\nPayment abandoned', 'Paiement partiellement reçu', 'Commande reçue, paiement manquant',
      'Zahlung muss in Ihrer Banking-App bestätigt werden', 'Vielen Dank! Ihre Zahlung ist noch offen.', 'Votre paiement doit être confirmé dans votre application bancaire', 'Merci ! Votre paiement doit encore être validé.', 'Merci de confirmer votre paiement', 'Gracias. Estamos revisando tu pago.', 'Obrigado. Estamos analisando seu pagamento.', 'Grazie. Pagamento da effettuare.', 'Bedankt. Wij onderzoeken uw betaling.', 'ご注文ありがとうございます。決済待ちです。', '決済を完了してください', '谢谢！请完成支付', '감사합니다. 결제를 검토하고 있습니다.']) expect(verdict(text.split('\n')), text).toBe('waiting');
    for (const text of ['Thank you for your patience.', 'Thanks for waiting', 'Vielen Dank für Ihre Geduld', 'Hartelijk dank voor uw geduld', 'Merci pour votre patience', 'Gracias por su paciencia', 'Thank you, John, for your patience.', 'Gracias por comprar con nosotros.', 'お買い物ありがとうございます。', 'Obrigado pela paciência', 'Grazie per la pazienza', '感谢您的耐心', '기다려 주셔서 감사합니다', 'Payment method accepted', 'Is your payment complete?', 'Payment request received', 'We accept card payments', 'Zahlungsart bestätigt']) expect(verdict([text]), text).not.toBe('thanks');
  });

  test('what else stands on the page of an order is no refusal', () => {
    for (const text of ['Your order is confirmed. Sorry for the delay.', 'Thank you. Your order has been received. Sorry, no products matched your selection.', 'Payment complete. If you notice an error, contact us.', 'Thank you for your purchase! Order overview', 'You’ll receive a confirmation email with your order number shortly.\nThank you, John!', 'Payment succeeded!', 'Your payment was successful.\nEmail status: Failed', 'Payment successful\nNothing is captured yet, so there are no funds to return.', 'Your order is confirmed.\nPlease do not place another order.', 'Your order is confirmed.\nThere was an error sending your order confirmation email.', 'Your order is confirmed.\nUse a different email address.', 'Your order is confirmed.\nDiscount expired.', 'Vielen Dank für Ihre Bestellung!\nGutschein abgelaufen.', 'Merci pour votre commande.\nCode expiré.', 'Bedankt voor je bestelling.\nJe hoeft je bestelling niet te bevestigen.', 'ご注文ありがとうございます。もう一度購入する', '支付成功。优惠券已过期。', '결제가 완료되었습니다.\n쿠폰 만료',
      'Vielen Dank für Ihre Bestellung! Leider ist die Sendungsverfolgung noch nicht verfügbar.', 'Merci pour votre commande. En cas d’erreur, contactez-nous.', 'Merci pour votre commande. Veuillez conserver ce reçu.', 'Merci pour votre commande. Ceci n’est pas une facture', 'Gracias por tu compra. Si hay un error en tu pedido, contáctanos.', 'Obrigado pela sua compra. Se houver algum erro, entre em contato.', 'Grazie per il tuo ordine. Non è necessario stampare questa pagina.', 'Bedankt voor je bestelling. Helaas is de bezorgdatum nog onbekend.',
      'ご注文ありがとうございます。次回のお買い物にご利用いただけるクーポンです。', 'ご注文ありがとうございます。注文後の変更・キャンセルはできません。']) expect(verdict(text.split('\n')), text).toBe('thanks');
    // Whole pages, as common shop systems write them.
    for (const page of ['Thank you, John!|Your order is confirmed|You’ll receive a confirmation email with your order number shortly.|Order summary|Paper lamp|Subtotal|$20.00|Shipping|Free|Total|USD $20.00|Contact information|john@example.com|Payment method|Visa ending with 1111|Billing address|Continue shopping|Need help? Contact us',
      'Thank you. Your order has been received.|Order number:|1042|Date:|December 27, 2026|Total:|$20.00|Payment method:|Credit card|Order details|Product|Total',
      'Payment successful|Thank you for your payment. A receipt has been sent to your email.|Amount paid|$20.00|Payment method|•••• 1111|Date paid|Dec 27, 2026',
      'Thank you for your purchase!|Your order number is: 000000123.|We’ll email you an order confirmation with details and tracking info.|Continue Shopping|Print receipt',
      'Thanks for your order!|Order #1042|Track your order|Create an account to track your order',
      'Vielen Dank für Ihre Bestellung!|Ihre Bestellnummer lautet 1042|Sie erhalten in Kürze eine Bestätigung per E-Mail.|Zahlungsart|Kreditkarte|Gesamtsumme|20,00 €|Weiter einkaufen',
      'Merci pour votre commande !|Commande n° 1042|Vous recevrez un e-mail de confirmation.|Moyen de paiement|Carte bancaire|Total|20,00 €',
      '¡Gracias por tu compra!|Número de pedido: 1042|Recibirás un correo de confirmación.|Método de pago|Tarjeta de crédito|Total',
      'Obrigado pela sua compra!|Número do pedido: 1042|Você receberá um e-mail de confirmação.|Forma de pagamento|Cartão de crédito',
      'Grazie per il tuo ordine!|Numero ordine: 1042|Riceverai un’email di conferma.|Metodo di pagamento|Carta di credito',
      'Bedankt voor je bestelling!|Bestelnummer 1042|Je ontvangt een bevestiging per e-mail.|Betaalmethode|Creditcard',
      'ご注文ありがとうございます|注文番号 1042|確認メールをお送りしました。|お支払い方法|クレジットカード|合計|¥2,000',
      '支付成功|订单编号 1042|支付方式|信用卡|合计|¥20.00','주문이 완료되었습니다|주문번호 1042|결제 방법|신용카드|합계']) expect(verdict(page.split('|')), page).toBe('thanks');
    for (const text of ['If you don’t receive a confirmation email for your order, contact us.', 'Your card won’t be charged until your order ships.', 'Your card will not be charged again', 'If your card is declined, we will email you', 'Report a problem with your order', 'Cancel order', 'Payment successful. Add another card', 'Your order is confirmed and cannot be changed', 'Wrong size? Exchange your order', 'Thank you for your order!\nThere was an error processing your order confirmation email.', 'Thank you!\nYour order is confirmed\nOops! Something went wrong.\nThis page didn’t load Google Maps correctly.', 'Ihre Bestellung kann nicht mehr storniert werden.', 'Votre commande ne peut pas être annulée.', 'Tu pedido no puede ser cancelado.', 'お支払いは変更できません', 'Grazie per il tuo ordine.\nNon è necessario confermare l’ordine.', 'Obrigado pela sua compra.\nNão é necessário confirmar o pedido.', 'Gracias por tu compra.\nNo es necesario confirmar tu pedido.', 'Payment successful.\nYou do not need to make another payment.', 'Cannot be combined with another offer', 'Choose a different delivery date', 'You do not need to confirm your order', '无需重复确认订单', 'Ihre Bestellung kann nicht mehr geändert werden', 'Non è possibile modificare l’ordine', 'No podrás modificar tu pedido', '주문 후에는 변경할 수 없습니다', '取消订单', 'Payment successful. Amount due: $0.00', 'Order status: Processing', 'Address cannot be changed after ordering', 'Falls Ihre Zahlung fehlgeschlagen ist, melden Sie sich', 'カードが拒否された場合はご連絡ください', '如果付款失败，请联系我们', '결제가 실패한 경우 연락해 주세요']) expect(verdict([text]), text).not.toBe('refused');
  });

  test('at an address of its own, only the shop’s word for this order makes a page the order', () => {
    for (const page of ['Thank you for your order|1 paper lamp|Total $20.00', 'Thank you|CreditCard 1111|Total $20.00', 'Payment successful|Total $20.00', 'Your order is confirmed|Buy now, pay later', 'Thank you. Your order has been received.|My orders|Cart (0)|Total $20.00',
      'Vielen Dank für Ihre Bestellung!|Ihre Bestellung wird bearbeitet|Meine Bestellungen', 'Merci pour votre commande|Paiement sécurisé|Livraison et retours', '感谢您的订单|我的订单', '注文を確定しました。ありがとうございます。',
      'Thank you for your order|Order status: Processing|Total $20.00', 'Thank you for your order|Order status: Being processed|Total $20.00', 'Bedankt voor je bestelling|Je bestelling wordt verwerkt|€ 20,00', 'Thank you. Your order has been received.|Payment method: Pay by card|Total $20.00', 'Thank you for your order|You may return your order within 30 days', 'Thank you for your order|We do not accept returns on this order.', 'Thank you for your order|Returns are not accepted on this order.', 'Cart (0)|Your order is confirmed|Total $20.00']) expect(isOrder(page.split('|')), page).toBe(true);
    for (const page of ['Shopping cart|1 paper lamp|Order total|$20.00|Proceed to checkout', 'Shopping cart|Total $20.00|Thank you for shopping with us', 'Cart (1)|Your order is confirmed|Total $20.00', 'Thank you — we’ll ship once you settle your invoice (check your spam folder)|Total $20.00', 'Thank you for your order #1234 — pre-approved limit exceeded|Total $20.00', 'Thank you — if something went wrong with email delivery, check your spam folder.|Total $20.00', 'Shopping cart (1) — $0 shipping|$20.00|Payment processed securely by Stripe', 'Cart (1) · Saved for later (0)|Paper lamp|Total $20.00|Thank you! Your coupon has been applied.', 'Your cart|Thank you|$20.00', 'Paper lamp|$20.00|Add to cart|Buy now, pay later',
      'Your account|Order history|Order placed|December 3, 2026|Order #1000 completed|Payment successful|Total $20.00', 'Orders|Your order has been received|$20.00', 'Order placed|December 3, 2026|$20.00', 'Meine Bestellungen|Zahlung erfolgreich|20,00 €', 'Histórico|Pagamento aprovado|R$ 20,00', 'Mes commandes|Paiement réussi|20,00 €', '注文履歴|決済が完了しました|¥2,000', 'Bestellungen|#1000|Zahlung erfolgreich|20,00 €', 'Commandes|Paiement réussi|20,00 €', 'Pedidos|Pago aprobado|20,00 €', 'Ordini|Pagamento completato|20,00 €', 'Bestellingen|Betaling geslaagd|20,00 €', 'Purchase history|Payment successful|$20.00', 'Shopping cart|$20.00|Payment processed securely by Stripe', 'Warenkorb|20,00 €|Sichere Zahlung akzeptiert',
      // What it can't place about the payment is enough for "not certain", also when the order is paid.
      ...['The charge may take a few days to appear on your card statement', 'Refunds may take 5 days to reach your card', 'If your payment details change, update your account', 'We don’t charge for returns.', 'Insufficient funds.', 'Ihr Konto ist nicht ausreichend gedeckt.', 'Fonds insuffisants.', 'Fondos insuficientes.', 'Fondi insufficienti.', 'Onvoldoende saldo.', 'Saldo insuficiente.', '残高不足です。', '余额不足。', '잔액이 부족합니다.', 'Order failed, we sent you an email.', 'Your bank turned down this payment.', 'We had trouble charging your card.', 'Something went wrong.', 'It didn’t go through. Check your spam folder or try again.', 'Paid: No', 'There was a problem with your payment.', 'Your payment was blocked.', 'Your payment timed out.', 'Payment aborted.', 'Your payment was refunded.', 'Your payment is being checked.', 'Payment method: Pay by bank transfer', 'Payment method: Pay by card on delivery', 'Order billing status: Being processed', 'Order payment status: Processing', 'Pay later at our store'].map(text => `Thank you for your order|${text}|Total $20.00`), 'Vielen Dank für Ihre Bestellung|Es gab ein Problem mit Ihrer Zahlung', 'Thank you for your order|Order status: Processing (unpaid)|Total $20.00', 'Thank you for your order|Your order is being processed, unpaid', 'ご注文ありがとうございます|注文ステータス: Not processed|¥2,000', 'Bedankt voor uw bestelling|Uw betaling wordt momenteel gecontroleerd|€ 20,00', 'Gracias por tu pedido|Tu pago será analizado|20,00 €', 'Merci pour votre commande|Un problème avec votre paiement', 'Gracias por tu pedido|Hubo un problema con tu pago', 'Obrigado pelo seu pedido|Problema com o pagamento', 'Grazie per il tuo ordine|Problema con il pagamento', 'Bedankt voor je bestelling|Er is een probleem met je betaling', 'ご注文ありがとうございます|決済に問題があります', '感谢您的订单|付款出现问题', '주문해 주셔서 감사합니다|결제에 문제가 있습니다',
      'Thank you for your order|Your card was declined.', 'Thank you for your order|Your payment is pending', 'Thank you for your order. Your payment is being reviewed.', 'Vielen Dank für Ihre Bestellung. Ihre Zahlung wird geprüft.', 'Total $20.00', 'Hvala na narudžbi|Total $20.00', '']) expect(isOrder(page.split('|')), page).toBe(false);
  });

  test('an order with money still open, or with none paid so far, isn’t paid', () => {
    for (const page of ['Due: $20.00', 'Received: $0.00', 'Paid $0.00|Balance $20.00','Paid|$0.00','Paid: 0,00 €','Balance|$20.00','You owe $20.00','We couldn\'t take the money.','Amount due $20.00','Amount due today $0.00|Remaining $20.00','$20.00 due','20,00 € offen','Offener Betrag 20,00 €','Bereits bezahlt: 0,00 €','Solde : 20,00 €','Reste à payer 20,00 €','Payé 0,00 €','Saldo pendiente 20,00 €','Pagado 0,00 €','Pago R$ 0,00','Da pagare 20,00 €','Openstaand € 20,00','Betaald € 0,00','残高 ¥2,000','已付 ¥0.00','欠款 ¥20.00','잔액 ₩20,000','Payments: 0','Paid so far $0.00','Open balance: USD 20.00','No charge was made.','No payment was taken.','Balance of $20.00','Total owed $20.00','Wir konnten das Geld nicht abbuchen','Payment: no charge', 'Paid|0|Balance|20', 'Order rejected as spam', 'Payment due: $0.00 (capture failed)', 'Amount due today: $0.00, $20.00 on delivery', 'No additional payment was taken', 'Bestellung widerrufen', 'Payment due by 00:00', 'Payment outstanding|$0.00 paid', 'Money transfer failed', 'Total to pay: $20.00 on delivery', 'Payment method: Credit card|Balance: $20.00 payable on delivery', 'Paid: SGD 0.00', 'Your payment could not be processed, check your email.', 'Money could not be taken, check your email.', 'Paid: 0% ($0.00 of $20.00)', 'Total to pay now: $0.00|$20.00 payable on delivery', 'Payment method: Cash on delivery', 'Payment on delivery', 'Order processing time: 3-5 business days once payment is received.', 'Processing time: 3–5 business days (payment pending)', 'Invoice unpaid — check your junk folder for the link', 'Card not supported.', 'Your card didn\'t work.', 'Your card is not supported.', 'Ihre Karte wird nicht unterstützt.', 'Votre carte n\'est pas prise en charge.', 'Votre carte n\'a pas fonctionné.', 'Tu tarjeta no funcionó.', 'Seu cartão não funcionou.', 'La tua carta non è supportata.', 'Je kaart wordt niet ondersteund.', 'このカードには対応していません', '不支持此卡', '이 카드는 지원되지 않습니다']) for (const said of ['Thank you for your order', 'Order received']) {
      const lines = [said, 'Total $20.00', ...page.split('|')];
      expect(!owes(lines) && (isOrder(lines) || verdict(lines) === 'thanks'), `${said}|${page}`).toBe(false);
    }
  });

  test('what an order’s own page says about money that is paid, and about what is free, doesn’t count against it', () => {
    for (const page of ['Total|$20.00|Paid|$20.00|Balance|$0.00','Amount due: $0.00','Balance due $0.00','Gift card balance $30.00','Store credit balance: $5.00','Total $20.00|Paid $20.00','Payment method|4242','Payment|Visa ending 1111','Payment fee: $0.00','Shipping $0.00|Payment','Only 3 remaining','Paid on 12/27/2026','Paid 20,00 €','Total paid $20.00|Shipping $0.00','Bezahlt 20,00 €|Restbetrag 0,00 €','实付 ¥20.00','You paid $20.00','Free returns within 30 days at no extra charge.','Shipping: no charge','Check your spam folder or try again.','Your order status: Processing','Order total 20.00|Tax 0.00|Payment 1111','30-day money-back guarantee','Refund amount 0','Order placed|Paid|0 items left', 'Paid $20.00|$0.00 remaining', 'Tax charged: $0.00', 'Gift card|Balance $30.00', 'Paid 00:05', 'We do not accept returns on this order.', 'We can\'t wait for you to see it.', 'Processing time: 3-5 business days', 'Bitte prüfen Sie auch Ihren Spam-Ordner.', 'Pensez à vérifier vos spams.', 'Vérifiez vos courriers indésirables.', 'Revisa tu carpeta de spam.', 'Controlla la cartella spam.', 'Controleer ook je spamfolder.', 'Verifique sua caixa de spam.', 'Esperamos que la disfrutes.']) {
      const lines = ['Thank you for your order', 'Total $20.00', ...page.split('|')];
      expect([owes(lines), isOrder(lines)], page).toEqual([false, true]);
    }
  });

  test('an offer about money is no order', () => { expect(isOrder(['Money-off coupon applied successfully', 'Total $20.00'])).toBe(false); });

  test('a refusal is one, and what a form says about its fields isn’t', () => {
    for (const text of ['Your card was declined.', 'Payment failed', 'Zahlung fehlgeschlagen', '支付失败', 'Your card was declined. Error code: 05', 'Your card has expired.', 'Your card was declined (postcode mismatch)', 'Votre carte est expirée.', 'Ihre Karte wurde abgelehnt. Code: 05', 'Your payment could not be processed. Please try again.', 'Please try another card.', 'Your card was declined, please try again', 'Your card didn’t work.', 'Insufficient funds — we’ve emailed you an invoice (check your spam folder).', 'Money transfer failed', 'Payment failed, please return to your cart.', 'Failed to transfer funds.', 'Failed to transfer funds from your account due to a network error.', 'Funds were not received.', 'Funds were not received due to a processing error.', 'Funds weren\'t received.', 'Funds authorization request failed.', 'Funds could not be collected.', 'No funds were taken.', 'Authorization declined (issuer error) — no funds to return.', 'Your card was not debited.', 'Card limit exceeded.', 'Payment status: Not settled', 'Authorization failed.', 'An error occurred: CardDeclined', 'Une erreur technique s\'est produite lors de la demande d\'autorisation.', 'Authorization failed (3D Secure authentication error)', 'Kartenlimit überschritten: Ihre Karte wurde nicht belastet.', 'Plafond de la carte dépassé.', 'Límite de la tarjeta superado.', 'Limite do cartão excedido.', 'Limite della carta superato.', 'Limiet van je kaart overschreden.', 'Funds could not be authorized.', 'Failed to collect funds because of a network error.', 'Money transfer failed — check your email.', 'Your payment failed, check your email.', 'Failed to collect funds.', 'Funds capture failed.', 'We haven\'t received your funds yet.', 'Money transfer failed, check your spam folder.', 'Your mobile money authorization has failed.', 'Insufficient funds, check your spam folder for instructions.', 'もう一度お試しください（決済失敗）', '상태: 실패 다시 시도해 주세요.', 'もう一度お試しください カードが拒否されました']) expect(isRefusal(['1 paper lamp', text]), text).toBe(true);
    for (const text of ['Your card number is incomplete.', 'Card number is required', 'Your card’s expiration date is invalid.', 'Invalid card number, please try again', 'If your card is declined, we will email you', 'Thank you for your order', 'Your payment is pending', 'Bestellung widerrufen', 'Free returns at no extra charge.', 'Check your spam folder or try again.', 'Please check your card and try again.', 'We do not accept returns on this order.', 'Refund applies to captured money — an uncaptured authorisation is cancelled instead.', 'Nothing is captured yet, so there are no funds to return.', 'No AUTHORISATION notification has arrived yet, so there is nothing to change.']) expect(isRefusal([text]), text).toBe(false);
  });

  test('only an answer about the payment is one, and not what a form says about its fields', () => {
    for (const text of ['Your card was declined.', 'Refused', 'Payment failed', 'Payment not received', 'Pago no completado', 'Zahlung fehlgeschlagen', 'Thank you for your order', 'Karte abgelehnt']) expect(isAnswer(text), text).toBe(true);
    for (const text of ['Enter a card number', 'Your card number is incomplete.', 'Your card number is invalid.', 'Card number is required', 'Bitte geben Sie eine Kartennummer ein', 'Ungültige Kartennummer']) expect(isAnswer(text), text).toBe(false);
  });

  test('an error counts against a later order page, and what a form says about its fields doesn’t', () => {
    for (const text of ['An error occurred. Please try again.', 'Something went wrong. Please try again.', 'It didn’t go through.', 'Order failed', 'Your card was declined.']) expect(isTrouble([text]), text).toBe(true);
    for (const text of ['Your card number is incomplete.', 'Card number is required', 'Thank you for your order', 'We do not accept returns on this order.', 'Total $20.00']) expect(isTrouble([text]), text).toBe(false);
    for (const text of ['Returns are not accepted on this order.', 'We don’t charge for returns.', 'Nous n’acceptons pas les retours pour cette commande.', 'No se aceptan devoluciones de este pedido.', 'Non accettiamo resi per questo ordine.', 'Não aceitamos devoluções deste pedido.']) expect(isRefusal([text]), text).toBe(false);
  });

  test('the shop’s own sentence and order number are what gets quoted', () => {
    for (const [page, says, order_number] of [
      ['Thank you, John!|Your order is confirmed|Order #1042|Total $20.00', 'Thank you, John!', '1042'],
      ['Example Lamps|Thank you. Your order has been received.|Order number:|WX-1042-7|Date:|December 27, 2026', 'Thank you. Your order has been received.', 'WX-1042-7'],
      ['Vielen Dank für Ihre Bestellung!|Ihre Bestellnummer lautet 1042|20,00 €', 'Vielen Dank für Ihre Bestellung!', '1042'],
      ['Merci pour votre commande !|Commande n° 1042|Total 20,00 €', 'Merci pour votre commande !', '1042'],
      ['ご注文ありがとうございます|注文番号 1042', 'ご注文ありがとうございます', '1042'],
      ['Thank you for your order|Order date 2026-12-27|Order total $200.00', 'Thank you for your order', null], ['Total $20.00', null, null],
    ] as const) expect(confirmation(page.split('|')), page).toEqual({ says, order_number });
  });

  test('other text says nothing, in a language that isn’t listed too', () => {
    for (const text of ['', 'Order 1042', 'Total $20.00', '1 paper lamp', 'Review your cart', 'Your bank said no', 'Ihr Warenkorb', 'Example Lamps', 'Attack of the lamps', 'Hvala na narudžbi', 'Tack för din beställning!', 'Tak']) expect(verdict([text]), text).not.toBe('thanks');
    for (const text of ['Order 1042', 'Total $20.00', 'Ship to 1 Example Street', 'Delivery in 3 to 5 days', 'Continue shopping', 'Need help? Contact us', 'Weiter einkaufen', 'Comprar de nuevo', 'Opnieuw bestellen', 'Manage cookies: Accept or Decline', 'Tout refuser']) expect(verdict([text]), text).toBeNull();
  });

  test('a line is the same line when only its numbers changed', () => {
    expect(lineKey('Offer ends in 4:59')).toBe(lineKey('Offer ends in 4:58'));
    expect(lineKey('$20.00')).not.toBe(lineKey('$90.00'));
  });

  test('the owner gets the lines that matter, and nothing that may hold the card number or its code', () => {
    const number = '4111111111111111';
    expect(forOwner(['Menu', 'Shop', 'Order 7', 'Your card was declined.', 'Card ending 1111'], number, '123')).toBe('Order 7\nYour card was declined.\nCard ending 1111');
    expect(forOwner(['Example Lamps', 'Something new'], number, '123')).toBe('Example Lamps\nSomething new');
    for (const line of ['4111 1111 1111 1111', '4111 11** **** 1111', '\uff14\uff11\uff11\uff11\uff11\uff11', '\u0664\u0661\u0661\u0661\u0661\u0661', '\u06f4\u06f1\u06f1\u06f1\u06f1', '4\n1\n1\n1\n1']) expect(forOwner(['Declined', ...line.split('\n')], number, '123'), line).toBeNull();
    expect(forOwner(['Declined: 123, order 41234'], number, '123')).toBe('Declined: •••, order 41234');
    expect(forOwner(['Declined: \u0661\u0662\u0663'], number, '123')).toBe('Declined: •••');
    expect(forOwner([], number, '123')).toBeNull();
    expect(forOwner(['word '.repeat(500)], number, '123')!.length).toBeLessThanOrEqual(600);
  });

  test('no sentence and no order number is quoted with digits of the card in it, however they are written', () => {
    const number = '5312987654321098', cvc = '473', said = (line: string): string => `Thank you for your order, paid with ${line}`;
    const ways = ['5312987654321098', '5312 9876 5432 1098', '5312.9876.5432.1098', '5312/9876/5432/1098', '5312 - 9876 - 5432 - 1098', '5 3 1 2 9 8 7 6 5 4 3 2 1 0 9 8', '531298••••••1098', '531298XXXXXX1098', '53129876 **** 1098', '5312 **** **** 1098',
      '\uff15\uff13\uff11\uff12\uff19\uff18', '\u0665\u0663\u0661\u0662\u0669\u0668', '\u096b\u0969\u0967\u0968\u096f\u096e', '5312\u200b9876\u200b5432\u200b1098'];
    for (const way of ways) {
      const page = [said(way), 'Order number LAMP-1042'];
      expect(quoted(page, number, cvc), way).toEqual({ order_number: 'LAMP-1042' });
      const later = quoted(page, null, null);
      expect(later.order_number, way).toBe('LAMP-1042');
      expect(later.shop_says, way).toStartWith('Thank you for your order, paid with');
      expect(later.shop_says, way).not.toMatch(/\p{N}/u);
    }
    // The shop can also put them where the order's number belongs.
    for (const way of ['5312-9876-5432-1098', '531298xxxxxx1098', '53129876-xxxx-1098', '531298******1098', '53129876 5432 1098', '5312 9876 5432 1098', '5312 **** **** 1098', '5312-9876-****-1098', '531298-******-1098', '531298●●●●●●1098', '531298-xx-xx-1098', '53129876 54321098', '5312…1098', '5312 – 9876 – 5432 – 1098', '531298****', '531298-xxxx', '531298 ••••', 'xxxx-321098', '5312\u20119876\u20115432\u20111098', '531298 ∙∙∙∙∙∙ 1098', '531298 . . . . . . 1098', '5312 – … – 1098', '5312 • • • 1098', '53129876 5432-10-98', '531298 (******) 1098', '531298 (xxxxxx) 1098', '531298 X X X X X X 1098', '531298 (9876) 1098', '531298…', '531298 . . . .', '531298 – …', '531298----', '531298 – – – –', '531298 … (Visa)', '…321098', '....54321098', '####54321098', '----54321098', '531298—xxxx', '531298------1098', '5312－－－－－－－－1098']) for (const known of [true, false]) expect(quoted(['Thank you for your order', `Order number: ${way}`], known ? number : null, known ? cvc : null), way).toEqual({ shop_says: 'Thank you for your order' });
  });

  test('its first four are not quoted, since the last four are told beside it, and its code not in pieces', () => {
    const number = '5312987654321098', cvc = '473', page = (line: string) => quoted([`Thank you for your order! ${line}`], number, cvc).shop_says;
    for (const line of ['Card 5312 (exp 08/29) ending 1098', 'Card 5312-0000-0000-1098', 'Card ending 1098, starting 5312', 'Card 5312 was charged', 'Card ❺❸❶❷❾❽❼❻', 'Card \u{116df}\u{116dd}\u{116db}\u{116dc}\u{116e3}\u{116e2}']) expect(page(line) ?? '', line).not.toMatch(/\d|\p{N}/u);
    for (const code of ['473', '4 7 3', '4-7-3', '4–7–3', '4\u200b7\u200b3', '4\ufe0f7\ufe0f3']) expect(page(`Code ${code}`), code).toBe('Thank you for your order! Code •••');
    expect(page('Total $4.73, card ending 1098')).toBe('Thank you for your order! Total $4.73, card ending 1098');
    expect(quoted(['Thank you for your order! Paid with card ending 1098', 'Order number: 5312'], number, cvc)).toEqual({ shop_says: 'Thank you for your order! Paid with card ending 1098' });
    expect(quoted(['Thank you for your order! Paid with card ending 4242'], '4242424242424242', cvc)).toEqual({ shop_says: 'Thank you for your order! Paid with card ending 4242' });
    expect(forOwner(['Payment failed for card 5312', 'Total: $20.00', 'Card ending 1098'], number, cvc)).toBeNull();
  });

  test('an honest order number is quoted whole, whatever stands after it', () => {
    const number = '5312987654321098', after = (line: string, known: boolean) => quoted(['Thank you!', ...`Order number: ${line}`.split('\n')], known ? number : null, known ? '473' : null).order_number;
    for (const [line, order] of [['LAMP-1042\nXXL T-shirt', 'LAMP-1042'], ['2026-1042\nXXL hoodie', '2026-1042'], ['1042 12/28/2026.', '1042'], ['104299 28.12.2026', '104299'], ['1042 2026-12-28 14:00', '1042'], ['1042556677 XXXL T-shirt', '1042556677'], ['1042 (2 items)', '1042'], ['1042 - 2 items', '1042'], ['1042, paid by card', '1042'], ['1042—paid', '1042'], ['1042 - paid', '1042'], ['1042- 2 items', '1042'], ['#1042.', '1042'], ['TX-1042-A', 'TX-1042-A']] as const) for (const known of [true, false]) expect(after(line, known), line).toBe(order);
    for (const label of ['Order #1042', 'Order no.: 1042', 'Order number 1042', 'Order ID: #1042', 'Bestellnummer: 1042', 'Commande n° 1042', 'Your order\n#1042', 'Your order is #1042', 'Ihre Bestellung lautet 1042', 'Votre commande est #1042', 'Tu pedido es 1042', 'Seu pedido é #1042', 'Il tuo ordine è #1042', 'Uw bestelling is #1042', '注文番号：1042', '订单号：1042', '주문 번호: 1042']) expect(quoted(['Thank you!', ...label.split('\n')], null, null).order_number, label).toBe('1042');
    expect(quoted(['Thank you!', '注文xxxx54321098'], null, null)).toEqual({ shop_says: 'Thank you!' });
    for (const order of ['ES-1042', 'ESHOP-1042', 'IS-1042']) for (const word of ['Order', 'Pedido', '注文']) expect(quoted(['Thank you!', `${word} ${order}`], number, '473').order_number, word).toBe(order);
    // With the card there to compare them with, nothing after it takes the number away, and one as long as a card number stays.
    for (const line of ['1042 **', '1042 **2 items**', '1042 • 2 items']) expect(after(line, true), line).toBe('1042');
    for (const long of ['114-3941689-8772232', '20261228143055']) expect([after(long, true), after(long, false)]).toEqual([long, undefined]);
  });

  test('without the card, the sentence is quoted without its digits and the order number as it is', () => {
    expect(quoted(['Thank you! Order #1047 was paid with the card ending 1098, code 473'], null, null)).toEqual({ shop_says: 'Thank you! Order #•••• was paid with the card ending ••••, code •••', order_number: '1047' });
    expect(quoted(['Thank you! Order #1047 was paid with the card ending 1098, code 473'], '5312987654321098', '473')).toEqual({ shop_says: 'Thank you! Order #1047 was paid with the card ending 1098, code •••', order_number: '1047' });
    expect(quoted([], null, null)).toEqual({});
  });

  test('once it refused the payment, nothing seen later confirms the order', async () => {
    const refused = { code: 'unknown', refused: true, still_open: true, shop_says: 'Your card was declined.' };
    const found = async () => ({ code: 'confirmed' });
    // Told right after the button, after the browser didn't answer in time, and after the bank.
    const said = await atTheYes({ pay: async () => refused, lookAgain: found });
    expect(await said.payments.approve(said.id, said.assertion, said.sealed).done).toMatchObject({ status: 'unknown', code: 'shop_refused' });
    const late = await atTheYes({ pay: async () => ({ code: 'no_answer' }), lookAgain: async () => refused });
    expect(await late.payments.approve(late.id, late.assertion, late.sealed).done).toMatchObject({ status: 'unknown', code: 'shop_refused' });
    let looks = 0;
    const two = await atTheYes({ pay: async () => ({ code: 'bank' }), lookAgain: async () => { const first = looks++ === 0; await Bun.sleep(first ? 20 : 1); return first ? refused : { code: 'confirmed' }; } });
    await two.payments.approve(two.id, two.assertion, two.sealed).done;
    await Promise.all([two.payments.lookAgain(two.id), two.payments.lookAgain(two.id)]);
    let seen: { code: string } = refused;
    const bank = await atTheYes({ pay: async () => ({ code: 'bank' }), lookAgain: async () => seen });
    await bank.payments.approve(bank.id, bank.assertion, bank.sealed).done;
    expect(await bank.payments.lookAgain(bank.id)).toMatchObject({ status: 'unknown', code: 'shop_refused' });
    seen = { code: 'confirmed' };
    for (const it of [said, late, bank, two]) {
      await it.payments.close();
      const end = await it.payments.lookAgain(it.id);
      expect(end).toMatchObject({ status: 'unknown', code: 'shop_refused' });
      expect(tell(end)).toContain('Not sure. The shop says that the payment was refused');
      expect(await new CardPayments({ files: it.files, connect: async () => new FakeBrowser({ lookAgain: found }), token: async () => null, log: () => {} }).lookAgain(it.id)).toMatchObject({ status: 'unknown' });
    }
  });

  test('after an unclear end its words are kept beside the purchase and the agent never hears them; the sentence that confirms the order it does', async () => {
    const it = await atTheYes({ pay: async () => ({ code: 'unknown', still_open: true, shop_says: 'Your card was declined.' }) });
    const end = await it.payments.approve(it.id, it.assertion, it.sealed).done;
    expect(end.status).toBe('unknown');
    expect(it.files.shopSays(it.id)).toBe('Your card was declined.');
    expect(JSON.stringify(end) + tell(end)).not.toContain('declined');
    const { files, payments, id, assertion, sealed } = await atTheYes({ pay: async () => ({ code: 'confirmed', shop_says: 'Thank you for your order', order_number: '1042' }) });
    expect(await payments.approve(id, assertion, sealed).done).toMatchObject({ status: 'confirmed', shop_says: 'Thank you for your order', order_number: '1042' });
    expect(files.shopSays(id)).toBeNull();
  });
});
