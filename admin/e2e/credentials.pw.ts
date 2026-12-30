import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

test.use({ brainOf: 'credentials' });

const FIRST = 'fake browser key "one" $1 0000';
const SECOND = 'fake-browser-key-two-1111';

const form = (page: Page) => page.getByRole('dialog', { name: 'Add a credential', exact: true });
async function save(page: Page, name: string, secret: string, note = '') {
  await page.getByRole('button', { name: 'Add a credential', exact: true }).click();
  await form(page).getByLabel('Name', { exact: true }).fill(name);
  await form(page).getByLabel('Key', { exact: true }).last().fill(secret);
  if (note) await form(page).getByLabel('Note (optional)', { exact: true }).fill(note);
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form(page)).toBeHidden();
}

test('the owner saves, looks at, replaces and removes a key, and every step is in the request log', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await expect(page.getByText('No keys or website logins yet.')).toBeVisible();

  await save(page, 'Router', FIRST, 'The box in the hall');
  await expect(page.getByRole('status')).toContainText('Router is saved.');
  const row = page.getByRole('row', { name: /router:default/ });
  await expect(row).toContainText('The box in the hall');
  await expect(row.getByRole('switch')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(FIRST);

  await row.getByRole('button', { name: 'Show Router', exact: true }).click();
  await expect(row.locator('code')).toHaveText(FIRST);
  await expect(row).toContainText(/Hides in \d+s/);
  await row.getByRole('button', { name: 'Hide Router', exact: true }).click();
  await expect(page.locator('body')).not.toContainText(FIRST);

  await save(page, 'Router', SECOND);
  await page.getByRole('row', { name: /router-2:default/ }).getByRole('button', { name: 'Remove Router', exact: true }).click();
  await page.getByRole('dialog', { name: 'Remove Router?', exact: true }).getByRole('button', { name: 'Remove for good', exact: true }).click();
  await expect(page.getByRole('row', { name: /router-2:default/ })).toHaveCount(0);

  await row.getByRole('button', { name: 'Replace Router', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace the key for Router', exact: true });
  await replace.getByLabel('New key', { exact: true }).fill(SECOND);
  await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(replace).toBeHidden();
  await row.getByRole('button', { name: 'Show Router', exact: true }).click();
  await expect(row.locator('code')).toHaveText(SECOND);

  await row.getByRole('button', { name: 'Remove Router', exact: true }).click();
  await page.getByRole('dialog', { name: 'Remove Router?', exact: true }).getByRole('button', { name: 'Remove for good', exact: true }).click();
  await expect(page.getByText('No keys or website logins yet.')).toBeVisible();

  await page.goto(`${brain.url}/admin/#log`);
  await expect(page.getByRole('cell', { name: 'saved_key', exact: true })).toHaveCount(7);
});

test('a key shown right after it was replaced stays on the page while the list is slow to load', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'Doorbell', FIRST);
  const list = '**/admin/api/v1/connections?store=vault';
  await page.route(list, async route => { const response = await route.fetch(); await new Promise(done => setTimeout(done, 1_500)); await route.fulfill({ response }); });
  const loaded = page.waitForResponse(list);
  await page.getByRole('button', { name: 'Replace Doorbell', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace the key for Doorbell', exact: true });
  await replace.getByLabel('New key', { exact: true }).fill(SECOND);
  await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(replace).toBeHidden();
  await page.getByRole('button', { name: 'Show Doorbell', exact: true }).click();
  await expect(page.locator('code')).toHaveText(SECOND);
  await loaded;
  await page.waitForTimeout(500);
  await expect(page.locator('code')).toHaveText(SECOND);
});

test('a key GBrain can use has a switch, and a shown key hides by itself', async ({ page, brain }) => {
  await page.clock.install();
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'Voyage', SECOND);
  const toggle = page.getByRole('switch', { name: 'GBrain uses Voyage', exact: true });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('status')).toContainText('The key is still saved.');
  await page.getByRole('button', { name: 'Show Voyage', exact: true }).click();
  await expect(page.locator('code')).toHaveText(SECOND);
  await page.clock.fastForward(31_000);
  await expect(page.locator('body')).not.toContainText(SECOND);
  await page.getByRole('button', { name: 'Show Voyage', exact: true }).click();
  await expect(page.locator('code')).toHaveText(SECOND);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('body')).not.toContainText(SECOND);
});

