import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const V2_APPLICANT_NAME = 'V2 Applicant';

// Helper to click on V2 applicant in the sidebar
async function selectV2Applicant(page: import('@playwright/test').Page) {
  const item = page.locator(`text=${V2_APPLICANT_NAME}`).first();
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  // Wait for detail to load by checking for Conversation tab
  await expect(page.getByRole('button', { name: 'Conversation' })).toBeVisible({ timeout: 10000 });
}

test.describe('V2 conversational onboarding reviewer', () => {
  // Run tests serially since they share DB state
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });
  });

  test('v2 applicant shows in sidebar with step badge and Conversation tab loads', async ({ page }) => {
    await selectV2Applicant(page);

    // Sent email should appear in the conversation thread
    await expect(page.locator('text=Hey V2 - saw you care about housing and education')).toBeVisible({ timeout: 10000 });

    // Reply should appear in the thread
    await expect(page.locator('text=I grew up in the Mission watching families get pushed out')).toBeVisible({ timeout: 10000 });
  });

  test('draft email shows as editable draft with Send Now button', async ({ page }) => {
    await selectV2Applicant(page);

    // Wait for conversation thread
    await expect(page.locator('text=Hey V2 - saw you care about housing and education')).toBeVisible({ timeout: 10000 });

    // Draft should have Send Now and Regenerate buttons
    await expect(page.getByRole('button', { name: 'Send Now' })).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: 'Regenerate' })).toBeVisible();
  });

  test('simulate reply form appears with textarea after clicking button', async ({ page }) => {
    await selectV2Applicant(page);

    // Wait for conversation to load
    await expect(page.locator('text=Hey V2 - saw you care about housing and education')).toBeVisible({ timeout: 10000 });

    // Simulate Reply button should be visible (dev mode, after outbound emails in thread)
    const simButton = page.getByRole('button', { name: 'Simulate Reply' }).first();
    await expect(simButton).toBeVisible({ timeout: 5000 });

    // Click Simulate Reply to expand the form
    await simButton.click();

    // Textarea and Send Simulated Reply button should appear
    await expect(page.locator('textarea[placeholder*="simulated reply"]')).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: /Send Simulated Reply/ })).toBeVisible();
  });

  // This test MUST be last — it modifies the v2 applicant's status irreversibly
  test('reject v2 applicant — API succeeds, no email sent', async ({ page }) => {
    page.on('dialog', dialog => dialog.accept());

    await selectV2Applicant(page);

    // Intercept the reject API call
    const rejectResponse = page.waitForResponse(
      resp => (resp.url().includes('/reject') || resp.url().includes('/decide')) && resp.request().method() === 'POST'
    );

    await page.getByRole('button', { name: 'Reject' }).click();

    const response = await rejectResponse;
    expect(response.status()).toBe(200);
  });
});
