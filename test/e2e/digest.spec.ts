import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const VERIFIED_EMAIL = 'verified@example.com';
const GENERATED_SUBJECT = 'Scott Wiener just dropped a housing bill';

/**
 * Navigate to the ready_for_review_run show page via the index.
 * Avoids hardcoding fixture IDs by finding the row via status badge.
 */
async function navigateToReadyForReviewRun(page: import('@playwright/test').Page) {
  await page.goto('/admin/email_runs?type=digest');
  // .first() is safe: archived_run also has ready_for_review status but is
  // soft-deleted and excluded by the default "active" filter
  const row = page.locator('tr', {
    has: page.locator('span.admin-badge', { hasText: 'Ready For Review' }),
  }).first();
  await row.getByRole('link', { name: 'Review' }).click();
  await expect(page.locator('#digest_reviewer')).toBeVisible({ timeout: 10000 });
}

/** Scoped locator for the DigestReviewer React component */
function reviewer(page: import('@playwright/test').Page) {
  return page.locator('#digest_reviewer');
}

// ─── Authorization ─────────────────────────────────────────────

test.describe('Digest Admin - Authorization', () => {
  test('non-admin is redirected from /admin/digests', async ({ page }) => {
    await signIn(page, VERIFIED_EMAIL);
    await page.goto('/admin/digests');
    await page.waitForURL((url) => url.pathname === '/', { timeout: 5000 });
  });

  test('unauthenticated user is redirected to login', async ({ page }) => {
    await page.goto('/admin/digests');
    await page.waitForURL((url) => url.pathname.includes('/session'), { timeout: 5000 });
  });
});

// ─── Index Page ────────────────────────────────────────────────

test.describe('Digest Admin - Index page', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('shows digest runs table with status badges and Review links', async ({ page }) => {
    await page.goto('/admin/email_runs?type=digest');

    await expect(page.getByRole('heading', { name: 'Email Runs' })).toBeVisible({ timeout: 5000 });

    // Scope to desktop table to avoid mobile card duplicates
    const table = page.locator('table.admin-table');
    await expect(table).toBeVisible();

    // Active digest runs should have status badges
    await expect(table.locator('span.admin-badge', { hasText: 'Pending' })).toBeVisible();
    await expect(table.locator('span.admin-badge', { hasText: 'Generating' })).toBeVisible();
    await expect(table.locator('span.admin-badge', { hasText: 'Ready For Review' })).toBeVisible();
    await expect(table.locator('span.admin-badge', { hasText: 'Sent' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'New Email Run' })).toBeVisible();
    await expect(table.getByRole('link', { name: 'Review' }).first()).toBeVisible();
  });

  test('filter dropdown switches between active and archived', async ({ page }) => {
    await page.goto('/admin/email_runs?type=digest');

    // Active filter (default) — no Restore links in the desktop table
    const table = page.locator('table.admin-table');
    await expect(table).toBeVisible({ timeout: 5000 });
    await expect(table.getByText('Restore')).toBeHidden();

    // Switch to archived filter
    await page.selectOption('select[name="filter"]', 'archived');
    await page.waitForURL(/filter=archived/, { timeout: 5000 });

    // Archived view shows Restore link
    await expect(table.getByText('Restore')).toBeVisible({ timeout: 5000 });
  });

  test('Review link navigates to digest show page with React component', async ({ page }) => {
    await navigateToReadyForReviewRun(page);
    await expect(page).toHaveURL(/\/admin\/digests\/\d+/);
    await expect(page.locator('#digest_reviewer')).toBeVisible();
  });
});

// ─── Review Page (DigestReviewer) ──────────────────────────────

test.describe('Digest Admin - Review page', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
    await navigateToReadyForReviewRun(page);
  });

  test('sidebar shows email list with filter tabs and user names', async ({ page }) => {
    const rv = reviewer(page);

    // Filter tabs should be visible
    await expect(rv.getByRole('button', { name: 'To Review' })).toBeVisible({ timeout: 10000 });
    await expect(rv.getByRole('button', { name: 'Skipped' })).toBeVisible();
    await expect(rv.getByRole('button', { name: 'All', exact: true })).toBeVisible();

    // Regular User should appear in the sidebar (generated_email, status: generated)
    await expect(rv.getByText('Regular User').first()).toBeVisible({ timeout: 10000 });
  });

  test('clicking sidebar email loads detail with subject and body', async ({ page }) => {
    const rv = reviewer(page);

    // Click Verified User (not auto-selected) to trigger a detail load
    await rv.getByText('Verified User').first().click({ timeout: 10000 });

    // Wait for detail to load — user email should appear in detail header
    await expect(rv.getByText('verified@example.com').first()).toBeVisible({ timeout: 10000 });

    // Now click Regular User to load its detail
    await rv.getByText('Regular User').first().click({ timeout: 10000 });

    // Subject input should show the generated subject
    // Use :not([placeholder]) to skip the sidebar search input
    const subjectInput = rv.locator('input[type="text"]:not([placeholder])');
    await expect(subjectInput).toHaveValue(GENERATED_SUBJECT, { timeout: 10000 });

    // User email should update to regular@example.com
    await expect(rv.getByText('To: regular@example.com')).toBeVisible({ timeout: 5000 });
  });

  test('Skipped tab shows only skipped emails', async ({ page }) => {
    const rv = reviewer(page);

    // Set up response wait BEFORE clicking to avoid race condition
    const skippedResponse = page.waitForResponse(
      (resp) => resp.url().includes('/emails.json') && resp.url().includes('filter=skipped'),
    );

    // Click Skipped filter tab
    await rv.getByRole('button', { name: 'Skipped' }).click();
    await skippedResponse;

    // Garry Tan (skipped_email) should appear
    await expect(rv.getByText('Garry Tan').first()).toBeVisible({ timeout: 5000 });
  });
});