test('without a clipboard, as on a plain http address of the local network, Copy says to copy by hand', async ({ page, brain }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'Router', FIRST);
  await page.getByRole('button', { name: 'Show Router', exact: true }).click();
  await page.getByRole('button', { name: 'Copy Router', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Select it above and copy it yourself.');
});

test('a website login is saved, opened, edited without its password, and named after the website', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await page.getByRole('button', { name: 'Add a credential', exact: true }).click();
  await form(page).getByLabel('Website login', { exact: true }).check();
  await form(page).getByLabel('Website', { exact: true }).fill('https://www.shop.example.com/login?next=%2Fcart');
  await form(page).getByLabel('Username or email', { exact: true }).fill('alice+shop@example.com');
  await form(page).getByLabel('Password', { exact: true }).fill(FIRST);
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('shop.example.com is saved.');
  const row = page.getByRole('row', { name: /login-shop-example-com:default/ });
  await expect(row.getByRole('link')).toHaveAttribute('href', 'https://www.shop.example.com/login?next=%2Fcart');
  await expect(row).toContainText('alice+shop@example.com');
  await expect(row.getByRole('switch')).toHaveCount(0);

  await row.getByRole('button', { name: 'Edit shop.example.com', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit shop.example.com', exact: true });
  await expect(edit.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  await edit.getByLabel('Name (optional)', { exact: true }).fill('The shop');
  await edit.getByLabel('Website', { exact: true }).fill('javascript:alert(1)');
  await edit.getByLabel('Username or email', { exact: true }).fill('');
  await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(row).toContainText('The shop');
  await expect(row).not.toContainText('alice+shop@example.com');
  await expect(row).toContainText('javascript:alert(1)');
  await expect(row.getByRole('link')).toHaveCount(0);
  await row.getByRole('button', { name: 'Show The shop', exact: true }).click();
  await expect(row.locator('code')).toHaveText(FIRST);
});

test('a second key for a provider is saved beside the first, and the owner can keep GBrain from using one', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await page.getByRole('button', { name: 'Add a credential', exact: true }).click();
  await form(page).getByLabel('Name', { exact: true }).fill('Anthropic');
  await form(page).getByLabel('Key', { exact: true }).last().fill(FIRST);
  await form(page).getByLabel('Let GBrain use this Anthropic key', { exact: true }).uncheck();
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row', { name: /anthropic:default/ }).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Add a credential', exact: true }).click();
  await form(page).getByLabel('Name', { exact: true }).fill('anthropic');
  await expect(form(page)).toContainText('A key for Anthropic is saved already.');
  await expect(form(page).getByRole('checkbox')).toHaveCount(0);
  await form(page).getByLabel('Key', { exact: true }).last().fill(SECOND);
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row', { name: /anthropic-2:default/ }).getByRole('switch')).toHaveCount(0);
});

test('a page left open through a restart of the server still saves', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  let first = true;
  await page.route('**/admin/api/v1/connections?store=vault', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: first ? { ...body, csrf_token: '0'.repeat(64) } : body });
    first = false;
  });
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'after restart', FIRST);
  await expect(page.getByRole('row', { name: /after-restart:default/ })).toBeVisible();
});

