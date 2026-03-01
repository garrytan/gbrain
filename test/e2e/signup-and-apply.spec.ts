import { test, expect } from '@playwright/test';

// Fixture data — must match test/fixtures/*.yml
const ADMIN_EMAIL = 'admin@garryslist.org';
const PUBLISHED_POST_TITLE = 'Published Test Post';

/**
 * Wait for the email popup to appear, or force it visible.
 *
 * Homepage has time_threshold=0 so the popup auto-shows after Stimulus connects.
 * Post show pages have 30s default — we force-trigger via the Stimulus controller.
 */
async function waitForEmailPopup(page: import('@playwright/test').Page) {
  // Wait for the popup element to be in the DOM
  const popup = page.locator('#email-popup');
  await popup.waitFor({ state: 'attached', timeout: 5000 });

  // Wait for Stimulus to connect the controller
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    return el && (window as any).Stimulus &&
      (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
  }, null, { timeout: 5000 });

  // Force-show via Stimulus controller (works for any threshold)
  await page.evaluate(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    const controller = (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
    controller.showPopup();
  });

  // Wait for CSS transition to finish (popup becomes fully visible)
  await popup.waitFor({ state: 'visible', timeout: 5000 });
}

// ═══════════════════════════════════════════════════════
// Flow 1 & 2: Email Signup on Homepage and Post Show Page
// ═══════════════════════════════════════════════════════

test.describe('Email signup popup', () => {
  test('homepage — enter email and see confirmation', async ({ page }) => {
    const email = `e2e-home-${Date.now()}@example.com`;

    await page.goto('/');
    await waitForEmailPopup(page);

    const popup = page.locator('#email-popup');

    // Fill and submit
    await popup.locator('input[name="email"]').fill(email);
    await popup.locator('button[type="submit"]').click();

    // Turbo Stream replaces content with "Check your email"
    await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });
  });

  test('post show page — enter email and see confirmation', async ({ page }) => {
    const email = `e2e-post-${Date.now()}@example.com`;

    // Navigate directly to a published post
    await page.goto('/posts/published-test-post');
    await page.waitForLoadState('domcontentloaded');

    await waitForEmailPopup(page);

    const popup = page.locator('#email-popup');

    // Fill and submit
    await popup.locator('input[name="email"]').fill(email);
    await popup.locator('button[type="submit"]').click();

    // Confirm "Check your email" response
    await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });
  });
});

// ═══════════════════════════════════════════════════════
// Flow 3: Magic Link Authentication
// ═══════════════════════════════════════════════════════

test.describe('Magic link authentication', () => {
  test('sign up via article-join, then authenticate via magic link', async ({ page, request }) => {
    const email = `e2e-magic-${Date.now()}@example.com`;

    // Step 1: Sign up via the article-join endpoint (creates user + draft membership)
    await page.goto('/');
    await waitForEmailPopup(page);
    const popup = page.locator('#email-popup');
    await popup.locator('input[name="email"]').fill(email);
    await popup.locator('button[type="submit"]').click();
    await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });

    // Step 2: Get magic link token via test endpoint
    const tokenResponse = await request.get('/test/magic_link_token', {
      params: { email },
    });
    expect(tokenResponse.ok()).toBeTruthy();
    const { token } = await tokenResponse.json();
    expect(token).toBeTruthy();

    // Step 3: Visit the magic link URL (redirect_to is embedded in the link by the mailer)
    await page.goto(`/auth/magic_link/${token}?redirect_to=${encodeURIComponent('/membership?src=article')}`);

    // Should be authenticated and redirected to /membership
    await page.waitForURL((url) => url.pathname.includes('/membership'), { timeout: 10000 });

    // Verify we're on the application form (new user = draft membership)
    await expect(page.locator('h2')).toContainText('Complete Your Application');
  });
});

// ═══════════════════════════════════════════════════════
// Flow 4: Full Application Process
// ═══════════════════════════════════════════════════════

