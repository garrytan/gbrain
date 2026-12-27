import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIRequestContext, CDPSession, Page } from '@playwright/test';
import { test as base, expect } from './fixtures';
import { AsideStandIn, Shop } from './shop';

const NUMBER = '4242424242424242', CODE = '987';
interface Asked { purchase_id: string; approve_url: string; status: string; message: string; total: string; card: string | null; earlier_unclear?: unknown[] }
interface Agent { call: (tool: string, args: Record<string, unknown>) => Promise<Asked & { error?: string }>; heard: string[] }

/** One brain and one phone for the file, as the owner has. Every test gets its own shop and its own Aside. */
const test = base.extend<{ shop: Shop; aside: AsideStandIn; agent: Agent }, {}>({
  shop: async ({}, use) => { const shop = await new Shop().start(); await use(shop); shop.stop(); },
  aside: async ({ browser }, use) => { const aside = await new AsideStandIn(browser).start(); await use(aside); await aside.stop(); },
  agent: async ({ brain, request }, use) => { await use(await newAgent(brain, request)); },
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

/** The phone: a browser with its own passkey store, on localhost because passkeys need a name and not an address. */
let phone: Page, passkeys: CDPSession, authenticatorId: string;
const local = (url: string) => url.replace('127.0.0.1', 'localhost');
const open = async (brain: { url: string; loginLink: () => Promise<string> }) => { await phone.goto(local(await brain.loginLink())); await phone.goto(`${local(brain.url)}/admin/#credentials`); };
const state = async (brain: { url: string }, id: string) => await (await fetch(`${brain.url}/pay/${id}/state`)).json() as { status: string; code: string | null };

test.beforeAll(async ({ browser }) => {
  phone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  passkeys = await phone.context().newCDPSession(phone);
  await passkeys.send('WebAuthn.enable');
  ({ authenticatorId } = await passkeys.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } }));
});
test.afterAll(async () => { await phone.context().close(); });

test.beforeEach(async ({ brain, aside }) => {
  await open(brain);
  const section = phone.getByRole('region', { name: 'Card payments', exact: true });
  if (await section.getByRole('button', { name: 'Add a card', exact: true }).or(section.getByRole('button', { name: 'Replace card', exact: true })).textContent() === 'Add a card') {
    await section.getByRole('button', { name: 'Add a card', exact: true }).click();
    const form = phone.getByRole('dialog', { name: 'Add a card', exact: true });
    await form.getByLabel('Card number', { exact: true }).fill('4111 1111 1111 1112');
    await form.getByLabel('Expiry date', { exact: true }).fill('12/34');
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

test('the agent asks, the owner says yes on the phone, and the shop is paid once', async ({ brain, shop, aside, agent }) => {
  const asked = await ask(agent, shop);
  expect(asked).toMatchObject({ status: 'requested', total: '$20.00', card: null });
  expect(shop.loads).toBe(0);
  await sayYes(asked);
  await ends('Paid');
  expect(shop.orders).toEqual([{ number: NUMBER, exp: '1234', cvc: CODE, total: '20.00' }]);
  expect(shop.presses).toBe(1);
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'paid', card: 'ending 4242' });
  await expect(phone.getByAltText('What the shop showed afterwards')).toBeVisible();
  await noNumberAnywhere(brain.home, [...agent.heard, brain.printed(), ...aside.seen, ...aside.answers, await phone.content()]);
  await open(brain);
  await expect(phone.getByRole('table', { name: 'Card payment receipts', exact: true })).toContainText('1 paper lamp');
});

test('a changed total, cart or address after the yes stops it before anything is filled in', async ({ shop, aside, agent }) => {
  for (const [change, message] of [
    [() => { shop.total = '35.00'; }, 'The total changed after your yes.'],
    [() => { shop.total = '35.00'; shop.button = 'Pay $35.00'; }, 'The total changed after your yes.'],
    [() => { shop.address = '2 Other Street'; }, 'The checkout changed after your yes'],
    [() => { shop.frame = 'https://frames.example/card.html'; }, 'isn’t one by Stripe or Shopify'],
    [() => { shop.ownFields = true; }, 'isn’t one by Stripe or Shopify'],
  ] as const) {
    Object.assign(shop, { total: '20.00', button: 'Pay now', address: '1 Example Street', frame: 'https://js.stripe.com/v3/card.html', ownFields: false });
    aside.beforePay = change;
    const asked = await ask(agent, shop, { pay_button: 'Pay' });
    await sayYes(asked);
    await ends('Not paid');
    await expect(phone.getByRole('status')).toContainText(message);
    expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'refused' });
  }
  expect(shop.orders).toEqual([]);
  expect(shop.presses).toBe(0);
  expect(aside.tabs.size).toBe(0);
});

