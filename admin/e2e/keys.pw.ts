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
