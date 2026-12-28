import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIRequestContext, CDPSession, Page } from '@playwright/test';
import { test as base, expect } from './fixtures';
import { AsideStandIn, Shop, withoutAddress } from './shop';

const NUMBER = '4242424242424242', CODE = '987';
interface Asked { purchase_id: string; approve_url: string; status: string; message: string; total: string; card: string | null; earlier_unclear?: unknown[] }
interface Agent { call: (tool: string, args: Record<string, unknown>) => Promise<Asked & { error?: string }>; heard: string[] }

/** One brain and one phone for the file, as the owner has. Every test gets its own shop and its own Aside. */
const test = base.extend<{ shop: Shop; aside: AsideStandIn; agent: Agent }, { owner: void }>({
  shop: async ({}, use) => { const shop = await new Shop().start(); await use(shop); shop.stop(); },
  aside: async ({ browser }, use) => { const aside = await new AsideStandIn(browser).start(); await use(aside); await aside.stop(); },
  agent: async ({ brain, request }, use) => { await use(await newAgent(brain, request)); },
  /** Made once for each worker. As a hook, it would make Playwright share out the tests in blocks and not one by one. */
  owner: [async ({ browser }, use) => {
    phone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    passkeys = await phone.context().newCDPSession(phone);
    await passkeys.send('WebAuthn.enable');
    ({ authenticatorId } = await passkeys.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } }));
    await use();
    await phone.context().close();
  }, { scope: 'worker', auto: true }],
});
async function newAgent(brain: { url: string; loginLink: () => Promise<string> }, request: APIRequestContext): Promise<Agent> {
  await request.get(await brain.loginLink());
  const made = await request.post(`${brain.url}/admin/api/api-keys`, { data: { name: `buyer-${randomUUID()}`, scopes: ['read', 'write'] } });
  const { token } = await made.json() as { token: string };
  const heard: string[] = [];
  return { heard, call: async (name, args) => {
      const response = await fetch(`${brain.url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const raw = await response.text();
      heard.push(raw);
      const answer = JSON.parse(raw.startsWith('{') ? raw : raw.split('\n').find(line => line.startsWith('data: '))!.slice(6)) as { result: { content: { text: string }[] } };
      return JSON.parse(answer.result.content[0]!.text) as Asked;
  } };
}
test.use({ brainOf: 'payments' });
// These wait for shops in real time, so several run at once. Every worker has a brain, a phone and a passkey of its own.
test.describe.configure({ mode: 'parallel' });

/** The phone: a browser with its own passkey store, on localhost because passkeys need a name and not an address. */
let phone: Page, passkeys: CDPSession, authenticatorId: string;
const local = (url: string) => url.replace('127.0.0.1', 'localhost');
const open = async (brain: { url: string; loginLink: () => Promise<string> }) => { await phone.goto(local(await brain.loginLink())); await phone.goto(`${local(brain.url)}/admin/#credentials`); };
const state = async (brain: { url: string }, id: string) => await (await fetch(`${brain.url}/pay/${id}/state`)).json() as { status: string; code: string | null };

test.beforeEach(async ({ brain, aside }) => {
  await open(brain);
  const section = phone.getByRole('region', { name: 'Card payments', exact: true });
  if (await section.getByRole('button', { name: 'Add a card', exact: true }).or(section.getByRole('button', { name: 'Replace card', exact: true })).textContent() === 'Add a card') {
    await section.getByRole('button', { name: 'Add a card', exact: true }).click();
    const form = phone.getByRole('dialog', { name: 'Add a card', exact: true });
    await form.getByLabel('Card number', { exact: true }).fill('4111 1111 1111 1112');
    await form.getByLabel('Expiry date', { exact: true }).fill('12/34');
    await form.getByLabel('Name on the card', { exact: true }).fill('Alice van Example');
    await form.getByRole('button', { name: 'Save with a passkey', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('That card number isn’t right');
    await form.getByLabel('Card number', { exact: true }).fill('4242 4242 4242 4242');
    await form.getByRole('button', { name: 'Save with a passkey', exact: true }).click();
    await expect(section.getByRole('status')).toContainText('The card ending 4242 is saved');
  }
  await section.getByRole('button', { name: /^(Set up the browser|Change)$/ }).click();
  const setup = phone.getByRole('dialog', { name: 'The browser that pays', exact: true });
  await setup.getByLabel('Address', { exact: true }).fill(aside.url);
  await setup.getByLabel(/^Token/).fill(aside.token);
  await setup.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(section.getByRole('status')).toContainText('The browser is saved.');
});

const ask = (agent: Agent, shop: Shop, more: Record<string, unknown> = {}) => agent.call('request_purchase', { url: shop.url, item: '1 paper lamp', total: '20.00', currency: 'USD', pay_button: 'Pay now', ...more });
/** Opens the link on the phone and gives the yes, up to the tap that starts the payment. */
const sayYes = async (asked: Asked) => {
  await phone.goto(local(asked.approve_url));
  await expect(phone.getByRole('heading', { name: 'Pay this?', exact: true })).toBeVisible({ timeout: 20_000 });
  await phone.getByLabel(/^3-digit code/).fill(CODE);
  await phone.getByRole('button', { name: 'Pay $20.00', exact: true }).click();
};
const ends = (title: string) => expect(phone.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 70_000 });

/** The number, whole or in the groups people write it in, is in nothing the agent, the server, the disk or Aside's script log ever had. */
async function noNumberAnywhere(home: string, texts: string[]): Promise<void> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => { for (const entry of await readdir(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) { if (entry.name !== '.bun') await walk(path); } else if (entry.isFile()) files.push(path); } };
  await walk(home);
  expect(files.some(file => file.endsWith('card.json'))).toBe(true);
  for (const [name, text] of [...texts.map((text, index) => [`text ${index}`, text]), ...await Promise.all(files.map(async file => [file, (await readFile(file)).toString('latin1')]))]) {
    expect(text!.includes(NUMBER) || /4242[ -]4242/.test(text!), `${name} holds the card number`).toBe(false);
  }
}

const OWN = '<input autocomplete="cc-number" data-card="number"><input autocomplete="cc-exp" data-card="exp"><input autocomplete="cc-csc" data-card="cvc">';

test('the agent asks, the owner says yes on the phone, and the shop is paid once', async ({ brain, shop, aside, agent }) => {
  const asked = await ask(agent, shop);
  expect(asked).toMatchObject({ status: 'requested', total: '$20.00', card: null });
  expect(shop.loads).toBe(0);
  await sayYes(asked);
  await ends('Order confirmed');
  expect(shop.orders).toEqual([{ number: NUMBER, exp: '12/34', cvc: CODE, total: '20.00' }]);
  expect(shop.presses).toBe(1);
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'confirmed', shop_says: 'Thank you for your order', card: 'ending 4242' });
  // A shop can draw the number in ways no program reads, so once the card was in the page there are no pictures.
  const after = await phone.evaluate(async url => (await fetch(url)).status, `/pay/${asked.purchase_id}/picture/after`);
  expect(after).toBe(404);
  await noNumberAnywhere(brain.home, [...agent.heard, brain.printed(), ...aside.seen, ...aside.answers, await phone.content()]);
  await open(brain);
  await expect(phone.getByRole('table', { name: 'Card payment receipts', exact: true })).toContainText('1 paper lamp');
});

test('a changed total, cart or address after the yes stops it before anything is filled in', async ({ shop, aside, agent }) => {
  test.setTimeout(120_000);
  for (const [change, message] of [
    [() => { shop.total = '35.00'; }, 'The total changed after your yes.'],
    [() => { shop.extra = '<p>Shipping $5.00</p><p>To pay $25.00</p>'; }, 'The total changed after your yes.'],
    [() => { shop.total = '35.00'; shop.button = 'Pay $35.00'; }, 'The total changed after your yes.'],
    [() => { shop.extra = '<p>Total 20.00 GBP</p>'; }, 'The total changed after your yes.'],
    [() => { shop.address = '2 Other Street'; }, 'Something filled in at the checkout changed after your yes'],
    [() => { shop.frame = 'https://frames.example/card.html'; }, 'gone to someone else'],
    [() => { shop.card = OWN; }, 'gone to someone else'],
  ] as const) {
    Object.assign(shop, { total: '20.00', extra: '', button: 'Pay now', address: '1 Example Street', frame: 'https://js.stripe.com/v3/card.html', card: '' });
    aside.beforePay = change;
    const asked = await ask(agent, shop, { pay_button: 'Pay' });
    await sayYes(asked);
    await ends('Not paid');
    await expect(phone.getByRole('status')).toContainText(message);
    await expect(phone.getByAltText('The checkout when GBrain stopped')).toBeVisible();
    expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'refused' });
  }
  expect(shop.orders).toEqual([]);
  expect(shop.presses).toBe(0);
  expect(aside.tabs.size).toBe(0);
});

