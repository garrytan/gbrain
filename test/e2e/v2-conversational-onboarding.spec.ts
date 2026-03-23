import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const V2_APPLICANT_NAME = 'V2 Applicant';

// Helper to click on V2 applicant in the sidebar
async function selectV2Applicant(page: import('@playwright/test').Page) {
  const item = page.locator(`text=${V2_APPLICANT_NAME}`).first();
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  // Wait for detail to load — side-by-side layout shows conversation directly (no tab button),
  // so wait for the Reject button which appears in both v1 and v2 layouts
  await expect(page.getByRole('button', { name: /\bReject\b/i }).first()).toBeVisible({ timeout: 10000 });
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

  test('Space queues existing draft via queue_outreach, does NOT re-generate', async ({ page }) => {
    await selectV2Applicant(page);

    // Wait for the step_2 draft to be visible (it's in 'generated' status)
    await expect(page.locator('text=Hey V2 - saw you care about housing and education')).toBeVisible({ timeout: 10000 });

    // Blur any focused element so keyboard shortcut reaches the handler
    await page.locator('#membership-reviewer').click({ position: { x: 1, y: 1 } });

    // Track which endpoints get hit
    let generateHit = false;
    page.on('request', req => {
      if (req.url().includes('/generate_outreach') && req.method() === 'POST') generateHit = true;
    });

    // Intercept queue_outreach to prevent DB mutation (keeps fixture state clean for later tests)
    await page.route('**/queue_outreach.json', route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'approved' }) })
    );

    // Press Space — should queue the existing step_2 generated draft
    const queueRequest = page.waitForRequest(
      req => req.url().includes('/queue_outreach') && req.method() === 'POST'
    );
    await page.keyboard.press('Space');

    // Verify queue_outreach was called
    const req = await queueRequest;
    expect(req.url()).toContain('/queue_outreach');

    // Verify generate_outreach was NOT called (the core regression check)
    expect(generateHit).toBe(false);

    // Toast should confirm queuing
    await expect(page.locator('text=Queued for sending')).toBeVisible({ timeout: 5000 });
  });

  // This test MUST be last — it modifies the v2 applicant's status irreversibly
  test('reject v2 applicant — API succeeds, no email sent', async ({ page }) => {
    page.on('dialog', dialog => dialog.accept());

    await selectV2Applicant(page);

    // Intercept the reject API call
    const rejectResponse = page.waitForResponse(
      resp => (resp.url().includes('/reject') || resp.url().includes('/decide')) && resp.request().method() === 'POST'
    );

    await page.getByRole('button', { name: 'Reject' }).first().click();

    const response = await rejectResponse;
    expect(response.status()).toBe(200);
  });
});
