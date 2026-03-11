import { test, expect } from '@playwright/test';
import { signIn } from './helpers/auth';

// Fixture data — must match test/fixtures/users.yml
const VERIFIED_EMAIL = 'verified@example.com';
const BLOCKED_EMAIL = 'blocked@example.com';

// Admin routes that non-admin users must NOT be able to access
const ADMIN_ROUTES = [
  '/admin',
  '/admin/users',
  '/admin/posts',
  '/admin/memberships',
  '/admin/comments',
  '/admin/feature_flags',
];

// ═══════════════════════════════════════════════════════════
// Non-admin user: should not see or access admin
// ═══════════════════════════════════════════════════════════

test.describe('Non-admin user authorization', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, VERIFIED_EMAIL);
  });

  test('does not see Admin link in navigation', async ({ page }) => {
    await page.goto('/');
    // Admin link should not exist in nav
    const adminLinks = page.locator('nav a, header a').filter({ hasText: /^Admin$/ });
    await expect(adminLinks).toHaveCount(0);
  });

  for (const route of ADMIN_ROUTES) {
    test(`${route} returns 404 (hidden from non-admins)`, async ({ page }) => {
      const response = await page.goto(route);
      // Admin routes are behind cookie constraint — returns 404 to prevent enumeration
      expect(response?.status()).toBe(404);
    });
  }

  test('/jobs returns 404 (not accessible to non-admins)', async ({ page }) => {
    const response = await page.goto('/jobs');
    // Solid Queue dashboard is only accessible to admins via route constraint
    expect(response?.status()).toBe(404);
  });
});

// ═══════════════════════════════════════════════════════════
// Blocked user: should see blocked page
// ═══════════════════════════════════════════════════════════

test.describe('Blocked user', () => {
  test('login redirects to blocked page', async ({ page }) => {
    await page.goto('/session/new');
    await page.getByLabel('Email').fill(BLOCKED_EMAIL);
    await page.getByRole('button', { name: 'Continue' }).click();

    // Wait for password step
    await page.getByLabel('Password').waitFor({ timeout: 5000 });
    await page.getByLabel('Password').fill('password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    // Should redirect to /blocked
    await page.waitForURL('**/blocked', { timeout: 5000 });
    const body = await page.textContent('body');
    expect(body).toContain('Your account has been suspended');
  });

  test('blocked page has no navigation', async ({ page }) => {
    // Go directly to blocked page
    await page.goto('/blocked');
    // The blocked page renders with layout: false, so there's no nav
    const nav = page.locator('nav');
    await expect(nav).toHaveCount(0);
  });
});

// ═══════════════════════════════════════════════════════════
// Unauthenticated: should redirect to login
// ═══════════════════════════════════════════════════════════

test.describe('Unauthenticated access', () => {
  for (const route of ADMIN_ROUTES) {
    test(`${route} returns 404 (hidden from unauthenticated users)`, async ({ page }) => {
      const response = await page.goto(route);
      // Admin routes are behind cookie constraint — returns 404 to prevent enumeration
      expect(response?.status()).toBe(404);
    });
  }

  test('/chat redirects to login', async ({ page }) => {
    await page.goto('/chat');
    await expect(page).toHaveURL(/\/session\/new/);
  });

  test('/account redirects to login', async ({ page }) => {
    await page.goto('/account');
    await expect(page).toHaveURL(/\/session\/new/);
  });

  test('public pages are accessible', async ({ page }) => {
    // Homepage
    const homeResponse = await page.goto('/');
    expect(homeResponse?.status()).toBe(200);

    // Posts index
    const postsResponse = await page.goto('/posts');
    expect(postsResponse?.status()).toBe(200);
  });
});
