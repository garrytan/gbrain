import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
// Tests share DB state (fixtures loaded once), so each test uses different conversations.
//   Test 1-2: read-only (Verified User)
//   Test 3: approve Verified User (mutates conv 1)
//   Test 4: skip Regular User (mutates conv 2)
//   Test 5: rapid approve Applicant User + Garry Tan (mutates convs 3 & 4)
const VERIFIED_NAME = 'Verified User';
const REGULAR_NAME = 'Regular User';
const APPLICANT_NAME = 'Applicant User';
const GARRY_NAME = 'Garry Tan';
const PASSWORDLESS_NAME = 'Passwordless User';

const sidebarItem = (page: import('@playwright/test').Page, name: string) =>
  page.locator('span.font-medium.truncate', { hasText: name });

test.describe('Inbox queue', () => {
  test.describe.configure({ mode: 'serial' });

  test('loads inbox and shows conversations in sidebar', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    await expect(page.locator('#inbox-queue')).toBeVisible({ timeout: 10000 });
    await expect(sidebarItem(page, VERIFIED_NAME)).toBeVisible({ timeout: 10000 });
    await expect(sidebarItem(page, REGULAR_NAME)).toBeVisible({ timeout: 10000 });
  });

  test('clicking conversation shows messages and draft response', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    await sidebarItem(page, VERIFIED_NAME).click({ timeout: 10000 });

    // Inbound message body should be visible
    await expect(page.locator('text=Thanks for the housing coverage')).toBeVisible({ timeout: 10000 });

    // Draft response body should be visible (in the editable textarea)
    await expect(page.locator('textarea', { hasText: 'Thanks for writing in about housing' })).toBeVisible({ timeout: 10000 });

    // Approve button should be enabled
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled();
  });

  test("'a' keyboard shortcut approves and updates Send All Queued count", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    // Select Verified User conversation and wait for detail
    await sidebarItem(page, VERIFIED_NAME).click({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Blur any focused textarea so keyboard shortcut goes to the handler
    await page.locator('#inbox-queue').click({ position: { x: 1, y: 1 } });

    // Press 'a' to approve
    const approveResponse = page.waitForResponse(
      resp => resp.url().includes('/approve.json') && resp.request().method() === 'POST'
    );
    await page.keyboard.press('a');

    const response = await approveResponse;
    expect(response.status()).toBe(200);

    // Verify toast (use exact text to avoid matching "Unapproved" button)
    await expect(page.getByText('✓ Approved')).toBeVisible({ timeout: 5000 });

    // Send All Queued button should show count
    await expect(
      page.getByRole('button', { name: /Send All Queued \(1\)/ }).first()
    ).toBeVisible({ timeout: 10000 });
  });

  test("'x' keyboard shortcut skips conversation", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    // Use Regular User (Verified was approved in previous test)
    await sidebarItem(page, REGULAR_NAME).click({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Blur textarea
    await page.locator('#inbox-queue').click({ position: { x: 1, y: 1 } });

    // Press 'x' to skip
    const skipResponse = page.waitForResponse(
      resp => resp.url().includes('/skip') && resp.request().method() === 'POST'
    );
    await page.keyboard.press('x');

    const response = await skipResponse;
    expect(response.status()).toBe(200);

    await expect(page.getByText('✓ Skipped')).toBeVisible({ timeout: 5000 });
  });

  test('rapid approve: nav works during in-flight, can approve next item (REGRESSION)', async ({ page }) => {
    // Delay only the FIRST approve response to simulate slow network
    let approveCount = 0;
    await page.route('**/approve.json', async (route) => {
      approveCount++;
      if (approveCount === 1) {
        await new Promise(r => setTimeout(r, 1500));
      }
      await route.continue();
    });

    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    // After previous tests: Verified=approved, Regular=skipped.
    // Remaining needs_review: Applicant User (conv 3), Garry Tan (conv 4).
    await sidebarItem(page, APPLICANT_NAME).click({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Blur textarea
    await page.locator('#inbox-queue').click({ position: { x: 1, y: 1 } });

    // Approve first item — response will be delayed 1.5s
    await page.keyboard.press('a');

    // Navigate to next item — should NOT be blocked (regression: per-item tracking)
    await page.keyboard.press('j');

    // Wait for Garry Tan's detail to load
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Approve second item
    await page.keyboard.press('a');

    // Both approves should complete — Send All Queued count includes all approved
    // (1 from test 3 + 2 from this test = 3)
    await expect(
      page.getByRole('button', { name: /Send All Queued \(3\)/ }).first()
    ).toBeVisible({ timeout: 15000 });
  });

  test("'r' keyboard shortcut regenerates a reminder draft in sent conversation", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/inbox');

    // Switch to "Sent" tab to see the sent conversation with reminder
    await page.getByRole('button', { name: 'Sent' }).click();
    await expect(sidebarItem(page, PASSWORDLESS_NAME)).toBeVisible({ timeout: 10000 });

    // Select the sent conversation with reminder draft
    await sidebarItem(page, PASSWORDLESS_NAME).click({ timeout: 10000 });

    // Wait for reminder action bar — Regenerate button should be visible
    await expect(page.getByRole('button', { name: /Regenerate/ })).toBeVisible({ timeout: 10000 });

    // Blur textarea so keyboard shortcut fires
    await page.locator('#inbox-queue').click({ position: { x: 1, y: 1 } });

    // Press 'r' to regenerate and intercept the API call.
    // The handler fires /regenerate.json, then re-fetches the detail (second API call),
    // and only shows the toast AFTER the detail refetch completes.
    // We must wait for both network calls to avoid a race with the toast.
    const regenResponse = page.waitForResponse(
      resp => resp.url().includes('/regenerate.json') && resp.request().method() === 'POST'
    );
    const detailRefetch = page.waitForResponse(
      resp => resp.url().includes('/inbox') && resp.url().includes('id=') && resp.request().method() === 'GET'
    );
    await page.keyboard.press('r');

    const response = await regenResponse;
    expect(response.status()).toBe(200);

    // Wait for the detail refetch that triggers the toast
    await detailRefetch;

    // Verify toast (shown after detail refetch completes)
    await expect(page.getByText('Regenerating reminder')).toBeVisible({ timeout: 5000 });
  });
});