test('Log out ends this browser’s sign-in and no other one', async ({ page, brain, browser }) => {
  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await other.goto(await brain.loginLink());
  await page.goto(await brain.loginLink());
  const cookies = (await page.context().cookies(`${brain.url}/admin/`)).filter(cookie => cookie.name.startsWith('gbrain_admin'));
  for (const cookie of cookies) expect(Math.abs(cookie.expires - (Date.now() / 1000 + 24 * 60 * 60))).toBeLessThan(60);
  expect(cookies.length).toBe(1);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL(/#login$/);
  expect(await page.evaluate(async () => (await fetch('/admin/api/v1/connections?store=vault')).status)).toBe(401);
  await other.goto(`${brain.url}/admin/#credentials`);
  await other.reload();
  await expect(other.getByRole('button', { name: 'Add a credential', exact: true })).toBeEnabled();
  await elsewhere.close();
});

test('a link to a key form opens it after signing in', async ({ page, brain }) => {
  await page.goto(`${brain.url}/admin/#keys?add=exa`);
  await expect(page).toHaveURL(/#login$/);
  await page.getByText('Sign in with the owner bootstrap credential', { exact: true }).click();
  await page.getByLabel('Owner bootstrap credential', { exact: true }).fill(brain.ownerToken);
  await page.getByRole('button', { name: 'Sign in as owner', exact: true }).click();
  await expect(form(page).getByLabel('Name', { exact: true })).toHaveValue('Exa');
  await form(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/#credentials$/);
});

test('a key saved under the name of a chat sign-in has no buttons, because they would change the sign-in', async ({ page, brain }) => {
  await page.route('**/admin/api/v1/connections?store=vault', async route => {
    const body = await (await route.fetch()).json();
    const row = { credential_id: 'slack:default', provider: 'slack', account: 'default', kind: 'api_key', store: 'vault', label: null, title: null, url: null, username: null, saved_as: null, connected_at: null, grant_generation: 1, status: 'connected' };
    await route.fulfill({ json: { ...body, connections: [row] } });
  });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  const row = page.getByRole('row', { name: /slack:default/ });
  await expect(row).toContainText('This name belongs to a sign-in of its own');
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('a refused change stays on the page after the list is loaded again', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'stale', FIRST);
  const row = page.getByRole('row', { name: /stale/ });
  await page.route('**/revoke', route => route.fulfill({ status: 409, json: { code: 'GENERATION_CONFLICT', detail: 'The key was changed somewhere else.' } }));
  await row.getByRole('button', { name: 'Remove stale', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove for good', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Remove stale', exact: true })).toBeEnabled();
  await expect(page.getByRole('alert')).toContainText('The key was changed somewhere else.');
});

test('a key GBrain cannot use right now has no switch, because the page cannot tell which way it stands', async ({ page, brain }) => {
  let state = 'unavailable';
  await page.route('**/admin/api/v1/connections?store=vault', async route => {
    const body = await (await route.fetch()).json();
    const providers = body.providers.map((row: { provider: string }) => row.provider === 'gemini' ? { ...row, saved_key: state, saved_key_note: `made-up reason: ${state}` } : row);
    await route.fulfill({ json: { ...body, providers } });
  });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'Gemini', SECOND);
  const row = page.getByRole('row', { name: /gemini:default/ });
  for (state of ['unavailable', 'expired']) {
    await page.reload();
    await expect(row).toContainText(`made-up reason: ${state}`);
    await expect(row).toContainText('GBrain isn’t using it.');
    await expect(row.getByRole('switch')).toHaveCount(0);
  }
});

test('a key typed while the server has its own asks to go first, and the page shows a refusal and what the key replaces', async ({ page, brain }) => {
  let row: Record<string, unknown> = { key_in_use: 'environment', env_var_name: 'OPENAI_API_KEY', saved_key_can_go_first: true };
  let refuse = true;
  const sent: Array<Record<string, unknown>> = [];
  await page.route('**/admin/api/v1/connections?store=vault', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, providers: body.providers.map((provider: { provider: string }) => provider.provider === 'openai' ? { ...provider, ...row } : provider) } });
  });
  await page.route('**/admin/api/v1/connections/openai*default/secret', async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push(body);
    if (refuse) { await route.fulfill({ status: 422, json: { code: 'PROBE_FAILED', detail: 'OpenAI refused this key. Nothing was saved.' } }); return; }
    const { use_first: _asked, ...plain } = body;
    await route.continue({ postData: JSON.stringify(plain) });
  });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await page.getByRole('button', { name: 'Add a credential', exact: true }).click();
  await form(page).getByLabel('Name', { exact: true }).fill('OpenAI');
  await form(page).getByLabel('Key', { exact: true }).last().fill(FIRST);
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form(page).getByRole('alert')).toHaveText('OpenAI refused this key. Nothing was saved.');
  refuse = false;
  await form(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form(page)).toBeHidden();
  row = { key_in_use: 'saved', saved_key: 'on', saved_key_can_go_first: true, saved_key_first: true, fallback_key: 'environment', fallback_env_var_name: 'OPENAI_API_KEY' };
  await page.reload();
  await expect(page.getByRole('row', { name: /openai:default/ })).toContainText('GBrain uses it before OPENAI_API_KEY.');
  const replace = page.getByRole('dialog', { name: 'Replace the key for OpenAI', exact: true });
  const change = async () => {
    await page.getByRole('button', { name: 'Replace OpenAI', exact: true }).click();
    await replace.getByLabel('New key', { exact: true }).fill(SECOND);
    await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
    await expect(replace).toBeHidden();
  };
  await change();
  row = { ...row, key_in_use: 'environment', saved_key: 'off' };
  await page.reload();
  await change();
  row = { key_in_use: 'none', saved_key: 'on', saved_key_can_go_first: true, saved_key_first: false };
  await page.reload();
  await change();
  expect(sent.map(body => body.use_first)).toEqual([true, true, true, undefined, undefined]);
});

