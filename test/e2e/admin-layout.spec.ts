import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

test.describe('Admin layout grid', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
    // Clear localStorage state from previous tests
    await page.evaluate(() => {
      localStorage.removeItem('admin-chat-panel-open');
      localStorage.removeItem('admin-sidebar-collapsed');
    });
  });

  // ════════════════════════════════════════════════
  // Grid structure
  // ════════════════════════════════════════════════

  test('normal admin pages use CSS grid layout', async ({ page }) => {
    await page.goto('/admin');
    const layout = page.locator('.admin-layout');
    await expect(layout).toBeVisible({ timeout: 10000 });

    const display = await layout.evaluate(el => getComputedStyle(el).display);
    expect(display).toBe('grid');
  });

  test('sidebar is sticky, not fixed, on desktop', async ({ page }) => {
    await page.goto('/admin');
    const sidebar = page.locator('aside.admin-sidebar');
    await expect(sidebar).toBeVisible({ timeout: 10000 });

    const position = await sidebar.evaluate(el => getComputedStyle(el).position);
    expect(position).toBe('sticky');
  });

  test('main content has overflow-x auto for table shrinking', async ({ page }) => {
    await page.goto('/admin');
    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });

    const overflow = await main.evaluate(el => getComputedStyle(el).overflowX);
    expect(overflow).toBe('auto');
  });

  // ════════════════════════════════════════════════
  // Chat panel reflow (the original bug)
  // ════════════════════════════════════════════════

  test('opening chat panel shrinks main content width', async ({ page }) => {
    await page.goto('/admin');
    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });

    // Measure main width before opening chat
    const widthBefore = await main.evaluate(el => el.getBoundingClientRect().width);

    // Open chat panel via Stimulus controller
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });

    // Wait for CSS transition
    await page.waitForTimeout(300);

    // Main content should be narrower now
    const widthAfter = await main.evaluate(el => el.getBoundingClientRect().width);
    expect(widthAfter).toBeLessThan(widthBefore);
    // Chat panel is 400px, so main should shrink by approximately that amount
    expect(widthBefore - widthAfter).toBeGreaterThanOrEqual(350);
  });

  test('closing chat panel restores main content width', async ({ page }) => {
    await page.goto('/admin');
    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });

    const widthOriginal = await main.evaluate(el => el.getBoundingClientRect().width);

    // Open then close via Stimulus controller
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });
    await page.waitForTimeout(300);

    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });
    await page.waitForTimeout(300);

    const widthRestored = await main.evaluate(el => el.getBoundingClientRect().width);
    // Should be back to within a few pixels of original
    expect(Math.abs(widthRestored - widthOriginal)).toBeLessThan(5);
  });

  // ════════════════════════════════════════════════
  // Sidebar collapse
  // ════════════════════════════════════════════════

  test('collapsing sidebar expands main content width', async ({ page }) => {
    await page.goto('/admin');
    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });

    const widthBefore = await main.evaluate(el => el.getBoundingClientRect().width);

    // Collapse sidebar via toggle button (goes through Stimulus controller)
    await page.locator('.admin-panel-toggle').click();
    await page.waitForTimeout(300);

    const widthAfter = await main.evaluate(el => el.getBoundingClientRect().width);
    // Sidebar goes from 256px to 48px = ~208px gained
    expect(widthAfter).toBeGreaterThan(widthBefore);
    expect(widthAfter - widthBefore).toBeGreaterThanOrEqual(150);
  });

  test('collapse button toggles sidebar state', async ({ page }) => {
    await page.goto('/admin');
    const collapseBtn = page.locator('.admin-panel-toggle');
    await expect(collapseBtn).toBeVisible({ timeout: 10000 });

    // Click to collapse
    await collapseBtn.click();
    await expect(page.locator('body')).toHaveClass(/admin-sidebar-collapsed/);

    // Click again to expand
    await collapseBtn.click();
    await expect(page.locator('body')).not.toHaveClass(/admin-sidebar-collapsed/);
  });

  test('collapsed sidebar hides nav group items', async ({ page }) => {
    await page.goto('/admin');
    await page.locator('.admin-panel-toggle').click();
    await page.waitForTimeout(300);

    // Nav group items should be hidden when collapsed
    const groupItems = page.locator('.admin-sidebar [data-nav-group-target="items"]');
    const count = await groupItems.count();
    for (let i = 0; i < count; i++) {
      await expect(groupItems.nth(i)).toBeHidden();
    }
  });

  // ════════════════════════════════════════════════
  // Combined states
  // ════════════════════════════════════════════════

  test('collapsed sidebar + open chat gives maximum content space', async ({ page }) => {
    await page.goto('/admin');
    const main = page.locator('main.admin-main');
    await expect(main).toBeVisible({ timeout: 10000 });

    // Start with expanded sidebar, no chat
    const widthDefault = await main.evaluate(el => el.getBoundingClientRect().width);

    // Collapse sidebar via toggle button + open chat via Stimulus controller
    await page.locator('.admin-panel-toggle').click();
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });
    await page.waitForTimeout(300);

    const widthCombined = await main.evaluate(el => el.getBoundingClientRect().width);
    // Net effect: gained ~192px from sidebar, lost 400px from chat = ~208px narrower
    expect(widthCombined).toBeLessThan(widthDefault);
  });

  // ════════════════════════════════════════════════
  // localStorage persistence
  // ════════════════════════════════════════════════

  test('sidebar collapse state persists across navigation', async ({ page }) => {
    await page.goto('/admin');
    await page.locator('.admin-panel-toggle').click();
    await expect(page.locator('body')).toHaveClass(/admin-sidebar-collapsed/);

    // Navigate to another admin page
    await page.goto('/admin/users');
    await page.locator('main.admin-main').waitFor({ timeout: 10000 });

    // Sidebar should still be collapsed
    await expect(page.locator('body')).toHaveClass(/admin-sidebar-collapsed/);

    // localStorage should have the value
    const stored = await page.evaluate(() => localStorage.getItem('admin-sidebar-collapsed'));
    expect(stored).toBe('1');
  });

  test('chat panel state persists across navigation', async ({ page }) => {
    await page.goto('/admin');
    // Wait for layout to be ready (panel exists but has width:0, so not "visible")
    await page.locator('.admin-layout').waitFor({ timeout: 10000 });

    // Open chat via Stimulus controller (which also persists to localStorage)
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });

    // Navigate to another admin page
    await page.goto('/admin/users');
    await page.locator('main.admin-main').waitFor({ timeout: 10000 });

    // Chat should still be open
    await expect(page.locator('body')).toHaveClass(/admin-chat-open/);
  });

  // ════════════════════════════════════════════════
  // Chat panel on fullscreen pages
  // ════════════════════════════════════════════════

  test('chat tab renders on fullscreen pages', async ({ page }) => {
    await page.goto('/admin/inbox');
    const chatTab = page.locator('.admin-chat-toggle-corner');
    await expect(chatTab).toBeVisible({ timeout: 10000 });
  });

  // ════════════════════════════════════════════════
  // Dev toolbar offset
  // ════════════════════════════════════════════════

  test('dev toolbar height is measured and applied as CSS variable', async ({ page }) => {
    await page.goto('/admin');
    await page.locator('.admin-layout').waitFor({ timeout: 10000 });

    const toolbarHeight = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--dev-toolbar-height').trim()
    );
    // In dev mode, toolbar exists and has non-zero height
    expect(toolbarHeight).toMatch(/^\d+px$/);
    expect(parseInt(toolbarHeight)).toBeGreaterThan(0);
  });

  test('chat panel top aligns below dev toolbar', async ({ page }) => {
    await page.goto('/admin');
    await page.locator('.admin-layout').waitFor({ timeout: 10000 });

    // Open chat panel via Stimulus controller
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent("admin-chat:toggle"));
    });
    await page.waitForTimeout(300);

    const toolbarBottom = await page.evaluate(() => {
      const toolbar = document.querySelector('[data-testid="dev-toolbar"]');
      return toolbar ? toolbar.getBoundingClientRect().bottom : 0;
    });

    const panelTop = await page.evaluate(() => {
      const panel = document.getElementById('adminChatPanel');
      return panel ? panel.getBoundingClientRect().top : 0;
    });

    // Panel top should be at or below toolbar bottom
    expect(panelTop).toBeGreaterThanOrEqual(toolbarBottom - 1); // 1px tolerance
  });

  // ════════════════════════════════════════════════
  // Mobile behavior
  // ════════════════════════════════════════════════

  test('mobile viewport uses single column grid', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/admin');
    const layout = page.locator('.admin-layout');
    await expect(layout).toBeVisible({ timeout: 10000 });

    const columns = await layout.evaluate(el =>
      getComputedStyle(el).gridTemplateColumns
    );
    // Should be a single column (1fr resolves to viewport width)
    const columnValues = columns.split(' ').filter(Boolean);
    expect(columnValues.length).toBe(1);
  });

  test('mobile hides sidebar collapse button', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/admin');
    await page.locator('.admin-layout').waitFor({ timeout: 10000 });

    const collapseBtn = page.locator('.admin-panel-toggle');
    await expect(collapseBtn).toBeHidden();
  });
});