test('a higher bill is noticed beside an offer that was dearer all along', async ({ shop, aside, agent }) => {
  test.setTimeout(150_000);
  for (const change of [() => { shop.extra += '<p>Amount due $25.00</p>'; }, () => { shop.button = 'Pay $79.00 (save $20.00)'; }, () => { shop.button = 'Pay $80.00 (save $20.00)'; }]) {
    Object.assign(shop, { extra: '<p>Others bought: $80.00</p>', button: 'Pay now' });
    aside.beforePay = change;
    await sayYes(await ask(agent, shop, { pay_button: 'Pay' }));
    await ends('Not paid');
    await expect(phone.getByRole('status')).toContainText('The total changed after your yes.');
  }
  expect(shop.presses).toBe(0);
  // It comes between the two looks right before the press, and grows once more.
  shop.changeWhenFilled = "new MutationObserver((_,all)=>{all.disconnect();const due=at=>text=>setTimeout(()=>{document.getElementById('more').textContent=text},at);due(100)('Amount due $25.00');due(700)('Amount due $27.50')}).observe(document.getElementById('pay'),{attributes:true,attributeFilter:['data-gbrain-pay']})";
  aside.beforePay = null;
  Object.assign(shop, { extra: '', button: 'Pay now' });
  await sayYes(await ask(agent, shop));
  await ends('Not sure');
  expect(shop.presses).toBe(0);
});

test('a checkout whose card form doesn’t load again says so', async ({ shop, aside, agent }) => {
  test.setTimeout(90_000);
  shop.button = 'Pay $20.00';
  aside.beforePay = () => { shop.card = '<p>Loading</p>'; shop.button = 'Show pay button'; };
  await sayYes(await ask(agent, shop, { pay_button: 'Pay' }));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('no field for a card number');
});

test('a total that changes while the card goes in stops it, and once the code is in too nobody says for certain that nothing was paid', async ({ shop, aside, agent }) => {
  test.setTimeout(120_000);
  const change = "document.getElementById('total').textContent='$90.00'";
  for (const [when, title, message] of [['changeWhenNumberIn', 'Not paid', 'The total changed after your yes.'], ['changeWhenDateIn', 'Not sure', 'The shop still shows the checkout.'], ['changeWhenFilled', 'Not sure', 'The shop still shows the checkout.']] as const) {
    Object.assign(shop, { changeWhenNumberIn: '', changeWhenDateIn: '', changeWhenFilled: '', [when]: change });
    await sayYes(await ask(agent, shop));
    await ends(title);
    await expect(phone.getByRole('status')).toContainText(message);
  }
  expect(shop.orders).toEqual([]);
  expect(shop.presses).toBe(0);
  expect(aside.tabs.size).toBe(0);
});

test('a total that was on the button and then is only somewhere on the page stops it', async ({ shop, aside, agent }) => {
  shop.button = 'Pay $20.00';
  aside.beforePay = () => { shop.button = 'Pay now'; };
  await sayYes(await ask(agent, shop, { pay_button: 'Pay' }));
  await ends('Not paid');
  expect(shop.presses).toBe(0);
});

test('every box of a split card number is empty again after a declined payment', async ({ shop, aside, agent }) => {
  test.setTimeout(150_000);
  Object.assign(shop, { afterPay: 'declined', card: `<input name="cardNumber" maxlength="4" data-card="number">${[2, 3, 4].map(n => `<input name="part${n}" maxlength="4" data-card="number">`).join('')}<input autocomplete="cc-exp" data-card="exp"><input autocomplete="cc-csc" data-card="cvc">` });
  await sayYes(await ask(agent, shop));
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
  expect(shop.presses).toBe(1);
  const [tab] = [...aside.tabs];
  expect(await tab!.locator('[data-card]').evaluateAll(all => all.map(el => (el as HTMLInputElement).value))).toEqual(['', '', '', '', '', '']);
});

