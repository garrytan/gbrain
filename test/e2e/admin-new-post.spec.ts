import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/users.yml (admin_user)
// admin@garryslist.org with password 'password'

test.describe('Admin New Post Page', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('new post page loads with segmented control, Write mode active by default', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Segmented control is visible
    const writeBtn = page.locator('button.mode-segment', { hasText: 'Write manually' });
    const generateBtn = page.locator('button.mode-segment', { hasText: 'Generate with AI' });

    await expect(writeBtn).toBeVisible();
    await expect(generateBtn).toBeVisible();

    // Write button is active
    await expect(writeBtn).toHaveClass(/active/);
    await expect(generateBtn).not.toHaveClass(/active/);

    // Write pane is visible, generate pane is hidden
    const writePane = page.locator('[data-mode-switch-target="write"]');
    const generatePane = page.locator('[data-mode-switch-target="generate"]');

    await expect(writePane).toBeVisible();
    await expect(generatePane).toBeHidden();
  });

  test('clicking Generate with AI switches mode and shows pipeline steps + Sanjana checkbox', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Click Generate with AI
    await page.locator('button.mode-segment', { hasText: 'Generate with AI' }).click();

    // Generate pane is now visible
    const generatePane = page.locator('[data-mode-switch-target="generate"]');
    await expect(generatePane).toBeVisible();

    // Write pane is hidden
    const writePane = page.locator('[data-mode-switch-target="write"]');
    await expect(writePane).toBeHidden();

    // Pipeline steps are visible
    const pipelineSteps = page.locator('.pipeline-steps');
    await expect(pipelineSteps).toBeVisible();
    await expect(pipelineSteps.locator('.pipeline-step')).toHaveCount(4);

    // Sanjana mode checkbox is visible
    const outlineCheckbox = page.locator('input[name="outline_only"]');
    await expect(outlineCheckbox).toBeVisible();
    await expect(outlineCheckbox).not.toBeChecked();

    // Check it
    await outlineCheckbox.check();
    await expect(outlineCheckbox).toBeChecked();
  });

  test('submitting generate form with outline_only redirects to edit page', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Switch to generate mode
    await page.locator('button.mode-segment', { hasText: 'Generate with AI' }).click();

    // Fill in prompt
    await page.locator('textarea[name="prompt"]').fill('Write about SF housing zoning reform https://example.com/article');

    // Check outline only
    await page.locator('input[name="outline_only"]').check();

    // Submit and wait for redirect
    const responsePromise = page.waitForResponse(
      resp => resp.url().includes('/admin/posts/generate_from_urls') && resp.status() === 302
    );
    await page.locator('input[type="submit"][value="Generate Post"]').click();

    // Should redirect to edit page
    await page.waitForURL(/\/admin\/posts\/.+\/edit/, { timeout: 10000 });

    // Verify edit page loaded with the new post (title shows "Generating...")
    await expect(page.locator('input[name="post[title]"]')).toHaveValue('Generating...', { timeout: 5000 });
  });
});
