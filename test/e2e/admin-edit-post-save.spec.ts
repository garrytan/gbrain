import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Tests that the editor save button works for consecutive saves.
// Regression test: after the first AJAX save, lock_version in the form
// was stale, causing every subsequent save to fail with 409 Conflict
// (StaleObjectError). The fix returns lock_version in the JSON response
// and the JS updates the hidden field.

test.describe('Admin Edit Post — consecutive saves', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('can save a draft post twice without 409 conflict', async ({ page }) => {
    // Navigate to admin posts and find the draft post
    await page.goto('/admin/posts');

    // Click edit on the draft post (it has structured_content so uses the editor layout)
    const draftRow = page.locator('tr', { hasText: 'Draft Post' });
    const editLink = draftRow.locator('a', { hasText: 'Edit' });
    await editLink.click();

    // Wait for the editor to load (post_editor layout)
    await expect(page.locator('.editor-topbar')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('form#post-form')).toBeVisible();

    // Verify lock_version hidden field exists
    const lockField = page.locator('input[name="post[lock_version]"]');
    await expect(lockField).toBeAttached();
    const initialLockVersion = await lockField.inputValue();

    // --- First save ---
    // Make a small edit to the TLDR
    const tldrField = page.locator('textarea[name="post[structured_content][tldr]"]');
    await tldrField.fill('Updated TLDR for first save');

    // Intercept the PATCH request to verify response
    const firstSavePromise = page.waitForResponse(
      resp => resp.url().includes('/admin/posts/') && resp.request().method() === 'POST'
    );

    // Click the Save button in the editor toolbar
    await page.locator('[data-editor-toolbar-target="saveBtn"]').click();

    const firstResponse = await firstSavePromise;
    expect(firstResponse.status()).toBe(200);

    // Verify the response includes lock_version
    const firstBody = await firstResponse.json();
    expect(firstBody.lock_version).toBeDefined();
    expect(firstBody.lock_version).toBeGreaterThan(Number(initialLockVersion));

    // Verify the hidden field was updated
    const updatedLockVersion = await lockField.inputValue();
    expect(updatedLockVersion).toBe(String(firstBody.lock_version));

    // Wait for first toast to appear then fully disappear before second save
    const firstToast = page.locator('.editor-toast.success').first();
    await expect(firstToast).toBeVisible({ timeout: 3000 });
    await expect(firstToast).not.toBeAttached({ timeout: 5000 });

    // --- Second save ---
    await tldrField.fill('Updated TLDR for second save');

    const secondSavePromise = page.waitForResponse(
      resp => resp.url().includes('/admin/posts/') && resp.request().method() === 'POST'
    );

    await page.locator('[data-editor-toolbar-target="saveBtn"]').click();

    const secondResponse = await secondSavePromise;
    // This is the key assertion: second save must NOT return 409 Conflict
    expect(secondResponse.status()).toBe(200);

    const secondBody = await secondResponse.json();
    expect(secondBody.lock_version).toBe(firstBody.lock_version + 1);

    // Verify second toast says "Saved" (not "Save failed")
    await expect(page.locator('.editor-toast.success')).toBeVisible({ timeout: 3000 });
  });
});