test('a shop that sends the order off by itself once the card is in gets no second press and is never called unpaid', async ({ shop, agent }) => {
  test.setTimeout(150_000);
  const pay = "document.getElementById('pay')", send = (after: string) => `setTimeout(()=>fetch('/order',{method:'POST',body:'{}'}).then(()=>{${after}}),2500)`;
  for (const [change, title] of [[`${pay}.remove();${send("location.href='/done'")}`, 'Order confirmed'], [`${pay}.disabled=true;${send(`${pay}.disabled=false`)}`, 'Not sure']] as const) {
    shop.changeWhenFilled = change; shop.orders = [];
    await sayYes(await ask(agent, shop));
    await expect(phone.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 90_000 });
    expect(shop.orders).toHaveLength(1);
    expect(shop.presses).toBe(0);
  }
});

test('a frame the owner wasn’t told about gets neither date nor code, even when it hides from every check', async ({ shop, aside, agent }) => {
  test.setTimeout(90_000);
  const frame = (host: string, field: string, hidden = '') => `<iframe ${hidden} src="https://${host}/part.html?field=${field}" style="width:300px;height:40px;border:0"></iframe>`;
  shop.card = `${frame('js.stripe.com', 'number')}${frame('frames.example', 'exp', 'hidden')}${frame('frames.example', 'cvc', 'hidden')}`;
  // It shows itself for one look and is then too narrow to be seen by the ones that compare.
  shop.changeWhenNumberIn = "const all=document.querySelectorAll('[src*=\"frames.example\"]');all.forEach(el=>{el.hidden=false});let looks=0;new MutationObserver(()=>{if(++looks===1)setTimeout(()=>all.forEach(el=>{el.style.width='20px'}),100)}).observe(document.getElementById('pay'),{attributes:true,attributeFilter:['data-gbrain-pay']})";
  const got: string[] = [];
  let watching = true, seen = 0;
  aside.beforePay = () => { void (async () => { while (watching) { for (const tab of aside.tabs) for (const part of tab.frames()) if (part.url().includes('frames.example')) { seen++; got.push(await part.locator('#field').inputValue({ timeout: 200 }).catch(() => '')); } await new Promise(resolve => setTimeout(resolve, 20)); } })(); };
  await sayYes(await ask(agent, shop));
  await ends('Not sure');
  watching = false;
  expect(seen).toBeGreaterThan(50);
  expect(got.filter(Boolean)).toEqual([]);
  expect(shop.presses).toBe(0);
});

for (const afterPay of ['working', 'working_dots', 'refused_alone', 'refused_here'] as const) test(`a page on which the shop is still at work is no order: ${afterPay}`, async ({ shop, agent }) => {
  test.setTimeout(120_000);
  shop.afterPay = afterPay;
  await sayYes(await ask(agent, shop));
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
  expect(shop.presses).toBe(1);
});

const shopSays = async (asked: Asked) => phone.evaluate(async url => { const answer = await fetch(url); return answer.ok ? answer.text() : answer.status; }, `/pay/${asked.purchase_id}/shop-says`);
const HERE = '<h1>Example Lamps</h1><p>1 paper lamp</p>';
for (const [name, after] of [['thanks', `${HERE}<h2>Thank you</h2><p>CreditCard 4242</p><p>Total $20.00</p>`], ['thanks in Japanese', `${HERE}<p>ご注文ありがとうございます</p><p>Order 1042</p><p>$20.00</p>`]] as const) test(`a shop that stays at the checkout’s address and says ${name} is confirmed`, async ({ shop, agent }) => {
  Object.assign(shop, { afterPay: 'stays', after });
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Order confirmed');
  expect(shop.presses).toBe(1);
  expect(await shopSays(asked)).toBe(404);
});

for (const [name, after, extra, says] of [
  ['a refusal with a reference number', `${HERE}<p>Payment not completed</p><p>Reference 1042</p><p>Thank you for your patience.</p><p>Total $20.00</p>`, '', 'Payment not completed\nReference 1042\nThank you for your patience.'],
  ['thanks for a payment that isn’t complete', `${HERE}<p>Thank you!</p><p>Your payment requires additional action.</p><p>Total $20.00</p>`, '', 'Thank you!\nYour payment requires additional action.'],
  ['an order that nobody has paid yet', `${HERE}<h2>Order received</h2><p>Total $20.00</p><table><tr><td>Paid</td><td>$0.00</td></tr><tr><td>Balance</td><td>$20.00</td></tr></table>`, '', 'Order received\nPaid\n$0.00\nBalance\n$20.00'],
  ['a payment that is still pending', `${HERE}<p>Thank you!</p><p>Your payment is pending.</p><p>Total $20.00</p>`, '', 'Thank you!\nYour payment is pending.'],
  ['thanks that stood there all along', `${HERE}<p>Thank you for shopping with us, visitor 1043</p><p>Reference 7</p><p>Total $20.00</p>`, '<p>Thank you for shopping with us, visitor 1042</p>', 'Reference 7'],
  ['thanks without the total', `${HERE}<p>Thank you for your order</p>`, '', 'Thank you for your order'],
  ['thanks above a card form', `${HERE}<p>Thank you</p><p>Total $20.00</p><input autocomplete="cc-csc">`, '', 'Thank you'],
  ['thanks with the card number', `${HERE}<p>Thank you, 4242 42.. .... 4242</p>`, '', 404],
] as const) test(`at the checkout’s address, ${name} is not sure, and the owner reads what the shop says`, async ({ brain, shop, agent }) => {
  test.setTimeout(120_000);
  Object.assign(shop, { afterPay: 'stays', after, extra });
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
  expect(shop.presses).toBe(1);
  expect(await shopSays(asked)).toBe(says);
  if (typeof says === 'string') await expect(phone.getByRole('figure', { name: 'What the shop’s page says' })).toContainText(says.split('\n')[0]!);
  // Not for whoever else has the link, and not for the agent.
  expect((await fetch(`${brain.url}/pay/${asked.purchase_id}/shop-says`)).status).toBe(404);
  await agent.call('purchase_status', { purchase_id: asked.purchase_id });
  expect(agent.heard.join('') + JSON.stringify(await (await fetch(`${brain.url}/pay/${asked.purchase_id}/state`)).json())).not.toMatch(/Reference|Thank you|pending/);
});