test.describe('Full application process', () => {
  test('complete all steps and submit application', async ({ page, request }) => {
    const email = `e2e-apply-${Date.now()}@example.com`;

    // Create user via article-join and authenticate via magic link
    await page.goto('/');
    await waitForEmailPopup(page);
    const popup = page.locator('#email-popup');
    await popup.locator('input[name="email"]').fill(email);
    await popup.locator('button[type="submit"]').click();
    await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });

    const tokenResponse = await request.get('/test/magic_link_token', { params: { email } });
    const { token } = await tokenResponse.json();
    // redirect_to is embedded in the magic link URL by the mailer
    await page.goto(`/auth/magic_link/${token}?redirect_to=${encodeURIComponent('/membership?src=article')}`);
    await page.waitForURL((url) => url.pathname.includes('/membership'), { timeout: 10000 });

    // ── Step 0: Name + Location + TOS ──
    await expect(page.locator('h2')).toContainText('Complete Your Application');

    // Fill name (new user has no name)
    await page.locator('input[name="user[name]"]').fill('E2E Test User');

    // Fill location (plain text, Google Places won't load in test env)
    await page.locator('input[name="membership[location]"]').fill('123 Market St, San Francisco, CA');

    // Accept TOS
    await page.locator('input[name="accept_tos"]').first().check();

    // Click Continue
    await page.getByRole('button', { name: 'Continue' }).click();

    // ── Step 1: Civic Issues ──
    // Wait for step 1 to be visible
    await expect(page.locator('[data-evaluatable-step="civic_issues"]')).toBeVisible({ timeout: 5000 });

    // Check a couple of civic issue checkboxes (checkbox is inside <label> with the issue text)
    await page.locator('label').filter({ hasText: 'Housing' }).locator('input[type="checkbox"]').check();
    await page.locator('label').filter({ hasText: 'Public Safety' }).locator('input[type="checkbox"]').check();

    // Fill the civic issues textarea with 80+ characters
    const civicText = 'I care deeply about housing affordability in San Francisco and want to see more homes built for working families in our neighborhoods.';
    await page.locator('textarea[name="membership[civic_issues]"]').fill(civicText);

    // Click Continue — this triggers evaluation, which will fail-open and auto-pass
    await page.getByRole('button', { name: 'Continue' }).click();

    // ── Step 2: Four Essays ──
    // Wait for essay step to be visible
    await expect(page.locator('[data-evaluatable-step="grew_up"]')).toBeVisible({ timeout: 10000 });

    // Fill all 4 essays with 80+ characters each
    const essays = {
      'membership[grew_up]': 'I grew up in the Mission District of San Francisco. The neighborhood taught me about community, diversity, and the importance of local businesses.',
      'membership[civic_anger_story]': 'When I saw a beloved local bookstore close because the landlord tripled the rent, I realized how broken our commercial rent policies are in this city.',
      'membership[most_broken]': 'The permitting process in San Francisco is absurdly slow. It took my neighbor three years just to get approval for a simple home renovation project.',
      'membership[influential_leader]': 'Scott Wiener opened my eyes to how state-level housing policy can override local NIMBYism. His work on SB 35 showed me that real change is possible.',
    };

    for (const [name, text] of Object.entries(essays)) {
      await page.locator(`textarea[name="${name}"]`).fill(text);
    }

    // Click Continue — triggers batch essay evaluation, fails open, auto-passes all
    await page.getByRole('button', { name: 'Continue' }).click();

    // ── Step 3: Social Verification (skip through) ──
    // Wait for social step
    await expect(page.getByText('Verify your identity', { exact: true })).toBeVisible({ timeout: 10000 });

    // Click Continue — social step is not blocking
    await page.getByRole('button', { name: 'Continue' }).click();

    // ── Step 4: Review ──
    await expect(page.getByText('Review your application')).toBeVisible({ timeout: 5000 });

    // Verify review shows our entered data
    await expect(page.locator('[data-membership-form-target="reviewFullName"]')).toContainText('E2E Test User');
    await expect(page.locator('[data-membership-form-target="reviewLocation"]')).toContainText('123 Market St');

    // Submit the application
    await page.getByRole('button', { name: 'Submit Application' }).click();

    // ── Verify: Application Under Review ──
    await expect(page.getByText('Application Under Review')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Thanks for applying')).toBeVisible();
  });
});

// ═══════════════════════════════════════════════════════
// Flow 5: Google OAuth TOS Gate
// ═══════════════════════════════════════════════════════

test.describe('Google OAuth TOS gate', () => {
  test('OAuth button is disabled until TOS is accepted', async ({ page }) => {
    await page.goto('/apply');
    await page.waitForLoadState('domcontentloaded');

    const oauthLink = page.locator('[data-apply-form-target="oauthLink"]');
    const tosCheckbox = page.locator('[data-apply-form-target="tosCheckbox"]');

    // Initial state: disabled (no href, visually dimmed)
    await expect(oauthLink).not.toHaveAttribute('href');
    await expect(oauthLink).toHaveClass(/opacity-50/);
    await expect(oauthLink).toHaveClass(/pointer-events-none/);

    // Check TOS: enabled (href restored with accept_tos param, no longer dimmed)
    await tosCheckbox.check();
    await expect(oauthLink).toHaveAttribute('href', /auth\/google\?accept_tos=1/);
    await expect(oauthLink).not.toHaveClass(/opacity-50/);
    await expect(oauthLink).not.toHaveClass(/pointer-events-none/);

    // Uncheck TOS: disabled again
    await tosCheckbox.uncheck();
    await expect(oauthLink).not.toHaveAttribute('href');
    await expect(oauthLink).toHaveClass(/opacity-50/);
    await expect(oauthLink).toHaveClass(/pointer-events-none/);
  });
});

