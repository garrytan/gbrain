import { test, expect } from '@playwright/test';
import { signIn } from './helpers/auth';

// Fixture data — uses garry_tan user (garry@garryslist.org, admin)
// E2E voice fixtures: e2e_analyzed_voice (extracting, all sources analyzed),
// e2e_synthesized_voice (draft with voice_dna), garry_voice (active, primary)

test.describe.serial('Voice Source Manager', () => {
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

    // Should redirect to show page with source manager visible
    await page.waitForURL(/\/voices\//, { timeout: 10000 });

    // Source manager should be visible (data-controller="voice-source-manager")
    const sourceManager = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager).toBeVisible();

    // Add Samples textarea should be present
    const textarea = sourceManager.locator('textarea[name="samples_text"]');
    await expect(textarea).toBeVisible();

    // Synthesize button should be disabled (no analyzed sources yet)
    const synthBtn = sourceManager.locator('button', { hasText: 'Synthesize Voice' });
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

    // Source manager should be visible
    const sourceManager = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager).toBeVisible();

    // Add a sample URL
    const textarea = sourceManager.locator('textarea[name="samples_text"]');
    await textarea.fill('https://example.com/new-sample-for-e2e');

    // Click Add Samples
    await page.locator('button', { hasText: 'Add Samples' }).click();

    // Should redirect back to show page
    await page.waitForURL(/\/voices\//, { timeout: 10000 });

    // After redirect, source manager should still be visible with sources
    const sourceManager2 = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager2).toBeVisible();

    // At least one source row should be present
    const sourceRows = sourceManager2.locator('.sm-source-row');
    await expect(sourceRows).toHaveCount(1);
  });

  test('Test 3: Pre-analyzed fixture shows analyzed sources with details', async ({ page }) => {
    // Navigate to e2e_analyzed_voice which has 2 fully analyzed sources
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);
    await page.locator('a', { hasText: 'E2E Test Voice' }).click();
    await page.waitForURL(/\/voices\//);

    const sourceManager = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager).toBeVisible();

    // Should have at least 2 analyzed source rows from fixtures
    const analyzedRows = sourceManager.locator('.sm-source-row[data-status="analyzed"]');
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
  });

  test('Test 4: Completed voice (active, has DNA) shows DNA and source manager', async ({ page }) => {
    // Navigate to garry_voice (active, primary, has voice_dna)
    await page.goto('/admin/odo');
    await page.locator('a', { hasText: 'Garry Tan' }).click();
    await page.waitForURL(/\/admin\/odo\/users\//);

    // Click on Garry's Voice in the sidebar
    await page.locator('a', { hasText: "Garry's Voice" }).click();
    await page.waitForURL(/\/voices\//);

    // Source manager is always visible now (replaces conditional wizard)
    const sourceManager = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager).toBeVisible();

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

    // Source manager is always visible now
    const sourceManager = page.locator('[data-controller="voice-source-manager"]');
    await expect(sourceManager).toBeVisible();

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
