import { test, expect, Page } from '@playwright/test';

const ADMIN_EMAIL = 'garry@garryslist.org';

// Helper: wait for a Turbo form submission to fully complete (redirect + load)
async function waitForNavigation(page: Page) {
  await page.waitForURL('/');
  await page.waitForLoadState('networkidle');
}

// Helper: click a dev toolbar button and wait for full navigation
async function clickToolbarButton(page: Page, name: string) {
  await page.locator('[data-testid="dev-toolbar"]').getByRole('button', { name }).click();
  await waitForNavigation(page);
}

// Helper: select an admin from the dev toolbar dropdown and wait for full navigation
async function selectAdmin(page: Page, email: string) {
  await page.locator('[data-testid="dev-toolbar"]').locator('select[name="email"]').selectOption(email);
  await waitForNavigation(page);
}

// Helper: get the email shown in the dev toolbar (if any)
async function toolbarEmail(page: Page): Promise<string> {
  return page.locator('[data-testid="dev-toolbar"]').innerText();
}

test.describe('Dev toolbar', () => {
  test('toolbar is visible with DEV badge', async ({ page }) => {
    await page.goto('/');

    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await expect(toolbar).toBeVisible();
    await expect(toolbar).toContainText('DEV');
  });

  test('quick login as admin shows Admin nav link', async ({ page }) => {
    await page.goto('/');
    await selectAdmin(page, ADMIN_EMAIL);

    await expect(page.locator('[data-testid="dev-toolbar"]')).toContainText(ADMIN_EMAIL);
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).toBeVisible();
  });

  test('quick login as member shows logged-in state', async ({ page }) => {
    await page.goto('/');
    await clickToolbarButton(page, 'Member');

    // Should be logged in as some non-admin member (exact email depends on DB ordering)
    await expect(page.locator('[data-testid="dev-toolbar"]')).toContainText('@');
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });

  test('quick login as unapproved user shows logged-in state', async ({ page }) => {
    await page.goto('/');
    await clickToolbarButton(page, 'Unapproved');

    await expect(page.locator('[data-testid="dev-toolbar"]')).toContainText('@');
  });

  test('logout clears session', async ({ page }) => {
    await page.goto('/');
    await selectAdmin(page, ADMIN_EMAIL);
    await expect(page.locator('[data-testid="dev-toolbar"]')).toContainText(ADMIN_EMAIL);

    await clickToolbarButton(page, 'Log out');

    await expect(page.locator('[data-testid="dev-toolbar"]')).not.toContainText(ADMIN_EMAIL);
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });

  test('quick login as 1-star user has no admin access', async ({ page }) => {
    await page.goto('/');
    await clickToolbarButton(page, '1-Star');

    await expect(page.locator('[data-testid="dev-toolbar"]')).toContainText('@');
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });

  test('blocked user gets session terminated', async ({ page }) => {
    await page.goto('/');
    await clickToolbarButton(page, 'Blocked');

    // Blocked users have their session destroyed on every request (authentication.rb:58)
    await expect(page.locator('nav').getByRole('link', { name: 'Log in' })).toBeVisible();
  });

  test('switch between user types without manual login', async ({ page }) => {
    await page.goto('/');
    await selectAdmin(page, ADMIN_EMAIL);
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).toBeVisible();

    await clickToolbarButton(page, 'Member');
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });
});

// ─── Layout regression tests ────────────────────────────────────────
// These catch the bug from PR #425 where fixed positioning hid the
// AdminBar and overlapped the dev toolbar with the navbar.

test.describe('Dev toolbar layout', () => {
  test('dev toolbar does not overlap navbar', async ({ page }) => {
    await page.goto('/');

    const toolbarBox = await page.locator('[data-testid="dev-toolbar"]').boundingBox();
    const navBox = await page.locator('nav').boundingBox();
    expect(toolbarBox).toBeTruthy();
    expect(navBox).toBeTruthy();

    expect(navBox!.y).toBeGreaterThanOrEqual(toolbarBox!.y + toolbarBox!.height - 1);
  });

  test('page content is not hidden behind toolbar or navbar', async ({ page }) => {
    await page.goto('/');

    const navBox = await page.locator('nav').boundingBox();
    const mainBox = await page.locator('main').boundingBox();
    expect(navBox).toBeTruthy();
    expect(mainBox).toBeTruthy();

    expect(mainBox!.y).toBeGreaterThanOrEqual(navBox!.y + navBox!.height - 1);
  });

  test('admin bar visible on post page and not hidden behind navbar', async ({ page }) => {
    await page.goto('/');
    await selectAdmin(page, ADMIN_EMAIL);
    await page.waitForLoadState('networkidle');

    await page.goto('/posts/published-test-post', { waitUntil: 'networkidle', timeout: 15000 });

    const adminBar = page.locator('[data-react-component="AdminBar"]');
    await expect(adminBar).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });
    await expect(adminBar).toBeVisible();

    const adminBarBox = await adminBar.boundingBox();
    const navBox = await page.locator('nav').boundingBox();
    expect(adminBarBox).toBeTruthy();
    expect(navBox).toBeTruthy();

    expect(adminBarBox!.height).toBeGreaterThan(0);
    expect(adminBarBox!.y + adminBarBox!.height).toBeLessThanOrEqual(navBox!.y + 1);
  });
});