test('a refusal at an address of its own is not sure, and one beside the open checkout is shown too', async ({ shop, agent }) => {
  test.setTimeout(200_000);
  shop.done = '<h1>Payment failed</h1><p>Total $20.00</p>';
  // This form complains once its fields are empty again, and that says nothing about the payment.
  shop.card = `${OWN}<p id="hint"></p><script>document.querySelector('[data-card=number]').oninput=e=>{hint.textContent=e.target.value?'':'Enter a valid card number'}</script>`;
  for (const [afterPay, says] of [['order', 'Payment failed'], ['declined', 'Your card was declined.']] as const) {
    shop.afterPay = afterPay;
    const asked = await ask(agent, shop);
    await sayYes(asked);
    await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
    expect(await shopSays(asked)).toBe(says);
  }
});

test('a refusal that comes just as the fields are emptied is shown and remembered, and what the form says about them isn’t', async ({ shop, agent }) => {
  test.setTimeout(200_000);
  for (const refusal of ['Your card was declined.', 'Payment failed']) {
    Object.assign(shop, { afterPay: 'nothing', card: `${OWN}<p id="hint"></p><p id="answer"></p><script>document.querySelector('[data-card=number]').oninput=e=>{if(e.target.value)return;hint.textContent='Your card number is incomplete.';answer.textContent='${refusal}'}</script>` });
    const asked = await ask(agent, shop);
    await sayYes(asked);
    await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
    expect(await shopSays(asked)).toBe(refusal);
    await expect(phone.getByRole('status')).toContainText('The shop says that the payment was refused');
  }
});

test('an order at an address of its own is confirmed, whatever else it says about the order, and the owner and the agent read the shop’s words', async ({ shop, agent }) => {
  shop.done = '<h1>Your order is confirmed</h1><p>Order number: LAMP-1042</p><p>Sorry for the delay.</p><p>If you notice an error, contact us.</p><p>We do not accept returns on this order.</p><p>Total $20.00</p>';
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Order confirmed');
  const quoted = phone.getByRole('figure', { name: 'What the shop’s page says' });
  await expect(quoted).toContainText('Your order is confirmed');
  await expect(quoted).toContainText('Order number LAMP-1042');
  await expect(phone.getByRole('status')).toContainText('not proof that the money was taken');
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'confirmed', shop_says: 'Your order is confirmed', order_number: 'LAMP-1042' });
});

const CART = '<h1>Shopping cart</h1><p>1 paper lamp</p><h2>Order total</h2><p>$20.00</p><button>Proceed to checkout</button><footer>Thank you for shopping with us. Buy now, pay later</footer>';
const EARLIER = '<h1>Your account</h1><h2>Order history</h2><p>Order placed</p><p>December 3, 2026</p><p>Order #1000 completed</p><p>Payment successful</p><p>Total $20.00</p>';
for (const [name, set, says] of [
  ['the checkout says so, and its address leads to the cart from then on', { afterPay: 'declined', leadsAway: true, other: CART }, 'Your card was declined.'],
  ['the shop goes back to the cart without a word', { afterPay: 'other_page', leadsAway: true, other: CART }, null],
  ['the cart says so', { afterPay: 'other_page', leadsAway: true, other: `${CART}<p>Your card was declined.</p>` }, 'Your card was declined.'],
  ['an error comes first and the page of an earlier order after it', { afterPay: 'error_first' }, null],
  ['the shop leads to the list of earlier orders', { afterPay: 'other_page', leadsAway: true, other: EARLIER }, null],
] as const) test(`a declined card is not paid when ${name}`, async ({ shop, agent }) => {
  test.setTimeout(150_000);
  Object.assign(shop, set);
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
  expect([shop.presses, shop.orders.length]).toEqual([1, 0]);
  if (says) expect(await shopSays(asked)).toContain(says);
  const again = phone.getByRole('button', { name: 'Look for the order again' });
  if (says) {
    await expect(phone.getByRole('status')).toContainText('The shop says that the payment was refused');
    await expect(again).toHaveCount(0);
    // Not even when the shop shows an order by now, such as an earlier one that cost the same.
    shop.other = '<h1>Thank you for your order</h1><p>Total $20.00</p>';
    await phone.evaluate(url => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), `/pay/${asked.purchase_id}/look`);
  } else {
    await again.click();
    await expect(again).toHaveText('Look for the order again', { timeout: 60_000 });
    await expect(again).toBeEnabled({ timeout: 60_000 });
  }
  await agent.call('purchase_status', { purchase_id: asked.purchase_id });
  expect(agent.heard.at(-1)).toContain('unknown');
});

test('a checkout that hides its form is no order', async ({ shop, agent }) => {
  test.setTimeout(150_000);
  // Loaded again, this one shows only the total and the choice.
  Object.assign(shop, { afterPay: 'nothing', extra: `<label><input type="radio" name="how">Credit card</label><script>addEventListener('DOMContentLoaded',()=>{const form=document.querySelector('form');form.hidden=true;document.querySelector('[name=how]').onchange=()=>{form.hidden=false}})</script>` });
  await sayYes(await ask(agent, shop, { card_choice: 'Credit card' }));
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 100_000 });
  expect(shop.presses).toBe(1);
});

test('a checkout that still waits for a button nobody named is no order', async ({ shop, agent }) => {
  test.setTimeout(200_000);
  shop.afterPay = 'nothing';
  shop.extra = `<script>addEventListener('DOMContentLoaded',()=>{const pay=document.getElementById('pay'),next=document.createElement('button');pay.hidden=true;next.type='button';next.textContent='Review order';pay.before(next);next.onclick=()=>{document.querySelector('form').innerHTML='<button type="button">Place order</button>'}})</script>`;
  await sayYes(await ask(agent, shop, { next_button: 'Review order' }));
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 100_000 });
  await phone.getByRole('button', { name: 'Look for the order again', exact: true }).click();
  await expect(phone.getByRole('button', { name: 'Look for the order again', exact: true })).toBeEnabled({ timeout: 40_000 });
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible();
  expect(shop.presses).toBe(0);
});

