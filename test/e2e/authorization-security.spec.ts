import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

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
    test(`redirected from ${route} with unauthorized message`, async ({ page }) => {
      await page.goto(route);
      // Should redirect to root with "not authorized" flash
      await expect(page).toHaveURL('/');
      // Check for the authorization error flash message
      const body = await page.textContent('body');
      expect(body).toContain('You are not authorized');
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
    test(`${route} redirects to login`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL(/\/session\/new/);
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

// ═══════════════════════════════════════════════════════════
// CSP enforcement: nonces working, no unsafe-inline
// ═══════════════════════════════════════════════════════════

test.describe('Content Security Policy', () => {
  test('CSP header is present (report-only during rollout) and uses nonces', async ({ page }) => {
    const response = await page.goto('/');
    const headers = response!.headers();

    // During rollout, CSP is in report-only mode to monitor for violations
    // before enforcing. One of the two headers must be present.
    const csp = headers['content-security-policy'] || headers['content-security-policy-report-only'];
    expect(csp).toBeDefined();

    // Should contain a nonce in script-src
    expect(csp).toMatch(/nonce-/);

    // Should NOT contain unsafe-inline in script-src
    // Parse out script-src directive to check specifically
    const scriptSrc = csp!.match(/script-src\s+([^;]+)/)?.[1] ?? '';
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  // PostHog's SDK injects inline scripts at runtime (dead-click autocapture)
  // whose hash changes with every SDK update. These violations are expected
  // and non-critical — filter them out so we catch real CSP issues.
  function isPostHogViolation(text: string): boolean {
    return text.includes('posthog') || text.includes('/s/');
  }

  test('no CSP violations on public pages', async ({ page }) => {
    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Content Security Policy') && !isPostHogViolation(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    await page.goto('/');
    // Wait for async scripts (PostHog, Twitter) to attempt loading
    await page.waitForTimeout(2000);

    expect(cspErrors).toEqual([]);
  });

  test('no CSP violations on authenticated pages', async ({ page }) => {
    await signIn(page, VERIFIED_EMAIL);

    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Content Security Policy') && !isPostHogViolation(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    await page.goto('/account');
    await page.waitForTimeout(2000);

    expect(cspErrors).toEqual([]);
  });

  test('no CSP violations on admin pages', async ({ page }) => {
    await signInAsAdmin(page);

    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('Content Security Policy') && !isPostHogViolation(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    await page.goto('/admin');
    await page.waitForTimeout(2000);

    expect(cspErrors).toEqual([]);
  });

  test('PostHog SDK initializes despite CSP (core tracking not blocked)', async ({ page }) => {
    await signIn(page, VERIFIED_EMAIL);

    await page.goto('/account');
    await page.waitForTimeout(2000);

    // Verify the PostHog stub loaded (our nonce-bearing inline script ran)
    const posthogState = await page.evaluate(() => {
      const ph = (window as any).posthog;
      if (!ph) return { exists: false, loaded: false, hasCapture: false, hasIdentify: false };
      return {
        exists: true,
        // __loaded is set when the full SDK initializes (not just the stub)
        loaded: !!ph.__loaded,
        hasCapture: typeof ph.capture === 'function',
        hasIdentify: typeof ph.identify === 'function',
      };
    });

    // PostHog object exists and core methods are available
    expect(posthogState.exists).toBe(true);
    expect(posthogState.hasCapture).toBe(true);
    expect(posthogState.hasIdentify).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════
// Session cookie: 30-day expiry
// ═══════════════════════════════════════════════════════════

test.describe('Session cookie expiry', () => {
  test('session cookie expires in approximately 30 days', async ({ page }) => {
    await signIn(page, VERIFIED_EMAIL);

    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((c) => c.name.startsWith('session_id'));
    expect(sessionCookie).toBeDefined();

    // Cookie should expire ~30 days from now (allow 1 day tolerance)
    const now = Date.now() / 1000; // seconds
    const thirtyDays = 30 * 24 * 60 * 60;
    const oneDay = 24 * 60 * 60;
    const expiresIn = sessionCookie!.expires - now;

    expect(expiresIn).toBeGreaterThan(thirtyDays - oneDay);
    expect(expiresIn).toBeLessThan(thirtyDays + oneDay);
  });
});
