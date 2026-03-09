import { test, expect } from '@playwright/test';
import { signIn } from './helpers/auth';

// Fixture data — uses garry_tan user (garry@garryslist.org, admin)
// E2E voice fixtures: e2e_analyzed_voice (extracting, all sources analyzed),
// e2e_synthesized_voice (draft with voice_dna), garry_voice (active, primary)

test.describe.serial('Voice Extraction Wizard', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, 'garry@garryslist.org');
  });

  test('Test 1: Create voice via "Create & Extract"', async ({ page }) => {
    // Navigate to Odo workbench
    await page.goto('/admin/odo');

    // Click on Garry Tan user card
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);

    // Click "New Voice" in the sidebar
    await page.locator('a', { hasText: 'New Voice' }).click();
    await page.waitForURL(/\/voices\/new/);

    // Fill in the quick-create form (first input — scoped by the "Create & Extract" button's form)
    await page.locator('input[name="writing_voice[name]"]').first().fill('E2E Created Voice');
    await page.locator('button', { hasText: 'Create & Extract' }).click();

    // Should redirect to show page with wizard visible
    await page.waitForURL(/\/voices\//, { timeout: 10000 });

    // Wizard should be visible (data-controller="voice-extraction")
    const wizard = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard).toBeVisible();

    // Step 1 (Add Samples) should be active
    const step1 = wizard.locator('[data-step="1"]');
    await expect(step1).toHaveClass(/active/);

    // Synthesize button should be disabled
    const synthBtn = wizard.locator('button', { hasText: 'Synthesize Voice' });
    await expect(synthBtn).toBeDisabled();
  });

  test('Test 2: Add writing samples to created voice', async ({ page }) => {
    // Navigate to the voice created in Test 1
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);

    // Click on the voice created in Test 1 (use first() since retries may create duplicates)
    await page.locator('a', { hasText: 'E2E Created Voice' }).first().click();
    await page.waitForURL(/\/voices\//);

    // Wizard should be visible
    const wizard = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard).toBeVisible();

    // Add a sample URL
    const textarea = wizard.locator('textarea[name="samples_text"]');
    await textarea.fill('https://example.com/new-sample-for-e2e');

    // Click Add Samples
    await page.locator('button', { hasText: 'Add Samples' }).click();

    // Should redirect back to show page
    await page.waitForURL(/\/voices\//, { timeout: 10000 });

    // After redirect, wizard should still be visible with sources
    const wizard2 = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard2).toBeVisible();

    // Step 2 should be active (has sources, analyzing)
    const step2 = wizard2.locator('[data-step="2"]');
    await expect(step2).toHaveClass(/active/);

    // At least one source row should be present
    const sourceRows = wizard2.locator('.ve-source-row');
    await expect(sourceRows).toHaveCount(1);
  });

  test('Test 3: Pre-analyzed fixture shows analyzed sources with details', async ({ page }) => {
    // Navigate to e2e_analyzed_voice which has 2 fully analyzed sources
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);
    await page.locator('a', { hasText: 'E2E Test Voice' }).click();
    await page.waitForURL(/\/voices\//);

    const wizard = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard).toBeVisible();

    // Should have at least 2 analyzed source rows from fixtures
    const analyzedRows = wizard.locator('.ve-source-row[data-status="analyzed"]');
    const analyzedCount = await analyzedRows.count();
    expect(analyzedCount).toBeGreaterThanOrEqual(2);

    // Source titles should be distinguishable (not identical "URL: ...")
    const title1 = await analyzedRows.nth(0).locator('[data-role="source-title"]').textContent();
    const title2 = await analyzedRows.nth(1).locator('[data-role="source-title"]').textContent();
    expect(title1).not.toEqual(title2);

    // Signature phrases should be visible on analyzed rows
    const details = analyzedRows.first().locator('[data-role="source-detail"]');
    await expect(details).toContainText('"');

    // Word count badges should be visible on analyzed rows
    const wordCounts = analyzedRows.first().locator('[data-role="word-count"]');
    await expect(wordCounts).toContainText('words');

    // Step 1 should be done (sources exist)
    const step1 = wizard.locator('[data-step="1"]');
    await expect(step1).toHaveClass(/done/);
  });

  test('Test 4: Completed voice (active, has DNA) shows DNA, not wizard', async ({ page }) => {
    // Navigate to garry_voice (active, primary, has voice_dna)
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);

    // Click on Garry's Voice in the sidebar
    await page.locator('a', { hasText: "Garry's Voice" }).click();
    await page.waitForURL(/\/voices\//);

    // Wizard should NOT be visible (voice is active with DNA)
    const wizard = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard).toHaveCount(0);

    // Voice DNA sections should be visible
    await expect(page.locator('text=Core Energy')).toBeVisible();
    await expect(page.locator('text=Tonal Signature')).toBeVisible();
    await expect(page.locator('text=Rhythm')).toBeVisible();

    // DNA content should be present
    await expect(page.locator('text=Direct, high-momentum')).toBeVisible();

    // Status badge in the header should show "active"
    await expect(page.locator('.badge', { hasText: 'active' }).first()).toBeVisible();

    // No Activate button (already active)
    await expect(page.locator('button', { hasText: 'Activate' })).toHaveCount(0);

    // Success banner should NOT be visible (voice is active, not draft)
    await expect(page.locator('text=Voice profile generated')).toHaveCount(0);
  });

  test('Test 5: Synthesized draft voice shows DNA + success banner + Activate', async ({ page }) => {
    // Navigate to e2e_synthesized_voice (draft with voice_dna populated)
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);

    // Click on E2E Synthesized Voice in the sidebar
    await page.locator('a', { hasText: 'E2E Synthesized Voice' }).click();
    await page.waitForURL(/\/voices\//);

    // Wizard should NOT be visible (draft with voice_dna present)
    const wizard = page.locator('[data-controller="voice-extraction"]');
    await expect(wizard).toHaveCount(0);

    // Success banner should be visible
    await expect(page.locator('text=Voice profile generated')).toBeVisible();
    await expect(page.locator('text=Review the results below')).toBeVisible();

    // Voice DNA sections should be visible
    await expect(page.locator('text=Core Energy')).toBeVisible();
    await expect(page.locator('text=Direct, high-energy writing')).toBeVisible();

    // Signature Phrases should be visible
    await expect(page.locator('text=Signature Phrases')).toBeVisible();
    await expect(page.locator('li', { hasText: "Here's the deal" })).toBeVisible();

    // Anti Patterns should be visible
    await expect(page.locator('text=Anti Patterns')).toBeVisible();

    // Activate button should be present (voice is draft)
    await expect(page.locator('button', { hasText: 'Activate' }).first()).toBeVisible();

    // Status badge in the header should show "draft"
    await expect(page.locator('.badge', { hasText: 'draft' }).first()).toBeVisible();
  });
});
