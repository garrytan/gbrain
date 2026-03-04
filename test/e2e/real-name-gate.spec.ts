import { test, expect, Page, Route } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

// ─── Helpers ─────────────────────────────────────────────────────────

/** Intercept POST /validate_name and return a custom response */
async function stubValidateName(page: Page, response: Record<string, unknown>) {
  await page.route('**/validate_name', (route: Route) => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(response),
    });
  });
}

/**
 * Open /apply, wait for Stimulus (proven by OAuth link losing its href),
 * check TOS, expand email form.
 */
async function openApplyEmailForm(page: Page) {
  await page.goto('/apply');
  await page.waitForLoadState('load');

  // Wait for Stimulus to connect: connect() removes href from the OAuth link
  await expect(page.locator('[data-apply-form-target="oauthLink"]')).not.toHaveAttribute('href', { timeout: 10000 });

  // Now check TOS
  await page.locator('[data-apply-form-target="tosCheckbox"]').check();

  // Wait for toggleTos to process (restores href, removes pointer-events-none)
  await expect(page.locator('[data-apply-form-target="oauthLink"]')).toHaveAttribute('href', /auth\/google/, { timeout: 5000 });

  // Click email expand button — should now be clickable
  await page.locator('[data-apply-form-target="emailButton"]').click();
  await expect(page.locator('[data-apply-form-target="emailForm"]')).toBeVisible();
}

/** Create a new user via homepage, authenticate via magic link, land on /membership */
async function signUpAndGoToMembership(page: Page, request: any) {
  const email = `e2e-namegate-${Date.now()}@example.com`;

  // Sign up via homepage email popup
  await page.goto('/');
  const popup = page.locator('#email-popup');
  await popup.waitFor({ state: 'attached', timeout: 5000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    return el && (window as any).Stimulus &&
      (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
  }, null, { timeout: 10000 });
  await page.evaluate(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    const controller = (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
    controller.showPopup();
  });
  await popup.waitFor({ state: 'visible', timeout: 5000 });

  await popup.locator('input[name="email"]').fill(email);
  await popup.locator('button[type="submit"]').click();
  await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });

  // Get magic link token and authenticate
  const tokenResponse = await request.get('/test/magic_link_token', { params: { email } });
  const { token } = await tokenResponse.json();
  await page.goto(`/auth/magic_link/${token}?redirect_to=${encodeURIComponent('/membership?src=article')}`);
  await page.waitForURL((url: URL) => url.pathname.includes('/membership'), { timeout: 10000 });
  await page.waitForLoadState('load');

  return email;
}

// ═══════════════════════════════════════════════════════════════════
// Apply Form — Name Gate
// ═══════════════════════════════════════════════════════════════════

