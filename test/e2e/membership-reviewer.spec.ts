import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const APPLICANT_NAME = 'Applicant User';
const APPLICANT_TWO_NAME = 'second applicant'; // lowercase name — tests case mismatch

// The sidebar renders names in <span class="font-medium truncate">
const sidebarItem = (page: import('@playwright/test').Page, name = APPLICANT_NAME) =>
  page.locator('span.font-medium.truncate', { hasText: name });

test.describe('Membership reviewer', () => {
  test('loads review page and shows applicant in sidebar', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Wait for React to mount and sidebar to populate
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });
    await expect(sidebarItem(page)).toBeVisible({ timeout: 10000 });
  });

  test('clicking applicant shows detail with welcome email', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Click on the applicant in the sidebar
    await sidebarItem(page).click({ timeout: 10000 });

    // Wait for detail pane to load — welcome email subject should be visible
    await expect(page.locator("text=Welcome to Garry's List, Applicant")).toBeVisible({ timeout: 10000 });

    // Approve & Queue button should be enabled (email status is 'generated')
    const approveBtn = page.getByRole('button', { name: /Approve & Queue/ });
    await expect(approveBtn).toBeVisible();
    await expect(approveBtn).toBeEnabled();
  });

  test("'a' keyboard shortcut approves, enables Send All Queued, and sends", async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Select the applicant and wait for detail to load
    await sidebarItem(page).click({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Blur any focused element to ensure keyboard shortcut goes to the handler, not a textarea
    await page.locator('#membership-reviewer').click({ position: { x: 1, y: 1 } });

    // Press 'a' to approve & queue via keyboard shortcut
    const approveResponse = page.waitForResponse(
      resp => resp.url().includes('/approve.json') && resp.request().method() === 'POST'
    );
    await page.keyboard.press('a');

    // Verify the approve POST fires and succeeds
    const response = await approveResponse;
    expect(response.status()).toBe(200);

    // Verify toast appears
    await expect(page.locator('text=Queued for sending')).toBeVisible({ timeout: 5000 });

    // CORE REGRESSION TEST: Send All Queued button should become enabled with count (1)
    // This was the bug — the button stayed disabled after approving the only member
    const sendBtn = page.getByRole('button', { name: /Send All Queued/ }).first();
    await expect(sendBtn).toBeEnabled({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Send All Queued \(1\)/ }).first()).toBeVisible({ timeout: 10000 });

    // Now test Send All Queued: accept the confirmation dialog and click
    page.on('dialog', dialog => dialog.accept());
    await sendBtn.click();

    // Button should show sending state or count should reset
    await expect(
      page.getByRole('button', { name: /Sending\.\.\./ }).first()
        .or(page.getByRole('button', { name: /Send All Queued \(0\)/ }).first())
    ).toBeVisible({ timeout: 10000 });
  });

  test('approve works for applicant with lowercase name (case mismatch regression)', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Click on the second applicant (lowercase name "second applicant")
    await sidebarItem(page, APPLICANT_TWO_NAME).click({ timeout: 10000 });

    // Wait for detail pane — welcome email body says "Second" (capital S)
    // while user name is "second applicant" (lowercase). This used to fail
    // the name-check guard.
    await expect(page.locator("text=Welcome to Garry's List, Second")).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: /Approve & Queue/ })).toBeEnabled({ timeout: 10000 });

    // Blur any focused element to ensure keyboard shortcut works
    await page.locator('#membership-reviewer').click({ position: { x: 1, y: 1 } });

    // Press 'a' to approve & queue
    const approveResponse = page.waitForResponse(
      resp => resp.url().includes('/approve.json') && resp.request().method() === 'POST'
    );
    await page.keyboard.press('a');

    // Verify the approve POST succeeds (previously returned 422 due to name check)
    const response = await approveResponse;
    expect(response.status()).toBe(200);

    // Verify toast appears
    await expect(page.locator('text=Queued for sending')).toBeVisible({ timeout: 5000 });
  });
});
