import { Page, expect } from '@playwright/test';

/**
 * Sign in via the two-step login flow (email -> Continue -> password -> Sign in).
 * Mirrors the Capybara helper in test/application_system_test_case.rb:8-19.
 */
export async function signIn(page: Page, email: string, password = 'password') {
  await page.goto('/session/new');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();

  // Wait for the password step (Stimulus controller does AJAX check_email).
  // 15s timeout: CI servers slow down late in long serial test suites (20+ sign-ins).
  await page.getByLabel('Password').waitFor({ timeout: 15000 });
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();

  // Wait for redirect away from sign-in page (CI can be slow on load event)
  await page.waitForURL((url) => !url.pathname.includes('/session'), { timeout: 15000 });
}

export async function signInAsAdmin(page: Page) {
  await signIn(page, 'admin@garryslist.org');
}