test.describe('Real name gate — Apply form', () => {
  test('single name shows warning below name field', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Garry\'s List is a real-names community where members meet in person. Please use your full name (first and last).',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Bob');
    await page.locator('#apply_email').fill('bob@example.com');
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-name-gate-warning]')).toContainText('real-names community');
  });

  test('suspicious name shows warning with different message', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'suspicious_name',
      message: 'Just checking — is this your real name? Garry\'s List is a real-names community where members meet in person.',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Test User');
    await page.locator('#apply_email').fill('test@example.com');
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-name-gate-warning]')).toContainText('Just checking');
  });

  test('valid name shows no warning', async ({ page }) => {
    await stubValidateName(page, { valid: true, reason: 'valid', message: '' });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Jane Smith');
    await page.locator('#apply_email').fill(`e2e-valid-${Date.now()}@example.com`);
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    // Should redirect to magic link sent page (no warning)
    await page.waitForURL((url: URL) => url.pathname.includes('/magic_link/sent'), { timeout: 10000 });
    await expect(page.locator('[data-name-gate-warning]')).toHaveCount(0);
  });

  test('checking confirmation checkbox sets name_flagged hidden field', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Please use your full name.',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Bob');
    await page.locator('#apply_email').fill(`e2e-confirm-${Date.now()}@example.com`);
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    await page.locator('.name-gate-confirm').check();
    const flaggedValue = await page.locator('[data-apply-form-target="nameFlagged"]').inputValue();
    expect(flaggedValue).toBe('1');
  });

  test('submitting without checking checkbox is blocked', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'suspicious_name',
      message: 'This appears to be profanity.',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Bad Name');
    await page.locator('#apply_email').fill(`e2e-blocked-${Date.now()}@example.com`);
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    // Click submit again WITHOUT checking the checkbox — should stay on page
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();
    await page.waitForTimeout(500);
    expect(page.url()).toContain('/apply');
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible();
  });

  test('changing name after warning clears the warning', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Please use your full name.',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Bob');
    await page.locator('#apply_email').fill('bob@example.com');
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    await page.locator('#apply_name').fill('Bob S');
    await expect(page.locator('[data-name-gate-warning]')).toHaveCount(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Membership Form — Name Gate at Step 0
// ═══════════════════════════════════════════════════════════════════

test.describe('Real name gate — Membership step 0', () => {
  test('single name blocks step advance with warning', async ({ page, request }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Please use your full name (first and last).',
    });

    await signUpAndGoToMembership(page, request);
    await expect(page.locator('h2')).toContainText('Complete Your Application');

    await page.locator('input[name="user[name]"]').fill('Bob');
    await page.locator('input[name="membership[location]"]').fill('123 Market St, San Francisco, CA');

    // Accept TOS if visible
    const tosCheckbox = page.locator('[data-membership-form-target="tosCheckbox"]');
    if (await tosCheckbox.count() > 0) {
      await tosCheckbox.first().check();
    }

    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('input[name="user[name]"]')).toBeVisible();
  });

  test('confirming and re-submitting allows step advance', async ({ page, request }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Please use your full name.',
    });

    await signUpAndGoToMembership(page, request);

    await page.locator('input[name="user[name]"]').fill('Bob');
    await page.locator('input[name="membership[location]"]').fill('123 Market St, San Francisco, CA');

    const tosCheckbox = page.locator('[data-membership-form-target="tosCheckbox"]');
    if (await tosCheckbox.count() > 0) {
      await tosCheckbox.first().check();
    }

    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    await page.locator('.name-gate-confirm').check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.locator('[data-evaluatable-step="civic_issues"]')).toBeVisible({ timeout: 10000 });
  });

  test('valid name does not trigger warning', async ({ page, request }) => {
    await stubValidateName(page, { valid: true, reason: 'valid', message: '' });

    await signUpAndGoToMembership(page, request);

    await page.locator('input[name="user[name]"]').fill('Jane Smith');
    await page.locator('input[name="membership[location]"]').fill('123 Market St, San Francisco, CA');

    const tosCheckbox = page.locator('[data-membership-form-target="tosCheckbox"]');
    if (await tosCheckbox.count() > 0) {
      await tosCheckbox.first().check();
    }

    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.locator('[data-evaluatable-step="civic_issues"]')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-name-gate-warning]')).toHaveCount(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Account Settings — Name Gate
// ═══════════════════════════════════════════════════════════════════

test.describe('Real name gate — Account settings', () => {
  test('changing name shows warning on save attempt', async ({ page }) => {
    await signIn(page, 'verified@example.com');
    await page.goto('/account');
    await page.waitForLoadState('load');

    // Read current name value (don't hardcode — may vary due to previous tests)
    const nameInput = page.locator('[data-account-name-gate-target="nameInput"]');
    await expect(nameInput).toBeVisible({ timeout: 10000 });
    const originalName = await nameInput.inputValue();

    // Set up route stub
    await stubValidateName(page, {
      valid: false,
      reason: 'suspicious_name',
      message: 'Just checking — is this your real name?',
    });

    // Change name to something different
    const newName = originalName === 'Changed Namegate' ? 'Another Fakename' : 'Changed Namegate';
    await nameInput.clear();
    await nameInput.fill(newName);

    // Try to save
    await page.getByRole('button', { name: 'Save Changes' }).click();

    // Warning should appear
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-name-gate-warning]')).toContainText('Just checking');
  });

  test('confirming sets name_flagged hidden field', async ({ page }) => {
    await signIn(page, 'verified@example.com');
    await page.goto('/account');
    await page.waitForLoadState('load');

    const nameInput = page.locator('[data-account-name-gate-target="nameInput"]');
    await expect(nameInput).toBeVisible({ timeout: 10000 });
    const originalName = await nameInput.inputValue();

    await stubValidateName(page, {
      valid: false,
      reason: 'suspicious_name',
      message: 'Just checking — is this your real name?',
    });

    const newName = originalName === 'Flagged Testname' ? 'Another Flagged' : 'Flagged Testname';
    await nameInput.clear();
    await nameInput.fill(newName);

    await page.getByRole('button', { name: 'Save Changes' }).click();
    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    await page.locator('.name-gate-confirm').check();
    const flaggedValue = await page.locator('[data-account-name-gate-target="nameFlagged"]').inputValue();
    expect(flaggedValue).toBe('1');
  });

  test('not changing name does not trigger gate', async ({ page }) => {
    await signIn(page, 'verified@example.com');
    await page.goto('/account');
    await page.waitForLoadState('load');

    const nameInput = page.locator('[data-account-name-gate-target="nameInput"]');
    await expect(nameInput).toBeVisible({ timeout: 10000 });

    await stubValidateName(page, {
      valid: false,
      reason: 'suspicious_name',
      message: 'Should not appear',
    });

    // Don't change the name, just save
    await page.getByRole('button', { name: 'Save Changes' }).click();

    await page.waitForTimeout(1000);
    await expect(page.locator('[data-name-gate-warning]')).toHaveCount(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Non-Latin Script
// ═══════════════════════════════════════════════════════════════════

test.describe('Real name gate — Non-Latin script', () => {
  test('non-Latin name shows romanization request', async ({ page }) => {
    await stubValidateName(page, {
      valid: false,
      reason: 'non_latin_name',
      message: 'Could you share the romanized version of your name — how you\'d introduce yourself in English?',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('张伟');
    await page.locator('#apply_email').fill('zhang@example.com');
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-name-gate-warning]')).toContainText('romanized version');
  });

  test('romanized cultural name shows no warning', async ({ page }) => {
    await stubValidateName(page, { valid: true, reason: 'valid', message: '' });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Wei Zhang');
    await page.locator('#apply_email').fill(`e2e-wei-${Date.now()}@example.com`);
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await page.waitForURL((url: URL) => url.pathname.includes('/magic_link/sent'), { timeout: 10000 });
    await expect(page.locator('[data-name-gate-warning]')).toHaveCount(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Edge Cases
// ═══════════════════════════════════════════════════════════════════

test.describe('Real name gate — Edge cases', () => {
  test('network error on validate_name fails open (no warning)', async ({ page }) => {
    await page.route('**/validate_name', (route: Route) => {
      route.abort('failed');
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Some Name');
    await page.locator('#apply_email').fill(`e2e-network-${Date.now()}@example.com`);
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await page.waitForURL((url: URL) => url.pathname.includes('/magic_link/sent'), { timeout: 10000 });
  });

  test('warning renders correctly and checkbox is interactable on mobile viewport', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });

    await stubValidateName(page, {
      valid: false,
      reason: 'single_name',
      message: 'Please use your full name (first and last).',
    });

    await openApplyEmailForm(page);

    await page.locator('#apply_name').fill('Bob');
    await page.locator('#apply_email').fill('bob.mobile@example.com');
    await page.locator('[data-apply-form-target="emailForm"] button[type="submit"]').click();

    await expect(page.locator('[data-name-gate-warning]')).toBeVisible({ timeout: 5000 });

    const checkbox = page.locator('.name-gate-confirm');
    await expect(checkbox).toBeVisible();
    await checkbox.check();
    expect(await checkbox.isChecked()).toBe(true);
  });
});