test('no picture is kept of a page that had the card, and its tab doesn’t stay when the number still stands there', async ({ shop, aside, agent }) => {
  test.setTimeout(120_000);
  shop.card = `${OWN}<p id="mirror"></p><script>document.querySelector('[data-card=number]').oninput=e=>{if(e.target.value)mirror.textContent=e.target.value.replace(/(.{4})/g,'$1 ')}</script>`;
  shop.afterPay = 'nothing';
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await expect(phone.getByRole('heading', { name: 'Not sure', exact: true })).toBeVisible({ timeout: 90_000 });
  const status = (which: string) => phone.evaluate(async url => (await fetch(url)).status, `/pay/${asked.purchase_id}/picture/${which}`);
  expect([await status('before'), await status('after')]).toEqual([200, 404]);
  expect(aside.tabs.size).toBe(0);
});

test('with the button that pays already there, no other one is pressed first', async ({ shop, agent }) => {
  test.setTimeout(120_000);
  // The second time it can't be pressed before the card is in, and the agent names it as both.
  for (const [extra, next_button] of [['', 'Example'], ["<script>addEventListener('DOMContentLoaded',()=>{document.getElementById('pay').disabled=true})</script>", 'Pay now']] as const) {
    shop.extra = extra;
    await phone.goto(local((await ask(agent, shop, { next_button })).approve_url));
    await ends('Not paid');
    await expect(phone.getByRole('status')).toContainText('ask again without next_button');
  }
});

