import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

const KEY_TEXT = 'fake-private-file "one" $1\nsecond line\n';

const open = async (page: Page, brain: { url: string; loginLink: () => Promise<string> }) => {
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
};

test('leaving the page while the recovery key is shown takes it off the page', async ({ page, brain }) => {
  await open(page, brain);
  await page.getByRole('button', { name: 'Set up encryption', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up encryption', exact: true });
  await dialog.getByRole('button', { name: 'Show my recovery key', exact: true }).click();
  await expect(dialog.getByTestId('recovery-key')).toContainText('AGE-SECRET-KEY-PQ-1');
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('AGE-SECRET-KEY-PQ-1');
});

test('the owner sets up encryption, then keeps, looks at, replaces and removes a private key file', async ({ page, brain }) => {
  await open(page, brain);
  await expect(page.getByText('What you save here is kept as plain text on the computer that runs GBrain until you set up encryption.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add a file', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Set up encryption', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up encryption', exact: true });
  await dialog.getByRole('button', { name: 'Show my recovery key', exact: true }).click();
  const recoveryKey = (await dialog.getByTestId('recovery-key').textContent())!;
  expect(recoveryKey).toMatch(/^AGE-SECRET-KEY-PQ-1/);
  const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Save as a file', exact: true }).click()]);
  expect(download.suggestedFilename()).toMatch(/^gbrain-recovery-key-rk_[0-9a-f]{16}\.txt$/);
  await dialog.getByRole('button', { name: 'I saved it in two places', exact: true }).click();
  await expect(page.locator('body')).not.toContainText(recoveryKey);
  await dialog.getByLabel('Recovery key', { exact: true }).fill(`${recoveryKey.slice(0, -3)}AAA`);
  await dialog.getByRole('button', { name: 'Turn on encryption', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('That is not a complete gbrain recovery key.');
  await dialog.getByLabel('Recovery key', { exact: true }).fill(recoveryKey);
  await dialog.getByRole('button', { name: 'Turn on encryption', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Encryption is on.');
  await expect(page.getByText('kept as plain text')).toHaveCount(0);
  expect(page.url()).not.toContain('AGE-SECRET');
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, document.cookie]))).not.toContain('AGE-SECRET');

  await page.getByRole('button', { name: 'Add a file', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add a file', exact: true });
  await add.getByLabel('File', { exact: true }).setInputFiles({ name: 'Deploy Key.pem', mimeType: 'application/octet-stream', buffer: Buffer.from(KEY_TEXT) });
  await expect(add).toContainText('Saved as deploy-key.pem');
  await add.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('deploy-key.pem is saved.');
  const row = page.getByRole('row', { name: /deploy-key\.pem/ });
  await expect(row).toContainText('Not backed up away from this computer');
  await row.getByRole('button', { name: 'Show deploy-key.pem', exact: true }).click();
  await expect(row.locator('pre')).toHaveText(KEY_TEXT);
  await expect(row).toContainText(/Hides in \d+s/);
  const [saved] = await Promise.all([page.waitForEvent('download'), row.getByRole('button', { name: 'Save deploy-key.pem to this device', exact: true }).click()]);
  expect(saved.suggestedFilename()).toBe('Deploy Key.pem');
  const chunks: Buffer[] = [];
  for await (const chunk of await saved.createReadStream()) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toBe(KEY_TEXT);

  await row.getByRole('button', { name: 'Replace deploy-key.pem', exact: true }).click();
  const replace = page.getByRole('dialog', { name: 'Replace deploy-key.pem', exact: true });
  await replace.getByLabel('Or paste its content', { exact: true }).fill('fake-pasted-file');
  await replace.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('deploy-key.pem is replaced.');
  await row.getByRole('button', { name: 'Show deploy-key.pem', exact: true }).click();
  await expect(row.locator('pre')).toHaveText('fake-pasted-file\n');

  await row.getByRole('button', { name: 'Remove deploy-key.pem', exact: true }).click();
  await page.getByRole('dialog', { name: 'Remove deploy-key.pem?', exact: true }).getByRole('button', { name: 'Remove for good', exact: true }).click();
  await expect(page.getByText('No files yet.')).toBeVisible();
});

test('a set-up that was started at a terminal asks for the key and names the copy that is still there', async ({ page, brain }) => {
  const answers = [false, true];
  await page.route('**/admin/api/v1/key-files', async route => {
    await route.fulfill({ json: { csrf_token: 'made-up', can_show_keys: true, files: [], encryption: { state: 'unconfirmed', keys_encrypted: false, recovery_id: 'rk_made_up', recovery_key_files: ['/home/alice-example/recovery.key'], machine_key_folder: '/x' } } });
  });
  await page.route('**/admin/api/v1/encryption/confirm', route => { const confirmed = answers.shift()!; return route.fulfill({ json: { confirmed, encryption: { state: 'on', keys_encrypted: true }, notices: confirmed ? [] : [{ code: 'custody_recovery_unconfirmed', message: 'made-up: still there' }] } }); });
  await open(page, brain);
  await page.getByRole('button', { name: 'Set up encryption', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up encryption', exact: true });
  await expect(dialog).toContainText('/home/alice-example/recovery.key');
  await dialog.getByLabel('Recovery key', { exact: true }).fill('fake-key');
  await dialog.getByRole('button', { name: 'Turn on encryption', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('made-up: still there');
  await dialog.getByRole('button', { name: 'Turn on encryption', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Encryption is on.');
});
