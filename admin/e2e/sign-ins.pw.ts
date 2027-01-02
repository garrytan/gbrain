import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixtures';

test.use({ brainOf: 'sign-ins' });

test('turning encryption on takes a saved sign-in along and names its readable copy until that is gone', async ({ page, brain }) => {
  const folder = join(brain.home, '.gbrain', 'connectors'), file = join(folder, 'imessage.json');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The one service nobody is asked about: only the next sync on its Mac tries it.
  writeFileSync(file, JSON.stringify({ accessToken: 'made-up-helper-token' }), { mode: 0o600 });
  await page.goto(await brain.loginLink());
  await page.goto(`${brain.url}/admin/#credentials`);
  await page.getByRole('button', { name: 'Set up encryption', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up encryption', exact: true });
  await dialog.getByRole('button', { name: 'Show my recovery key', exact: true }).click();
  const recoveryKey = (await dialog.getByTestId('recovery-key').textContent())!;
  await dialog.getByRole('button', { name: 'I saved it in two places', exact: true }).click();
  await dialog.getByLabel('Recovery key', { exact: true }).fill(recoveryKey);
  await dialog.getByRole('button', { name: 'Turn on encryption', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Encryption is on.');

  const left = page.getByRole('listitem').filter({ hasText: 'A readable copy of the iMessage sign-in is still on this computer.' });
  await expect(left).toBeVisible();
  await expect(page.getByText('sign-ins that other programs keep for themselves')).toBeVisible();
  expect(readFileSync(join(brain.home, '.gbrain', 'credentials.json'), 'utf8')).not.toContain('made-up-helper-token');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-left.png` });
  const answered = page.waitForResponse(answer => answer.url().endsWith('/key-files') && answer.request().method() === 'GET');
  await page.getByRole('button', { name: 'Try again now', exact: true }).click();
  expect((await (await answered).json() as { encryption: { readable_sign_ins: string[] } }).encryption.readable_sign_ins).toHaveLength(1);
  await expect(left).toBeVisible();
  expect(existsSync(file)).toBe(true);

  rmSync(file);
  await page.reload();
  await expect(left).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again now', exact: true })).toHaveCount(0);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-gone.png` });
});
