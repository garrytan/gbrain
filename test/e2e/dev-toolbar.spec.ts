import { test, expect, Page } from '@playwright/test';

// Fixture data — must match test/fixtures/*.yml
const ADMIN_EMAIL = 'garry@garryslist.org';
const MEMBER_EMAIL = 'verified@example.com';

// Helper: select an admin from the dev toolbar dropdown and wait for reload
async function selectAdmin(page: Page, email: string) {
  const toolbar = page.locator('[data-testid="dev-toolbar"]');
  await toolbar.locator('select[name="email"]').selectOption(email);
  await page.waitForURL('/');
}

test.describe('Dev toolbar', () => {
  test('toolbar is visible with DEV badge', async ({ page }) => {
    await page.goto('/');
    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await expect(toolbar).toBeVisible();
    await expect(toolbar).toContainText('DEV');
  });

  test('quick login as Garry via admin dropdown and see Admin nav link', async ({ page }) => {
    await page.goto('/');

    // Select Garry from the admin dropdown
    await selectAdmin(page, ADMIN_EMAIL);

    // Should reload and now show admin link in navbar
    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).toBeVisible({ timeout: 5000 });
    // Toolbar should show the admin email
    await expect(toolbar).toContainText(ADMIN_EMAIL);
  });

  test('quick login as approved member', async ({ page }) => {
    await page.goto('/');

    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await toolbar.getByRole('button', { name: 'Member' }).click();

    await page.waitForURL('/');
    // Should show member email in toolbar
    await expect(toolbar).toContainText(MEMBER_EMAIL);
    // Should see Account link (logged-in state) in navbar
    await expect(page.locator('nav').getByRole('link', { name: /Verified|Account/ })).toBeVisible({ timeout: 5000 });
  });

  test('quick login as unapproved user', async ({ page }) => {
    await page.goto('/');

    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await toolbar.getByRole('button', { name: 'Unapproved' }).click();

    await page.waitForURL('/');
    // Should show applicant user email in toolbar
    await expect(toolbar).toContainText('applicant@example.com');
  });

  test('logout clears session', async ({ page }) => {
    await page.goto('/');

    // First login as Garry via dropdown
    await selectAdmin(page, ADMIN_EMAIL);
    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await expect(toolbar).toContainText(ADMIN_EMAIL);

    // Now logout
    await toolbar.getByRole('button', { name: 'Log out' }).click();
    await page.waitForURL('/');

    // Admin email should be gone from toolbar
    await expect(toolbar).not.toContainText(ADMIN_EMAIL);
    // Admin nav link should be gone
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });

  test('quick login as 1-star user', async ({ page }) => {
    await page.goto('/');

    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await toolbar.getByRole('button', { name: '1-Star' }).click();

    await page.waitForURL('/');
    // Should show the auto-created 1-star user email
    await expect(toolbar).toContainText('dev-one-star@example.com');
    // Should NOT have admin nav
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });

  test('quick login as blocked user gets session terminated', async ({ page }) => {
    await page.goto('/');

    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    await toolbar.getByRole('button', { name: 'Blocked' }).click();

    await page.waitForURL('/');
    // Blocked users have their session destroyed on every request (authentication.rb:58)
    // so the toolbar should NOT show any email — they're immediately logged out
    await expect(toolbar).not.toContainText('dev-blocked@example.com');
    // Should see "Log in" in nav (not logged in)
    await expect(page.locator('nav').getByRole('link', { name: 'Log in' })).toBeVisible({ timeout: 5000 });
  });

  test('switch between user types without manual login', async ({ page }) => {
    await page.goto('/');
    const toolbar = page.locator('[data-testid="dev-toolbar"]');

    // Login as Garry via dropdown
    await selectAdmin(page, ADMIN_EMAIL);
    await expect(toolbar).toContainText(ADMIN_EMAIL);

    // Switch to member (no logout needed)
    await toolbar.getByRole('button', { name: 'Member' }).click();
    await page.waitForURL('/');
    await expect(toolbar).toContainText(MEMBER_EMAIL);
    // Admin link should be gone
    await expect(page.locator('nav').getByRole('link', { name: 'Admin' })).not.toBeVisible();
  });
});

// ─── Layout regression tests ────────────────────────────────────────
// These catch the bug from PR #425 where fixed positioning hid the
// AdminBar and overlapped the dev toolbar with the navbar.

test.describe('Dev toolbar layout', () => {
  test('dev toolbar does not overlap navbar', async ({ page }) => {
    await page.goto('/');
    const toolbar = page.locator('[data-testid="dev-toolbar"]');
    const nav = page.locator('nav');

    const toolbarBox = await toolbar.boundingBox();
    const navBox = await nav.boundingBox();

    // Navbar top should be at or below toolbar bottom (no overlap)
    expect(navBox!.y).toBeGreaterThanOrEqual(toolbarBox!.y + toolbarBox!.height - 1);
  });

  test('page content is not hidden behind toolbar or navbar', async ({ page }) => {
    await page.goto('/');
    const nav = page.locator('nav');
    const main = page.locator('main');

    const navBox = await nav.boundingBox();
    const mainBox = await main.boundingBox();

    // Main content top should be at or below navbar bottom
    expect(mainBox!.y).toBeGreaterThanOrEqual(navBox!.y + navBox!.height - 1);
  });

  test('admin bar visible on post page and not hidden behind navbar', async ({ page }) => {
    await page.goto('/');
    await selectAdmin(page, ADMIN_EMAIL);

    await page.goto('/posts/published-test-post');

    const adminBar = page.locator('[data-react-component="AdminBar"]');
    await expect(adminBar).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // AdminBar should be visible (not hidden behind navbar)
    await expect(adminBar).toBeVisible();
    const adminBarBox = await adminBar.boundingBox();
    expect(adminBarBox!.height).toBeGreaterThan(0);

    // AdminBar bottom should be above navbar top (no overlap)
    const nav = page.locator('nav');
    const navBox = await nav.boundingBox();
    expect(adminBarBox!.y + adminBarBox!.height).toBeLessThanOrEqual(navBox!.y + 1);
  });
});