// ═══════════════════════════════════════════════════════
// Flow 6: Email Form Expand + Submit
// ═══════════════════════════════════════════════════════

test.describe('Email form expand', () => {
  test('email button is dimmed before TOS, expands form on click, submits successfully', async ({ page }) => {
    await page.goto('/apply');
    await page.waitForLoadState('domcontentloaded');

    const tosCheckbox = page.locator('[data-apply-form-target="tosCheckbox"]');
    const emailButton = page.locator('[data-apply-form-target="emailButton"]');
    const emailForm = page.locator('[data-apply-form-target="emailForm"]');

    // Initial state: email button dimmed, form hidden
    await expect(emailButton).toHaveClass(/opacity-50/);
    await expect(emailButton).toHaveClass(/pointer-events-none/);
    await expect(emailForm).toBeHidden();

    // Check TOS: email button becomes active
    await tosCheckbox.check();
    await expect(emailButton).not.toHaveClass(/opacity-50/);
    await expect(emailButton).not.toHaveClass(/pointer-events-none/);

    // Click "Continue with email": button disappears, form appears
    await emailButton.click();
    await expect(emailButton).toBeHidden();
    await expect(emailForm).toBeVisible();

    // Fill name + email, submit
    const email = `e2e-email-expand-${Date.now()}@example.com`;
    await page.locator('#apply_name').fill('Email Test User');
    await page.locator('#apply_email').fill(email);
    await emailForm.locator('button[type="submit"]').click();

    // Verify redirect to magic link sent
    await page.waitForURL((url) => url.pathname.includes('/magic_link/sent'), { timeout: 5000 });
  });
});

// ═══════════════════════════════════════════════════════
// Flow 7: Uncheck TOS After Email Form Expand
// ═══════════════════════════════════════════════════════

test.describe('TOS uncheck after email expand', () => {
  test('unchecking TOS dims submit button but keeps form visible, re-check restores', async ({ page }) => {
    await page.goto('/apply');
    await page.waitForLoadState('domcontentloaded');

    const tosCheckbox = page.locator('[data-apply-form-target="tosCheckbox"]');
    const emailButton = page.locator('[data-apply-form-target="emailButton"]');
    const emailForm = page.locator('[data-apply-form-target="emailForm"]');
    const oauthLink = page.locator('[data-apply-form-target="oauthLink"]');
    const submitButton = page.locator('[data-apply-form-target="submitButton"]');

    // Check TOS and expand email form
    await tosCheckbox.check();
    await emailButton.click();
    await expect(emailForm).toBeVisible();
    await expect(submitButton).not.toHaveClass(/opacity-50/);

    // Uncheck TOS: form stays visible, submit dims, OAuth dims
    await tosCheckbox.uncheck();
    await expect(emailForm).toBeVisible();
    await expect(submitButton).toHaveClass(/opacity-50/);
    await expect(submitButton).toHaveClass(/pointer-events-none/);
    await expect(oauthLink).toHaveClass(/opacity-50/);
    await expect(oauthLink).not.toHaveAttribute('href');

    // Re-check TOS: submit restores, OAuth restores
    await tosCheckbox.check();
    await expect(submitButton).not.toHaveClass(/opacity-50/);
    await expect(submitButton).not.toHaveClass(/pointer-events-none/);
    await expect(oauthLink).toHaveAttribute('href', /auth\/google\?accept_tos=1/);
    await expect(oauthLink).not.toHaveClass(/opacity-50/);
  });
});

// ═══════════════════════════════════════════════════════
// Flow 8: Login Page Google OAuth
// ═══════════════════════════════════════════════════════

test.describe('Login page Google OAuth', () => {
  test('Login page Google OAuth does not redirect to apply', async ({ page }) => {
    // Capture server response from /auth/google to check the redirect target
    const responsePromise = page.waitForResponse((resp) => resp.url().includes('/auth/google'));

    await page.goto('/session/new');
    const googleLink = page.getByRole('link', { name: /sign in with google/i });
    await expect(googleLink).toBeVisible();

    await googleLink.click();
    const response = await responsePromise;

    // The server should NOT redirect to /apply (that was the bug).
    // It should redirect to Google OAuth (302 to accounts.google.com)
    // or error if credentials aren't configured — either way, not /apply.
    const location = response.headers()['location'] || '';
    expect(location).not.toContain('/apply');
  });
});
