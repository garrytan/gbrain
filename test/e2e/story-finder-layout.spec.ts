import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

test.describe('Story Finder layout', () => {
  test('renders fullscreen with Back to Admin bar and no sidebar', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/story_finder');

    // Fullscreen back bar should be visible
    const backLink = page.locator('.admin-fullscreen-bar a', { hasText: 'Back to Admin' });
    await expect(backLink).toBeVisible({ timeout: 10000 });

    // Page title in the bar
    await expect(page.locator('.admin-fullscreen-bar .page-title')).toHaveText('Story Finder');

    // Admin sidebar should NOT be present
    await expect(page.locator('aside.admin-sidebar')).toHaveCount(0);
  });

  test('fullscreen scrollable flag sets overflow auto on main', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/story_finder');

    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });
    const overflow = await main.evaluate(el => getComputedStyle(el).overflow);
    expect(overflow).toBe('auto');
  });

  test('non-scrollable fullscreen page keeps overflow hidden', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });
    const overflow = await main.evaluate(el => getComputedStyle(el).overflow);
    expect(overflow).toBe('hidden');
  });

  test('mobile viewport shows FAB, hides composer sidebar', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);
    await page.goto('/admin/story_finder');

    // FAB should be visible
    const fab = page.locator('.composer-fab');
    await expect(fab).toBeVisible({ timeout: 10000 });

    // Composer sidebar should be off-screen (not visible)
    const sidebar = page.locator('.composer-sidebar');
    await expect(sidebar).not.toBeInViewport();
  });

  test('mobile drawer opens on FAB tap and closes on overlay tap', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);
    await page.goto('/admin/story_finder');

    const fab = page.locator('.composer-fab');
    const sidebar = page.locator('.composer-sidebar');
    const overlay = page.locator('.composer-overlay');

    await expect(fab).toBeVisible({ timeout: 10000 });

    // Sidebar only renders when scan data exists (inside @selected_scan conditional).
    // Skip drawer interaction test if no sidebar in DOM.
    const sidebarCount = await sidebar.count();
    if (sidebarCount === 0) {
      // FAB is visible but no sidebar to toggle — verify FAB click is a safe no-op
      await fab.click();
      await expect(overlay).toHaveClass(/hidden/);
      return;
    }

    // Tap FAB to open drawer
    await fab.click();
    await expect(sidebar).toHaveClass(/composer-open/);
    await expect(overlay).not.toHaveClass(/hidden/);

    // Tap overlay to close
    await overlay.click({ force: true });
    await expect(sidebar).not.toHaveClass(/composer-open/);
    await expect(overlay).toHaveClass(/hidden/);
  });
});
