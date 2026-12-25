import { test, expect } from './fixtures';

const PAGES = [['Dashboard', 'dashboard'], ['Agents', 'agents'], ['Credentials', 'credentials'], ['Request Log', 'log'], ['Calibration', 'calibration'], ['Jobs Watch', 'jobs']] as const;

test('on a phone the menu opens, reaches every page and closes', async ({ page, brain }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(await brain.loginLink());
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  for (const [label, hash] of PAGES) {
    const link = page.getByRole('link', { name: label, exact: true });
    await expect(link).toBeHidden();
    await menu.click();
    await expect(page.getByRole('button', { name: 'Sign out everywhere', exact: true })).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#${hash}$`));
    await expect(link).toBeHidden();
    await menu.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
  }
});

test('the phone menu works with only a keyboard', async ({ page, brain }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(await brain.loginLink());
  const menu = page.locator('.menu-button');
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Dashboard', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#agents$/);
  await expect(menu).toBeFocused();
});

test('a wide screen keeps the sidebar and has no menu button', async ({ page, brain }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(await brain.loginLink());
  await expect(page.locator('.menu-button')).toBeHidden();
  await page.getByRole('link', { name: 'Request Log', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#log$/);
});