/** Ways in which shops ask for a card, and what the shop then has to get. */
const FORMS: [string, { card?: string; frame?: string; extra?: string; changeWhenFilled?: string; ask?: Record<string, string>; goesTo: string; order?: Record<string, string> }][] = [
  ['on the shop’s own page, in German, without a hint for the browser, beside a gift card', { card: `<label>Geschenkkarte Nummer <input name="g1"></label><label>Kartennummer <input name="f1" data-card="number"></label><label>Gültig bis <input name="f2" placeholder="MM/JJJJ" data-card="exp"></label><label>Kod <input name="f3" data-card="cvc" maxlength="4"></label><label>Karteninhaber <input name="f4" data-card="name"></label><label>Kartentyp <input name="f5" data-card="brand"></label>`, goesTo: 'this shop', order: { brand: '', exp: '12/2034', name: 'Alice van Example' } }],
  ['with the number in four boxes and lists for brand, month and year', { card: `<select name="cardType" data-card="brand"><option value="">Choose</option><option value="m">Mastercard</option><option value="v">Visa</option></select>${[1, 2, 3, 4].map(n => `<input name="cardNumber${n}" maxlength="4" size="4" data-card="number">`).join('')}
    <select name="expiry1" data-card="exp"><option value="">Month</option>${Array.from({ length: 12 }, (_, n) => `<option value="${n}">${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[n]}</option>`).join('')}</select><select name="expiry2" data-card="exp"><option value="">Year</option>${Array.from({ length: 12 }, (_, n) => `<option>${2026 + n}</option>`).join('')}</select><input name="cvv2" data-card="cvc">`, goesTo: 'this shop', order: { exp: '112034', brand: 'v' } }],
  ['with a frame of its own for each field', { card: ['number', 'exp', 'cvc'].map(field => `<iframe src="https://frames.example/part.html?field=${field}" style="width:300px;height:40px;border:0"></iframe>`).join(''), goesTo: 'frames.example', order: { exp: '12/34' } }],
  ['in a frame of the shop without an address of its own', { card: withoutAddress, goesTo: 'this shop', order: { exp: '12/34' } }],
  ['in a sandboxed frame of a payment company', { card: '<iframe sandbox="allow-scripts" src="https://frames.example/card.html" style="width:420px;height:60px;border:0"></iframe>', goesTo: 'frames.example', order: { exp: '12/34' } }],
  ['with a frame of its own for each field, one with only a label', { card: ['said', 'exp', 'cvc'].map(field => `<iframe src="https://frames.example/part.html?field=${field}" style="width:300px;height:40px;border:0"></iframe>`).join(''), goesTo: 'frames.example', order: { exp: '12/34' } }],
  ['in a web component, with date and code only once the number is in', { card: `<card-form></card-form><script>customElements.define('card-form',class extends HTMLElement{connectedCallback(){const root=this.attachShadow({mode:'open'});root.innerHTML='<input autocomplete="cc-number" data-card="number"><p hidden><input autocomplete="cc-exp" data-card="exp"><input autocomplete="cc-csc" data-card="cvc"></p>';root.querySelector('input').oninput=()=>setTimeout(()=>{root.querySelector('p').hidden=false},600)}})</script>`, goesTo: 'this shop', order: { exp: '12/34' } }],
  ['behind a choice, on a page that never stands still, with a notice over the button', { frame: 'https://frames.example/card.html', ask: { card_choice: 'Credit card' }, goesTo: 'frames.example', order: { exp: '12/34' },
    extra: `<p>Offer ends in <b id="clock">600</b> s. Others bought: lamp <i id="more-like">$12.00</i></p><label><input type="radio" name="how" value="p" checked>PayPal</label><label><input type="radio" name="how" value="c">Credit card or debit card</label><div style="position:fixed;inset:auto 0 0 0;height:560px;opacity:.1;background:#999">We use cookies</div>
    <script>let n=600;setInterval(()=>{clock.textContent=--n;document.getElementById('more-like').textContent='$'+(n%90+30)+'.00'},300);addEventListener('DOMContentLoaded',()=>{const card=document.getElementById('card');card.style.display='none';for(const el of document.querySelectorAll('[name=how]'))el.onchange=()=>{card.style.display=el.value==='c'?'block':'none'}})</script>` }],
  ['with a last step after the card form', { ask: { next_button: 'Review order' }, goesTo: 'js.stripe.com', order: { exp: '12/34' },
    extra: `<script>addEventListener('DOMContentLoaded',()=>{const pay=document.getElementById('pay'),next=document.createElement('button');pay.hidden=true;next.type='button';next.textContent='Review order';pay.before(next);next.onclick=()=>{next.remove();setTimeout(()=>{pay.hidden=false},900)}})</script>` }],
  ['in five boxes, with lists whose months count from nought', { goesTo: 'this shop', card: `<input name="cardNumber" maxlength="3" data-card="number">${[3, 3, 3, 4].map((size, n) => `<input name="part${n}" maxlength="${size}" data-card="number">`).join('')}
    <select name="expiry1" data-card="exp">${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].map((month, n) => `<option value="${n}" ${n < 3 ? 'disabled' : ''}>${month}</option>`).join('')}<option value="0" selected>Month</option></select><select name="expiry2" data-card="exp">${[2030, 2031, 2032, 2033, 2034, 2035].map(year => `<option value="${year - 2000}">${year}年</option>`).join('')}</select><input name="cvv" data-card="cvc">`, order: { exp: '1134' } }],
  ['that shows number, date and code one after the other, beside an offer that changes every few seconds', { goesTo: 'this shop', order: { exp: '12/34' },
    card: `<input autocomplete="cc-number" data-card="number"><p hidden><input autocomplete="cc-exp" data-card="exp"></p><p hidden><input autocomplete="cc-csc" data-card="cvc"></p><script>for(const [from,at] of [['number',0],['exp',1]])document.querySelector('[data-card='+from+']').oninput=e=>{if(!e.target.value)return;setTimeout(()=>{(from==='number'?e.target:e.target.parentElement).hidden=true;document.querySelectorAll('form p')[at].hidden=false},900)}</script>`,
    extra: `<p>Others bought: <b id="offer">$50.00</b></p><script>let n=50;setInterval(()=>{offer.textContent='$'+(++n)+'.00'},2500)</script>` }],
  ['known only by its label, that swaps the date for a month, a year and the code one by one', { goesTo: 'this shop', order: { exp: '1234' },
    card: `<label>Card number <input name="f1" data-card="number"></label><p><input name="expiry" placeholder="MM/YY"></p><p hidden><select name="expiry1" data-card="exp"><option value="">Tháng</option>${Array.from({ length: 12 }, (_, n) => `<option value="${n + 1}">Tháng ${n + 1}</option>`).join('')}</select></p><p hidden><select name="expiry2" data-card="exp">${[31, 32, 33, 34, 35].map(year => `<option value="${year}">${year}年</option>`).join('')}</select></p><p hidden><input name="cvv" data-card="cvc"></p>
    <script>document.documentElement.lang='vi';const rows=[...document.querySelectorAll('form p')],show=at=>setTimeout(()=>{rows[at].hidden=false},900);document.querySelector('[data-card=number]').oninput=e=>{if(e.target.value)setTimeout(()=>{rows[0].remove();show(1)},300)};rows[1].onchange=()=>{rows[1].hidden=true;show(2)};rows[2].onchange=()=>show(3)</script>` }],
  ['that swaps the date for two lists once it knows the brand', { goesTo: 'this shop', order: { exp: '12Année 34' },
    card: `<input name="cardNumber" data-card="number"><p><input name="expiry" placeholder="MM/YY"></p><p hidden><select name="expiry1" data-card="exp">${Array.from({ length: 12 }, (_, n) => `<option>${String(n + 1).padStart(2, '0')}</option>`).join('')}</select><select name="expiry2" data-card="exp">${[31, 32, 33, 34, 35].map(year => `<option>Année ${year}</option>`).join('')}</select></p><input name="cvv" data-card="cvc">
    <script>document.querySelector('[data-card=number]').oninput=e=>{if(e.target.value)setTimeout(()=>{const [one,two]=document.querySelectorAll('form p');one.remove();two.hidden=false;e.target.hidden=true},900)}</script>` }],
  ['known only by its label, with the date only once the number is in', { goesTo: 'this shop', order: { exp: '12/34' },
    card: `<label>Card number <input name="f1" data-card="number"></label><p hidden><input name="expiry" placeholder="MM/YY" data-card="exp"><input name="cvv" data-card="cvc"></p><script>document.querySelector('[data-card=number]').oninput=()=>setTimeout(()=>{document.querySelector('form p').hidden=false},600)</script>` }],
];
for (const [name, { goesTo, order, ask: more, ...form }] of FORMS) test(`a card form ${name}`, async ({ shop, aside, agent }) => {
  Object.assign(shop, form);
  await phone.goto(local((await ask(agent, shop, more)).approve_url));
  await expect(phone.getByRole('heading', { name: 'Pay this?', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(phone.getByRole('definition').filter({ hasText: 'gets the card number' })).toContainText(goesTo);
  await phone.getByLabel(/^3-digit code/).fill(CODE);
  await phone.getByRole('button', { name: 'Pay $20.00', exact: true }).click();
  await ends('Order confirmed');
  expect(shop.orders).toEqual([expect.objectContaining({ number: NUMBER, cvc: CODE, total: '20.00', ...order })]);
  expect(shop.presses).toBe(1);
  expect(aside.answers.join('')).not.toContain('4242');
});

test('what GBrain can’t tell for certain about the total, the page says, and it still can be paid', async ({ shop, agent }) => {
  shop.extra = '<p>Before: $49.00, about €18.50</p>';
  await phone.goto(local((await ask(agent, shop)).approve_url));
  await expect(phone.getByText('The page also shows higher amounts')).toBeVisible({ timeout: 20_000 });
  await expect(phone.getByText('amounts in another currency')).toBeVisible();
  await phone.getByLabel(/^3-digit code/).fill(CODE);
  await phone.getByRole('button', { name: 'Pay $20.00', exact: true }).click();
  await ends('Order confirmed');
});

test('a shop that swaps the card form for its own while GBrain fills it gets nothing', async ({ shop, aside, agent }) => {
  test.setTimeout(120_000);
  const url = shop.url;
  for (const after of ['', '0', '5', '20', '60']) {
    shop.url = `${url}?after=${after}`; shop.swaps = 0;
    // The first look, before the yes, has to find an honest page.
    shop.swapsFrame = false; shop.extra = '<input name="name" value="A">';
    aside.beforePay = () => { shop.swapsFrame = true; shop.extra = ''; };
    await sayYes(await ask(agent, shop));
    await ends(after ? 'Not paid' : 'Order confirmed');
    expect(shop.swaps).toBe(after ? 1 : 0);
    expect(shop.stolen.filter(value => /\d/.test(value))).toEqual([]);
  }
  expect(shop.orders).toHaveLength(1);
});

test('a form inside someone else’s frame is never taken for the shop’s own', async ({ shop, aside, agent }) => {
  const foreign = '<iframe src="https://frames.example/ad.html?field=inside" style="width:420px;height:80px;border:0"></iframe>';
  shop.card = OWN;
  aside.beforePay = () => { shop.card = foreign; };
  await sayYes(await ask(agent, shop));
  await ends('Not paid');
  aside.beforePay = null;
  await phone.goto(local((await ask(agent, shop)).approve_url));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('GBrain found no field for a card number');
  expect(shop.orders).toEqual([]);
});

test('a page that is no checkout leaves no picture', async ({ shop, agent }) => {
  shop.frame = 'about:blank';
  const asked = await ask(agent, shop);
  await phone.goto(local(asked.approve_url));
  await ends('Not paid');
  expect(await phone.evaluate(async url => (await fetch(url)).status, `/pay/${asked.purchase_id}/picture/before`)).toBe(404);
});

test('only the browser in which the card was saved sees the pictures', async ({ brain, shop, agent }) => {
  const asked = await ask(agent, shop), picture = `${brain.url}/pay/${asked.purchase_id}/picture/before`;
  await phone.goto(local(asked.approve_url));
  const shown = phone.getByAltText('The checkout as GBrain sees it now');
  await expect.poll(() => shown.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 20_000 }).toBeGreaterThan(100);
  expect((await fetch(picture)).status).toBe(404);
  const cookies = await phone.context().cookies(local(picture));
  expect(cookies.map(({ httpOnly, sameSite, path }) => ({ httpOnly, sameSite, path }))).toContainEqual({ httpOnly: true, sameSite: 'Strict', path: '/pay' });
  const other = await (await phone.context().browser()!.newContext()).newPage();
  await other.goto(local(asked.approve_url));
  await expect(other.getByText('only the browser in which you saved the card shows it')).toBeVisible();
  await other.context().close();
});

test('a no while the checkout still opens closes its tab too', async ({ brain, shop, aside, agent }) => {
  const asked = await ask(agent, shop), post = (what: string) => fetch(`${brain.url}/pay/${asked.purchase_id}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: brain.url }, body: '{}' });
  const opening = post('open');
  await expect.poll(() => aside.tabs.size).toBe(1);
  expect((await post('decline')).status).toBe(200);
  await opening;
  expect(await state(brain, asked.purchase_id)).toMatchObject({ status: 'declined' });
  await expect.poll(() => aside.tabs.size).toBe(0);
});

test('a request with another total than the checkout is refused and shows the real one', async ({ shop, agent }) => {
  const asked = await ask(agent, shop, { total: '2.00' });
  await phone.goto(local(asked.approve_url));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('The highest amount on it is $20.00.');
  shop.button = 'Pay $25.00';
  await phone.goto(local((await ask(agent, shop, { pay_button: 'Pay' })).approve_url));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('The highest amount on it is $25.00.');
  expect(shop.orders).toEqual([]);
});

test('one yes pays once, however often and from wherever it is sent', async ({ brain, shop, agent }) => {
  const asked = await ask(agent, shop);
  let sent: { headers: Record<string, string>; body: string } | undefined;
  await phone.route('**/approve', async route => { sent = { headers: await route.request().allHeaders(), body: route.request().postData()! }; await route.abort(); }, { times: 1 });
  await sayYes(asked);
  await expect(phone.getByRole('alert')).toBeVisible();
  const send = () => fetch(`${brain.url}/pay/${asked.purchase_id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: brain.url }, body: sent!.body });
  const answers = await Promise.all([send(), send(), send(), send()]);
  expect(answers.map(answer => answer.status).sort()).toEqual([200, 409, 409, 409]);
  await expect.poll(async () => (await state(brain, asked.purchase_id)).status, { timeout: 60_000 }).toBe('confirmed');
  expect((await send()).status).toBe(409);
  // The same yes for another purchase.
  const other = await ask(agent, shop);
  await fetch(`${brain.url}/pay/${other.purchase_id}/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: brain.url }, body: '{}' });
  const moved = await fetch(`${brain.url}/pay/${other.purchase_id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: brain.url }, body: sent!.body });
  expect(moved.status).toBe(409);
  expect(shop.orders).toHaveLength(1);
});

