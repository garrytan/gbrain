import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const APPLICANT_NAME = 'Applicant User';
const APPLICANT_TWO_NAME = 'second applicant'; // lowercase name — tests case mismatch
const V2_APPLICANT_NAME = 'V2 Applicant';

// The sidebar renders names in <span class="font-medium truncate">
const sidebarItem = (page: import('@playwright/test').Page, name = APPLICANT_NAME) =>
  page.locator('span.font-medium.truncate', { hasText: name });

// Helper: get the filter dropdown
const filterDropdown = (page: import('@playwright/test').Page) =>
  page.locator('#membership-reviewer select');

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

  test('fixture emails use ID fallback, new emails get non-enumerable reply tokens', async ({ page, request }) => {
    await signInAsAdmin(page);

    // Fixture email (loaded via INSERT, no before_create callback) — should fallback to ID
    const fixtureRes = await request.get('/test/reply_to_address', {
      params: { email: 'applicant@example.com' },
    });
    const fixture = await fixtureRes.json();
    expect(fixture.reply_token).toBeNull();
    expect(fixture.reply_to).toMatch(/^email-\d+@/); // ID-based fallback

    // Generate a fresh welcome email for Dev Unapproved User (triggers before_create)
    await page.goto('/admin/memberships/review');
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });

    // Click "Generate Welcome Email" button
    const generateBtn = page.getByRole('button', { name: /Generate.*Welcome/ });
    if (await generateBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      const generateResponse = page.waitForResponse(
        resp => resp.url().includes('/generate') && resp.request().method() === 'POST'
      );
      await generateBtn.click();
      await generateResponse;

      // Wait for generation to complete (poll until email exists)
      await page.waitForTimeout(3000);

      // Check the newly created email has a non-enumerable token
      const newRes = await request.get('/test/reply_to_address', {
        params: { email: 'dev-unapproved@example.com' },
      });
      const newEmail = await newRes.json();
      expect(newEmail.reply_token).toMatch(/^[a-z0-9]{10}$/);
      expect(newEmail.reply_to).toMatch(/^email-[a-z0-9]{10}@/);
    }
  });

  test('filter dropdown renders with counts and switches filters', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Wait for React to mount
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });

    // Filter dropdown should be present (replaced the old tab buttons)
    const dropdown = filterDropdown(page);
    await expect(dropdown).toBeVisible({ timeout: 10000 });

    // Should default to "to_review"
    await expect(dropdown).toHaveValue('to_review');

    // Dropdown should have all filter options
    const options = dropdown.locator('option');
    await expect(options).toHaveCount(6); // To Review, Awaiting Reply, Skipped, Archived, Sent, All

    // Option labels should include counts (e.g., "To Review (2)")
    const firstOption = options.first();
    const text = await firstOption.textContent();
    expect(text).toMatch(/To Review \(\d+\)/);

    // Switch to "All" filter
    const listResponse = page.waitForResponse(
      resp => resp.url().includes('filter=all') && resp.status() === 200
    );
    await dropdown.selectOption('all');
    await listResponse;

    // Dropdown should now show "all"
    await expect(dropdown).toHaveValue('all');

    // Switch to "Sent" filter
    const sentResponse = page.waitForResponse(
      resp => resp.url().includes('filter=sent') && resp.status() === 200
    );
    await dropdown.selectOption('sent');
    await sentResponse;
    await expect(dropdown).toHaveValue('sent');
  });

  test('approve & queue button shows correct enabled/disabled styling', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Wait for React to mount and list to populate
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });

    // Find any applicant in the sidebar and click them
    const anyApplicant = page.locator('span.font-medium.truncate').first();
    await anyApplicant.click({ timeout: 10000 });

    // Wait for the approve button to appear (may show "Waiting for email..." if not generated)
    const approveBtn = page.getByRole('button', { name: /Approve & Queue|Waiting for email/ });
    await expect(approveBtn).toBeVisible({ timeout: 10000 });

    // If the button says "Approve & Queue" (email ready), verify it has blue background
    const btnText = await approveBtn.textContent();
    if (btnText?.includes('Approve & Queue')) {
      const hasBlueBg = await approveBtn.evaluate(el => el.classList.contains('bg-blue-600'));
      expect(hasBlueBg).toBe(true);
    } else {
      // "Waiting for email..." — should have grey background
      const hasGreyBg = await approveBtn.evaluate(el => el.classList.contains('bg-gray-300'));
      expect(hasGreyBg).toBe(true);
    }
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

  test('v2 applicant shows side-by-side conversation + decision on desktop', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Switch to "All" filter to find the v2 applicant (may be in awaiting_reply)
    const dropdown = filterDropdown(page);
    await expect(dropdown).toBeVisible({ timeout: 10000 });
    const listResponse = page.waitForResponse(
      resp => resp.url().includes('filter=all') && resp.status() === 200
    );
    await dropdown.selectOption('all');
    await listResponse;

    // Click on V2 Applicant (has conversation thread)
    await sidebarItem(page, V2_APPLICANT_NAME).click({ timeout: 10000 });

    // Wait for detail to load — should show side-by-side layout on desktop
    // Left pane: ConversationView with the outreach thread
    // Right pane: Decision email editor with ReviewActionBar
    await expect(page.locator('text=Hey V2 - saw you care about housing')).toBeVisible({ timeout: 10000 });

    // Both panes should be visible simultaneously (side-by-side)
    // The left pane has the conversation thread
    // The right pane has the ReviewActionBar with Approve & Queue
    const approveBtn = page.getByRole('button', { name: /Approve & Queue|Waiting for email/ });
    await expect(approveBtn).toBeVisible({ timeout: 10000 });

    // Reject button should also be visible (in the conversation action bar)
    const rejectBtn = page.getByRole('button', { name: 'Reject' }).first();
    await expect(rejectBtn).toBeVisible();

    // The "→ Decision" button should NOT be visible on desktop (side-by-side replaces tabs)
    const decisionBtn = page.getByRole('button', { name: '→ Decision' });
    await expect(decisionBtn).toBeHidden();
  });

  test('awaiting reply filter shows v2 applicants waiting on their reply', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    const dropdown = filterDropdown(page);
    await expect(dropdown).toBeVisible({ timeout: 10000 });

    // The "Awaiting Reply" option should exist with a count
    const awaitingOption = dropdown.locator('option[value="awaiting_reply"]');
    await expect(awaitingOption).toBeAttached();
    const awaitingText = await awaitingOption.textContent();
    expect(awaitingText).toMatch(/Awaiting Reply \(\d+\)/);

    // Switch to awaiting_reply filter
    const listResponse = page.waitForResponse(
      resp => resp.url().includes('filter=awaiting_reply') && resp.status() === 200
    );
    await dropdown.selectOption('awaiting_reply');
    await listResponse;

    // V2 Awaiting Reply applicant should appear (we sent step_1, no reply)
    await expect(sidebarItem(page, 'V2 Awaiting Reply')).toBeVisible({ timeout: 10000 });

    // The awaiting reply item should have the hourglass icon (⏳) in its status indicator
    const statusIcon = page.locator('span.font-medium.truncate', { hasText: 'V2 Awaiting Reply' })
      .locator('xpath=ancestor::div[contains(@class, "flex")]')
      .first()
      .locator('span')
      .first();
    // The icon text should be the hourglass character
    const iconText = await statusIcon.textContent();
    expect(iconText).toContain('⏳');
  });

  test('v2 applicant with reply is in To Review, not Awaiting Reply', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    // Wait for React to mount and sidebar to populate
    await expect(page.locator('#membership-reviewer')).toBeVisible({ timeout: 10000 });

    const dropdown = filterDropdown(page);
    await expect(dropdown).toBeVisible({ timeout: 10000 });

    // V2 Applicant (has reply) should be in "To Review" — they replied, we need to act
    await expect(dropdown).toHaveValue('to_review');
    await expect(sidebarItem(page, V2_APPLICANT_NAME)).toBeVisible({ timeout: 10000 });

    // Switch to awaiting_reply — V2 Applicant should NOT be there (they already replied)
    const listResponse = page.waitForResponse(
      resp => resp.url().includes('filter=awaiting_reply') && resp.status() === 200
    );
    await dropdown.selectOption('awaiting_reply');
    await listResponse;

    // Wait for list to update
    await page.waitForTimeout(500);
    await expect(sidebarItem(page, V2_APPLICANT_NAME)).toBeHidden();
  });

  // Note: Send All Queued stale selection fix is covered by the unit test in
  // MembershipReviewer.test.tsx (optimistic list removal + auto-select skip).
  // The existing 'a' keyboard shortcut test above already validates the full
  // approve → Send All Queued → sending flow end-to-end.
});