// ─── Email Actions ─────────────────────────────────────────────

test.describe('Digest Admin - Email actions', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
    await navigateToReadyForReviewRun(page);
  });

  test('[a] keyboard shortcut approves a generated email', async ({ page }) => {
    const rv = reviewer(page);

    // Select the generated email (Regular User) — may already be auto-selected
    await rv.getByText('Regular User').first().click({ timeout: 10000 });
    // Use :not([placeholder]) to skip the sidebar search input
    await expect(rv.locator('input[type="text"]:not([placeholder])')).toHaveValue(
      new RegExp(GENERATED_SUBJECT.slice(0, 20)),
      { timeout: 10000 },
    );

    // Blur focus away from inputs so keyboard shortcut reaches the handler
    await rv.click({ position: { x: 1, y: 1 } });

    // Set up response wait before pressing the key
    const approveResponse = page.waitForResponse(
      (resp) => resp.url().includes('/approve.json') && resp.request().method() === 'POST',
    );
    await page.keyboard.press('a');

    // Verify POST succeeds
    const response = await approveResponse;
    expect(response.status()).toBe(200);

    // Toast should confirm approval (use checkmark prefix to avoid matching "Unapproved" in admin bar)
    await expect(page.getByText('✓ Approved')).toBeVisible({ timeout: 5000 });

    // Send All Queued button should show count (1)
    await expect(
      rv.getByRole('button', { name: /Send All Queued \(1\)/ }).first(),
    ).toBeVisible({ timeout: 10000 });
  });

  test('[x] keyboard shortcut unskips a skipped email', async ({ page }) => {
    const rv = reviewer(page);

    // Set up response wait BEFORE clicking to avoid race condition
    const skippedResponse = page.waitForResponse(
      (resp) => resp.url().includes('/emails.json') && resp.url().includes('filter=skipped'),
    );

    // Switch to Skipped tab
    await rv.getByRole('button', { name: 'Skipped' }).click();
    await skippedResponse;

    // Select the skipped email (Garry Tan)
    await rv.getByText('Garry Tan').first().click({ timeout: 10000 });

    // Blur focus away from inputs
    await rv.click({ position: { x: 1, y: 1 } });

    // Set up response wait
    const unskipResponse = page.waitForResponse(
      (resp) => resp.url().includes('/unskip.json') && resp.request().method() === 'POST',
    );
    await page.keyboard.press('x');

    // Verify POST succeeds
    const response = await unskipResponse;
    expect(response.status()).toBe(200);

    // Toast should confirm unskip
    await expect(page.getByText('Unskipped')).toBeVisible({ timeout: 5000 });
  });

  test('Approve & Queue button is visible and enabled for generated emails', async ({ page }) => {
    const rv = reviewer(page);

    // Select the generated email (Regular User) — may already be auto-selected
    await rv.getByText('Regular User').first().click({ timeout: 10000 });

    // Wait for detail to load
    await expect(rv.locator('input[type="text"]:not([placeholder])')).toHaveValue(
      new RegExp(GENERATED_SUBJECT.slice(0, 20)),
      { timeout: 10000 },
    );

    // Approve & Queue button should be present in action bar
    // (Full approve flow is covered by the [a] keyboard shortcut test above)
    await expect(rv.getByRole('button', { name: /Approve & Queue/ }).first()).toBeVisible();
  });
});

// ─── Generation Progress ──────────────────────────────────────

/**
 * Navigate to the generating_run show page via the index.
 * Uses the "Generating" status badge to find the row.
 */
async function navigateToGeneratingRun(page: import('@playwright/test').Page) {
  await page.goto('/admin/digests');
  const table = page.locator('table.admin-table');
  const row = table.locator('tr', {
    has: page.locator('span.admin-badge', { hasText: 'Generating' }),
  }).first();
  await expect(row).toBeVisible({ timeout: 5000 }); // fail fast if no generating run in fixtures
  await row.getByRole('link', { name: 'Review' }).click();
  await expect(page.locator('#digest_reviewer')).toBeVisible({ timeout: 10000 });
}