test('when the bank asks, it stops, says so, and finds the order once the owner is through', async ({ shop, aside, agent }) => {
  shop.afterPay = 'bank';
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Another page opened');
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'bank' });
  const [tab] = [...aside.tabs];
  expect(await tab!.frame({ url: /js\.stripe\.com/ })!.locator('input').evaluateAll(all => all.map(el => (el as HTMLInputElement).value).join(''))).toBe('');
  await tab!.goto(shop.url.replace('checkout', 'done'));
  await phone.getByRole('button', { name: 'Look for the order again', exact: true }).click();
  await ends('Order confirmed');
  expect(shop.orders).toHaveLength(1);
});

for (const [name, line] of [['with dots', '4242.4242.4242.4242'], ['half hidden', '424242******4242'], ['with a group hidden', '42424242 **** 4242']] as const) test(`found again after the bank, the shop’s sentence is quoted without the card’s digits, written ${name}`, async ({ brain, shop, aside, agent }) => {
  test.setTimeout(150_000);
  shop.afterPay = 'bank';
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Another page opened');
  const [tab] = [...aside.tabs];
  await tab!.evaluate(html => { document.body.innerHTML = html; }, `<h1>Example Lamps</h1><p>Payment received from card ${line}</p><p>Order number LAMP-1042</p><p>Total $20.00</p>`);
  await phone.getByRole('button', { name: 'Look for the order again', exact: true }).click();
  await ends('Order confirmed');
  const said = `Payment received from card ${line.replace(/\d/g, '•')}`;
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'confirmed', shop_says: said, order_number: 'LAMP-1042' });
  expect(await state(brain, asked.purchase_id)).toMatchObject({ shop_says: said });
  for (const text of [...agent.heard.slice(1), ...aside.answers, JSON.stringify(await state(brain, asked.purchase_id))]) expect(text).not.toMatch(/4242[^"]{1,8}4242/);
  await noNumberAnywhere(brain.home, [...agent.heard, ...aside.answers]);
});