test('a total or shop that changes once the card is in empties the fields and pays nothing', async ({ shop, aside, agent }) => {
  shop.changeWhenFilled = "document.getElementById('total').textContent='$90.00'";
  await sayYes(await ask(agent, shop));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('The total changed after your yes.');
  expect(shop.orders).toEqual([]);
  expect(shop.presses).toBe(0);
  expect(aside.tabs.size).toBe(0);
});

test('a shop that sends the order off by itself once the card is in is never called unpaid', async ({ shop, aside, agent }) => {
  shop.changeWhenFilled = "document.getElementById('pay').remove();setTimeout(()=>fetch('/order',{method:'POST',body:'{}'}).then(()=>{location.href='/done'}),1500)";
  await sayYes(await ask(agent, shop));
  await ends('Not sure');
  expect(shop.orders).toHaveLength(1);
  expect(shop.presses).toBe(0);
  expect(aside.tabs.size).toBe(0);
});

test('a shop with its own card fields, or a form in an unknown frame, never gets as far as the yes', async ({ shop, agent }) => {
  shop.ownFields = true; shop.formGoesTo = 'https://elsewhere.example/collect';
  await phone.goto(local((await ask(agent, shop)).approve_url));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('isn’t one by Stripe or Shopify');
  shop.ownFields = false; shop.frame = 'https://frames.example/card.html';
  await phone.goto(local((await ask(agent, shop)).approve_url));
  await ends('Not paid');
  expect(shop.orders).toEqual([]);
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
    await ends(after ? 'Not paid' : 'Paid');
    expect(shop.swaps).toBe(after ? 1 : 0);
    expect(shop.stolen.filter(value => /\d/.test(value))).toEqual([]);
  }
  expect(shop.orders).toHaveLength(1);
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
  await expect(phone.getByRole('status')).toContainText('It shows $20.00.');
  shop.button = 'Pay $25.00';
  await phone.goto(local((await ask(agent, shop, { pay_button: 'Pay' })).approve_url));
  await ends('Not paid');
  await expect(phone.getByRole('status')).toContainText('It shows $25.00.');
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
  await expect.poll(async () => (await state(brain, asked.purchase_id)).status, { timeout: 60_000 }).toBe('paid');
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
  await ends('Your bank is asking');
  expect(await agent.call('purchase_status', { purchase_id: asked.purchase_id })).toMatchObject({ status: 'bank' });
  const [tab] = [...aside.tabs];
  expect(await tab!.frame({ url: /js\.stripe\.com/ })!.locator('input').evaluateAll(all => all.map(el => (el as HTMLInputElement).value))).toEqual(['', '', '']);
  await tab!.goto(shop.url.replace('checkout', 'done'));
  await phone.getByRole('button', { name: 'Look for the order again', exact: true }).click();
  await ends('Paid');
  expect(shop.orders).toHaveLength(1);
});

test('no answer after paying: it looks for the order, never pays again, and says so when it can’t tell', async ({ brain, request, shop, aside, agent }) => {
  test.setTimeout(150_000);
  shop.afterPay = 'nothing_but_paid';
  await sayYes(await ask(agent, shop));
  await ends('Paid');
  expect(shop.orders).toHaveLength(1);

  shop.orders = []; shop.presses = 0; shop.afterPay = 'nothing';
  aside.pressesTwice = true;
  const asked = await ask(agent, shop);
  await sayYes(asked);
  await ends('Not sure');
  expect(shop.orders).toHaveLength(1);
  expect(shop.presses).toBe(1);
  const again = await ask(agent, shop);
  expect(again.earlier_unclear).toHaveLength(1);
  await phone.goto(local(again.approve_url));
  await expect(phone.getByText('An earlier payment here has no clear end')).toBeVisible();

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
      const tree = devtools && (own || inside) ? JSON.stringify(await devtools.send('Accessibility.getFullAXTree', inside ? { frameId: inside } : {}).catch(() => '')) : '';
      await devtools?.detach().catch(() => undefined);
      seen.push(text, tree);
    }
  };
  aside.beforePay = () => { void (async () => { while (watching) { await read(); await new Promise(resolve => setTimeout(resolve, 20)); } })(); };
  aside.beforePress = read;
  await sayYes(await ask(agent, shop));
  await ends('Paid');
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
