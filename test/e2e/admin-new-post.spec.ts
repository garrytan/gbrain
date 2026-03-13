import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/users.yml (admin_user)
// admin@garryslist.org with password 'password'

test.describe('Admin New Post Page', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('new post page loads with segmented control, Generate mode active by default', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Segmented control is visible
    const writeBtn = page.locator('button.mode-segment', { hasText: 'Write manually' });
    const generateBtn = page.locator('button.mode-segment', { hasText: 'Generate with AI' });

    await expect(writeBtn).toBeVisible();
    await expect(generateBtn).toBeVisible();

    // Generate button is active
    await expect(generateBtn).toHaveClass(/active/);
    await expect(writeBtn).not.toHaveClass(/active/);

    // Generate pane is visible, write pane is hidden
    const writePane = page.locator('[data-mode-switch-target="write"]');
    const generatePane = page.locator('[data-mode-switch-target="generate"]');

    await expect(generatePane).toBeVisible();
    await expect(writePane).toBeHidden();
  });

  test('Generate mode is default and shows pipeline steps + Sanjana checkbox', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Generate pane is visible by default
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

  test('Generate mode shows tier selector and skip discovery checkbox', async ({ page }) => {
    await page.goto('/admin/posts/new');

    const generatePane = page.locator('[data-mode-switch-target="generate"]');
    await expect(generatePane).toBeVisible();

    // Tier radio buttons exist
    const quickRadio = page.locator('input[name="tier"][value="quick"]');
    const lfgRadio = page.locator('input[name="tier"][value="lfg"]');

    // Quick is checked by default
    await expect(quickRadio).toBeChecked();
    await expect(lfgRadio).not.toBeChecked();

    // Click LFG label (radio is visually hidden behind styled pill)
    await page.locator('.tier-option-inner', { hasText: 'LFG' }).click();
    await expect(lfgRadio).toBeChecked();
    await expect(quickRadio).not.toBeChecked();

    // Skip discovery checkbox is visible and unchecked
    const skipDiscovery = page.locator('input[name="skip_discovery"]');
    await expect(skipDiscovery).not.toBeChecked();

    // Click the label to check it (checkbox is also custom-styled)
    await page.locator('.option-check-label', { hasText: 'Skip discovery' }).click();
    await expect(skipDiscovery).toBeChecked();
  });

  test('submitting generate form with outline_only redirects to edit page', async ({ page }) => {
    await page.goto('/admin/posts/new');

    // Generate mode is active by default — fill in prompt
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

    // Verify edit page loaded with the generating overlay (form is hidden during generation)
    await expect(page.locator('.generating-overlay')).toBeVisible({ timeout: 5000 });
  });
});