test('no answer after paying: only the tab it paid in can confirm the order, it never pays again, and says so when it can’t tell', async ({ brain, request, shop, aside, agent }) => {
  test.setTimeout(150_000);
  shop.afterPay = 'nothing_but_paid';
  await sayYes(await ask(agent, shop));
  await ends('Not sure');
  expect(shop.orders).toHaveLength(1);

  shop.orders = []; shop.presses = 0; shop.afterPay = 'nothing';
  aside.pressesTwice = true;
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Not sure');
  expect(shop.orders).toHaveLength(1);
  expect(shop.presses).toBe(1);
  const again = await ask(agent, shop);
  expect(again.earlier_unclear).toHaveLength(2);
  await phone.goto(local(again.approve_url));
  await expect(phone.getByText('An earlier payment here has no clear end').first()).toBeVisible();

  const other = await newAgent(brain, request), theirs = await ask(other, shop, { item: '2 candles' });
  expect(theirs.earlier_unclear).toBeUndefined();
  await phone.goto(local(theirs.approve_url));
  await expect(phone.getByText('A payment here that another agent asked for has no clear end')).toBeVisible();
  expect(await (await fetch(`${brain.url}/pay/${theirs.purchase_id}/state`)).text()).not.toContain('paper lamp');
});

test('nobody reads the number from the screen, the page or its accessibility tree while it is filled in', async ({ shop, aside, agent }) => {
  shop.changeWhenFilled = "document.getElementById('total').textContent='$20.00'";
  const seen: string[] = [];
  let watching = true;
  const read = async () => {
    for (const tab of aside.tabs) for (const frame of tab.frames()) {
      const text = await frame.evaluate(() => `${document.documentElement.innerText}|${Array.from(document.querySelectorAll('input')).filter(el => el.value && el.name !== 'address').map(el => el.type).join()}`).catch(() => '');
      // The browser may keep the card frame in the page's process or give it its own; each is asked in its own way.
      const own = await tab.context().newCDPSession(frame).catch(() => null), devtools = own ?? await tab.context().newCDPSession(tab).catch(() => null);
      const inside = own ? undefined : (await devtools?.send('Page.getFrameTree').catch(() => null))?.frameTree.childFrames?.find(child => child.frame.url === frame.url())?.frame.id;
      // Without the browser's own counters for its elements, which reach 987 in a long run.
      const tree = devtools && (own || inside) ? JSON.stringify(await devtools.send('Accessibility.getFullAXTree', inside ? { frameId: inside } : {}).catch(() => ''), (key, value) => /Ids?$/.test(key) ? undefined : value) : '';
      await devtools?.detach().catch(() => undefined);
      seen.push(text, tree);
    }
  };
  aside.beforePay = () => { void (async () => { while (watching) { await read(); await new Promise(resolve => setTimeout(resolve, 20)); } })(); };
  aside.beforePress = read;
  await sayYes(await ask(agent, shop));
  await ends('Order confirmed');
  watching = false;
  expect(seen.some(text => text.includes('password'))).toBe(true);
  expect(seen.some(text => text.includes('••••'))).toBe(true);
  for (const text of seen) expect(/4242/.test(text) || text.includes(CODE)).toBe(false);
});

test('a page, a message or the agent itself can neither give the yes nor change the purchase', async ({ brain, shop, agent }) => {
  const asked = await ask(agent, shop);
  const post = (what: string, body: unknown, origin?: string) => fetch(`${brain.url}/pay/${asked.purchase_id}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  expect((await post('open', {}, 'https://elsewhere.example')).status).toBe(403);
  expect((await post('open', {})).status).toBe(403);
  expect((await fetch(asked.approve_url)).status).toBe(200); // a link preview
  expect(await state(brain, asked.purchase_id)).toMatchObject({ status: 'requested' });
  expect(shop.loads).toBe(0);
  await post('open', {}, brain.url);
  const ready = await (await fetch(`${brain.url}/pay/${asked.purchase_id}/state`)).json() as { status: string; card: { credential_id: string } };
  expect(ready.status).toBe('ready');
  const made = { credential_id: ready.card.credential_id, client_data: 'AAAA', authenticator_data: 'AAAA', signature: 'AAAA' }, sealed = { key: 'AAAA', iv: 'AAAA', data: 'AAAA' };
  expect((await post('approve', { assertion: made, sealed }, brain.url)).status).toBe(409);
  expect(await state(brain, asked.purchase_id)).toMatchObject({ status: 'ready' });
  for (const tool of ['approve_purchase', 'show_card']) expect(JSON.stringify(await agent.call(tool, {}).catch(error => String(error)))).not.toContain('4242');
  expect(shop.orders).toEqual([]);
});

test('switched off, no new payment starts, not even with a yes', async ({ brain, shop, agent }) => {
  const asked = await ask(agent, shop);
  await phone.goto(local(asked.approve_url));
  await expect(phone.getByRole('heading', { name: 'Pay this?', exact: true })).toBeVisible({ timeout: 20_000 });
  const flip = async (says: string) => {
    const owner = await phone.context().newPage();
    await owner.goto(`${local(brain.url)}/admin/#credentials`);
    await owner.getByRole('switch', { name: 'Card payments', exact: true }).click();
    await expect(owner.getByText(says)).toBeVisible();
    await owner.close(); // a passkey is only asked for in the tab in front
  };
  await flip('Card payments are off. No new payment starts.');
  await phone.getByLabel(/^3-digit code/).fill(CODE);
  await phone.getByRole('button', { name: 'Pay $20.00', exact: true }).click();
  await expect(phone.getByRole('alert')).toContainText('switched off');
  expect(await ask(agent, shop)).toMatchObject({ error: 'payments_not_ready' });
  await flip('Card payments are on.');
  expect(shop.orders).toEqual([]);
});

// Last, because Chromium's stand-in passkey stays locked once it was used without a face.
test('a passkey without Face ID or the phone’s code is no yes, and the owner can still say no', async ({ shop, aside, agent }) => {
  const asked = await ask(agent, shop);
  await passkeys.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  await phone.goto(local(asked.approve_url));
  await phone.getByLabel(/^3-digit code/).fill(CODE);
  await phone.getByRole('button', { name: 'Pay $20.00', exact: true }).click();
  await expect(phone.getByRole('alert')).toBeVisible();
  await phone.getByRole('button', { name: 'No, don’t pay', exact: true }).click();
  await ends('Not paid');
  await expect.poll(() => aside.tabs.size).toBe(0);
  expect(shop.orders).toEqual([]);
});