test('replacing a key keeps what was saved about it', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await save(page, 'Hall router', FIRST);
  const details = { kind: 'bearer', scopes: ['read', 'write'], mutating: true, offline_capable: true, label: 'The box in the hall' };
  const change = (id: string) => page.evaluate(async ([target, extra, secret]) => {
    const list = await (await fetch('/admin/api/v1/connections?store=vault')).json();
    const saved = list.connections.find((row: { credential_id: string }) => row.credential_id === target);
    const body = JSON.stringify({ secret, save_mode: 'save_unverified', expected_generation: saved.grant_generation, ...(extra as object) });
    return (await fetch(`/admin/api/v1/connections/${encodeURIComponent(target as string)}/secret`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GBrain-CSRF': list.csrf_token }, body })).status;
  }, [id, details, FIRST] as const);
  expect(await change('hall-router:default')).toBe(200);
  await page.reload();
  await page.getByRole('button', { name: 'Replace Hall router', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace the key for Hall router', exact: true });
  await replace.getByLabel('New key', { exact: true }).fill(SECOND);
  await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(replace).toBeHidden();
  const list = await page.evaluate(async () => (await fetch('/admin/api/v1/connections?store=vault')).json());
  expect(list.connections.find((row: { credential_id: string }) => row.credential_id === 'hall-router:default')).toMatchObject(details);
});

test('the agent logins are listed below the keys, without the login itself, and a failed load leaves the keys alone', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await expect(page.getByText('No agent has a login yet.')).toBeVisible();
  const mint = (name: string) => page.evaluate(async made => (await (await fetch('/admin/api/api-keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: made, scopes: ['read'] }) })).json()) as { token: string }, name);
  const { token } = await mint('phone agent');
  await mint('old agent');
  expect(token.length).toBeGreaterThan(20);
  await page.route('**/admin/api/agents', async route => {
    const rows = await (await route.fetch()).json();
    await route.fulfill({ json: rows.map((row: { name: string }) => row.name === 'old agent' ? { ...row, status: 'revoked' } : row) });
  });
  await page.reload();
  const table = page.getByRole('table', { name: 'Agent logins', exact: true });
  const row = table.getByRole('row', { name: /phone agent/ });
  await expect(row).toContainText('API key');
  await expect(row).toContainText('read');
  await expect(row).toContainText('Never');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(table).not.toContainText('old agent');
  await expect(page.locator('body')).not.toContainText(token);

  await page.route('**/admin/api/agents', route => route.fulfill({ status: 503, json: { error: 'service_unavailable' } }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('The agent logins could not be loaded.');
  await save(page, 'still-works', FIRST);
  await expect(page.getByRole('row', { name: /still-works/ })).toBeVisible();
  await page.unroute('**/admin/api/agents');
  await page.getByRole('button', { name: 'Load them again', exact: true }).click();
  await expect(table.getByRole('row', { name: /phone agent/ })).toBeVisible();

  await page.getByRole('link', { name: 'Agents', exact: true }).last().click();
  await expect(page).toHaveURL(/#agents$/);
});
