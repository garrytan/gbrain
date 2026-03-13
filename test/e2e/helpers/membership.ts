import { expect } from '@playwright/test';
import type { Page, APIRequestContext } from '@playwright/test';

/**
 * Wait for the email popup to appear, or force it visible.
 * Homepage has time_threshold=0 so the popup auto-shows after Stimulus connects.
 * Post show pages have 30s default — we force-trigger via the Stimulus controller.
 */
export async function waitForEmailPopup(page: Page) {
  const popup = page.locator('#email-popup');
  await popup.waitFor({ state: 'attached', timeout: 5000 });

  await page.waitForFunction(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    return el && (window as any).Stimulus &&
      (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
  }, null, { timeout: 5000 });

  await page.evaluate(() => {
    const el = document.querySelector('[data-controller="email-popup"]');
    const controller = (window as any).Stimulus.getControllerForElementAndIdentifier(el, 'email-popup');
    controller.showPopup();
  });

  await popup.waitFor({ state: 'visible', timeout: 5000 });
}

/**
 * Sign up a new user via homepage email popup and authenticate via magic link.
 * Returns the email address used.
 */
export async function signUpViaMagicLink(page: Page, request: APIRequestContext): Promise<string> {
  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;

  await page.goto('/');
  await waitForEmailPopup(page);
  const popup = page.locator('#email-popup');
  await popup.locator('input[name="email"]').fill(email);
  await popup.locator('button[type="submit"]').click();
  await expect(page.locator('#email-popup-content')).toContainText('Check your email', { timeout: 5000 });

  const tokenResponse = await request.get('/test/magic_link_token', { params: { email } });
  const { token } = await tokenResponse.json();
  await page.goto(`/auth/magic_link/${token}?redirect_to=${encodeURIComponent('/membership?src=article')}`);
  await page.waitForURL((url) => url.pathname.includes('/membership'), { timeout: 10000 });

  return email;
}

/**
 * Navigate through Steps 0-1 to reach Step 2 (essays).
 * Assumes user is already on /membership with a draft membership.
 */
export async function navigateToEssayStep(page: Page) {
  // ── Step 0: Name + Location + TOS ──
  await expect(page.locator('h2')).toContainText('Complete Your Application');
  await page.locator('input[name="user[name]"]').fill('Alice Johnson');
  await page.locator('input[name="membership[location]"]').fill('123 Market St, San Francisco, CA');
  await page.locator('input[name="accept_tos"]').first().check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // ── Step 1: Civic Issues ──
  await expect(page.locator('[data-evaluatable-step="civic_issues"]')).toBeVisible({ timeout: 15000 });
  await page.locator('label').filter({ hasText: 'Housing' }).locator('input[type="checkbox"]').check();
  await page.locator('label').filter({ hasText: 'Public Safety' }).locator('input[type="checkbox"]').check();
  await page.locator('textarea[name="membership[civic_issues]"]').fill(
    'I care deeply about housing affordability in San Francisco and want to see more homes built for working families in our neighborhoods.'
  );
  await page.getByRole('button', { name: 'Continue' }).click();

  // ── Step 2: Essays visible ──
  await expect(page.locator('[data-evaluatable-step="grew_up"]')).toBeVisible({ timeout: 10000 });
}

/**
 * Full setup: sign up + navigate to essay step.
 */
export async function signUpAndNavigateToEssays(page: Page, request: APIRequestContext): Promise<string> {
  const email = await signUpViaMagicLink(page, request);
  await navigateToEssayStep(page);
  return email;
}
