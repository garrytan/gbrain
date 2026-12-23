import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

const FIRST = 'fake browser key "one" $1 0000';
const SECOND = 'fake-browser-key-two-1111';

async function save(page: Page, what: string, name: string | null, secret: string, note = '') {
  await page.getByRole('button', { name: 'Save a key', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Save a key', exact: true });
  await dialog.getByLabel('What is it for?', { exact: true }).selectOption({ label: what });
  if (name !== null) await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Key or password', { exact: true }).fill(secret);
  if (note) await dialog.getByLabel('Note (optional)', { exact: true }).fill(note);
  await dialog.getByRole('button', { name: 'Save key', exact: true }).click();
}

test('the owner saves, looks at, replaces and removes a key, and every step is in the request log', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await expect(page.getByText('No saved keys yet.')).toBeVisible();

  await save(page, 'Something else', 'Router', FIRST, 'The box in the hall');
  await expect(page.getByRole('status')).toContainText('Saved as router:default.');
  const row = page.getByRole('row', { name: /router/ });
  await expect(row).toContainText('The box in the hall');
  await expect(row).toContainText('Only kept for you');
  await expect(page.locator('body')).not.toContainText(FIRST);

  await row.getByRole('button', { name: 'Show router', exact: true }).click();
  await expect(row.locator('code')).toHaveText(FIRST);
  await expect(row).toContainText(/Hides in \d+s/);
  await row.getByRole('button', { name: 'Hide router', exact: true }).click();
  await expect(page.locator('body')).not.toContainText(FIRST);

  await save(page, 'Something else', 'router', SECOND);
  await expect(page.getByRole('alert')).toContainText('A key with this name is already saved.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await row.getByRole('button', { name: 'Replace router', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace router:default', exact: true });
  await replace.getByLabel('Key or password', { exact: true }).fill(SECOND);
  await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(replace).toBeHidden();
  await row.getByRole('button', { name: 'Show router', exact: true }).click();
  await expect(row.locator('code')).toHaveText(SECOND);

  await row.getByRole('button', { name: 'Remove router', exact: true }).click();
  await page.getByRole('dialog', { name: 'Remove this key?', exact: true }).getByRole('button', { name: 'Remove for good', exact: true }).click();
  await expect(page.getByText('No saved keys yet.')).toBeVisible();

  await page.goto(`${brain.url}/admin/#log`);
  await expect(page.getByRole('cell', { name: 'saved_key', exact: true })).toHaveCount(5);
});

test('a key GBrain can use has a switch, and a shown key hides by itself', async ({ page, brain }) => {
  await page.clock.install();
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await save(page, 'Voyage', null, SECOND);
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
  await page.goto(`${brain.url}/admin/#keys`);
  await save(page, 'Something else', 'router', FIRST);
  await page.getByRole('button', { name: 'Show router', exact: true }).click();
  await page.getByRole('button', { name: 'Copy router', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Select the key above and copy it yourself.');
});

test('a link to a key form opens it after signing in', async ({ page, brain }) => {
  await page.goto(`${brain.url}/admin/#keys?add=exa`);
  await expect(page).toHaveURL(/#login$/);
  await page.getByText('Sign in with the owner bootstrap credential', { exact: true }).click();
  await page.getByLabel('Owner bootstrap credential', { exact: true }).fill(brain.ownerToken);
  await page.getByRole('button', { name: 'Sign in as owner', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Save a key', exact: true });
  await expect(dialog.getByLabel('What is it for?', { exact: true })).toHaveValue('exa');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page).toHaveURL(/#keys$/);
});

test('a key saved under the name of a chat sign-in has no buttons, because they would change the sign-in', async ({ page, brain }) => {
  await page.route('**/admin/api/v1/connections?store=vault', async route => {
    const body = await (await route.fetch()).json();
    const row = { credential_id: 'slack:default', provider: 'slack', account: 'default', kind: 'api_key', store: 'vault', label: null, connected_at: null, grant_generation: 1, status: 'connected' };
    await route.fulfill({ json: { ...body, connections: [row] } });
  });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  const row = page.getByRole('row', { name: /slack:default/ });
  await expect(row).toContainText('This name belongs to a sign-in of its own');
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('a refused change stays on the page after the list is loaded again', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await save(page, 'Something else', 'stale', FIRST);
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
    const providers = body.providers.map((row: { provider: string }) => row.provider === 'voyage' ? { ...row, saved_key: state, saved_key_note: `made-up reason: ${state}` } : row);
    await route.fulfill({ json: { ...body, providers } });
  });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await save(page, 'Voyage', null, SECOND);
  const row = page.getByRole('row', { name: /Voyage/ });
  for (state of ['unavailable', 'expired']) {
    await page.reload();
    await expect(row).toContainText(`made-up reason: ${state}`);
    await expect(row).toContainText('Not in use');
    await expect(row.getByRole('switch')).toHaveCount(0);
  }
});

test('replacing a key keeps what was saved about it', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
  await save(page, 'Something else', 'router', FIRST);
  const details = { kind: 'bearer', scopes: ['read', 'write'], mutating: true, offline_capable: true, label: 'The box in the hall' };
  const change = (id: string) => page.evaluate(async ([target, extra, secret]) => {
    const list = await (await fetch('/admin/api/v1/connections?store=vault')).json();
    const saved = list.connections.find((row: { credential_id: string }) => row.credential_id === target);
    const body = JSON.stringify({ secret, save_mode: 'save_unverified', expected_generation: saved.grant_generation, ...(extra as object) });
    return (await fetch(`/admin/api/v1/connections/${encodeURIComponent(target as string)}/secret`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GBrain-CSRF': list.csrf_token }, body })).status;
  }, [id, details, FIRST] as const);
  expect(await change('router:default')).toBe(200);
  await page.reload();
  await page.getByRole('button', { name: 'Replace router', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace router:default', exact: true });
  await replace.getByLabel('Key or password', { exact: true }).fill(SECOND);
  await replace.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(replace).toBeHidden();
  const list = await page.evaluate(async () => (await fetch('/admin/api/v1/connections?store=vault')).json());
  expect(list.connections.find((row: { credential_id: string }) => row.credential_id === 'router:default')).toMatchObject(details);
});

test('the agent logins are listed below the keys, without the login itself, and a failed load leaves the keys alone', async ({ page, brain }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#keys`);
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
  await save(page, 'Something else', 'still-works', FIRST);
  await expect(page.getByRole('row', { name: /still-works/ })).toBeVisible();
  await page.unroute('**/admin/api/agents');
  await page.getByRole('button', { name: 'Load them again', exact: true }).click();
  await expect(table.getByRole('row', { name: /phone agent/ })).toBeVisible();

  await page.getByRole('link', { name: 'Agents', exact: true }).last().click();
  await expect(page).toHaveURL(/#agents$/);
});