test.describe('Digest Admin - Generation progress', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('shows progress bar and elapsed time during generation', async ({ page }) => {
    // Intercept generation_status to return a controlled generating state
    await page.route('**/admin/digests/*/generation_status.json', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'generating',
          total_count: 10,
          generated_count: 5,
          skipped_count: 0,
          approved_count: 0,
          sent_count: 0,
          progress: 50.0,
          complete: false,
          generation_started_at: new Date(Date.now() - 60_000).toISOString(),
          last_email_completed_at: new Date().toISOString(),
          swept_count: 0,
        }),
      });
    });

    await navigateToGeneratingRun(page);
    const rv = reviewer(page);

    await expect(rv.getByText('Generating emails...')).toBeVisible({ timeout: 10000 });
    await expect(rv.getByText(/5 \/ 10/)).toBeVisible({ timeout: 5000 });
    await expect(rv.getByText(/50%/)).toBeVisible({ timeout: 5000 });
    await expect(rv.getByText(/Elapsed:/)).toBeVisible({ timeout: 5000 });
  });

  test('shows stuck warning when no completions for 3+ minutes', async ({ page }) => {
    await page.route('**/admin/digests/*/generation_status.json', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'generating',
          total_count: 10,
          generated_count: 2,
          skipped_count: 0,
          approved_count: 0,
          sent_count: 0,
          progress: 20.0,
          complete: false,
          generation_started_at: new Date(Date.now() - 300_000).toISOString(),
          last_email_completed_at: new Date(Date.now() - 200_000).toISOString(), // 3+ min ago
          swept_count: 0,
        }),
      });
    });

    await navigateToGeneratingRun(page);
    const rv = reviewer(page);

    await expect(rv.getByText(/may be stuck/)).toBeVisible({ timeout: 10000 });
  });

  test('shows swept recovery notification', async ({ page }) => {
    await page.route('**/admin/digests/*/generation_status.json', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'generating',
          total_count: 10,
          generated_count: 5,
          skipped_count: 3,
          approved_count: 0,
          sent_count: 0,
          progress: 80.0,
          complete: false,
          generation_started_at: new Date(Date.now() - 120_000).toISOString(),
          last_email_completed_at: new Date().toISOString(),
          swept_count: 3,
        }),
      });
    });

    await navigateToGeneratingRun(page);
    const rv = reviewer(page);

    await expect(rv.getByText(/Recovered 3 stuck emails/)).toBeVisible({ timeout: 10000 });
  });
});

// ─── Generate Modal ────────────────────────────────────────────

test.describe('Digest Admin - Generate modal', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/email_runs?type=digest');
  });

  /** Open the digest generate modal via the type picker */
  async function openDigestModal(page: import('@playwright/test').Page) {
    await page.getByRole('button', { name: 'New Email Run' }).click();
    await expect(page.locator('#create-type-picker')).toBeVisible({ timeout: 5000 });
    await page.locator('#create-type-picker').getByText('Digest').click();
    await expect(page.locator('#digest-modal')).toBeVisible({ timeout: 5000 });
  }

  test('New Email Run opens type picker then digest modal with all form fields', async ({ page }) => {
    await openDigestModal(page);

    const modal = page.locator('#digest-modal');

    // Verify all form fields
    await expect(modal.locator('select[name="frequency"]')).toBeVisible();
    await expect(modal.locator('input[name="period_start"]')).toBeVisible();
    await expect(modal.locator('input[name="period_end"]')).toBeVisible();
    await expect(modal.locator('#digest-subscriber-count')).toBeVisible();
    await expect(modal.locator('[role="switch"][aria-label="Limit to first N subscribers"]')).toHaveCount(1);
    await expect(modal.locator('textarea[name="special_instructions"]')).toBeVisible();

    // Action buttons
    await expect(modal.getByRole('button', { name: 'Generate' })).toBeVisible();
    await expect(modal.getByRole('button', { name: 'Cancel' })).toBeVisible();
  });

  test('Cancel button closes the modal', async ({ page }) => {
    await openDigestModal(page);

    await page.locator('#digest-modal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#digest-modal')).toBeHidden();
  });

  test('limit toggle switches limit input enabled state', async ({ page }) => {
    await openDigestModal(page);

    // The checkbox is SR-only (visually hidden); click the parent label to toggle
    const toggle = page.locator('#digest-modal label:has([data-limit-toggle="digest-limit-input"])');
    const input = page.locator('#digest-limit-input');

    // Disabled by default
    await expect(input).toBeDisabled();

    // Clicking toggle enables it
    await toggle.click();
    await expect(input).toBeEnabled();

    // Clicking again disables it
    await toggle.click();
    await expect(input).toBeDisabled();
  });
});
