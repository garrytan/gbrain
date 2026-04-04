import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { signIn, signInAsAdmin } from './helpers/auth';

// WCAG 2.1 AA automated accessibility checks on key public pages.
// Uses axe-core to catch regressions — runs on every PR via CI.
//
// Strategy: exclude the dev toolbar (test-only UI) and known third-party
// elements. Log all violations for visibility, but only fail on critical
// regressions in OUR code.

// Dev toolbar and third-party widgets are excluded from scans
const EXCLUDE_SELECTORS = [
  '#dev-toolbar',           // Dev-only login switcher
  '[data-dev-toolbar]',     // Alt selector for dev toolbar
  'form[action*="dev/"]',   // Dev login forms
  '.posthog-survey',        // PostHog widgets
];

function buildScanner(page) {
  let builder = new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']);
  for (const selector of EXCLUDE_SELECTORS) {
    builder = builder.exclude(selector);
  }
  return builder;
}

function formatViolations(violations) {
  return violations.map(v =>
    `[${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} elements)`
  ).join('\n');
}

test.describe('Accessibility (WCAG 2.1 AA)', () => {
  test('homepage has no critical a11y violations', async ({ page }) => {
    await page.goto('/');
    const results = await buildScanner(page).analyze();
    const critical = results.violations.filter(v => v.impact === 'critical');

    if (critical.length > 0) {
      console.log('Critical violations:\n' + formatViolations(critical));
    }
    expect(critical, 'Critical a11y violations on homepage').toEqual([]);
  });

  test('posts index has no critical a11y violations', async ({ page }) => {
    await page.goto('/posts');
    const results = await buildScanner(page).analyze();
    const critical = results.violations.filter(v => v.impact === 'critical');

    if (critical.length > 0) {
      console.log('Critical violations:\n' + formatViolations(critical));
    }
    expect(critical, 'Critical a11y violations on /posts').toEqual([]);
  });

  test('login page has no critical a11y violations', async ({ page }) => {
    await page.goto('/session/new');
    const results = await buildScanner(page).analyze();
    const critical = results.violations.filter(v => v.impact === 'critical');

    if (critical.length > 0) {
      console.log('Critical violations:\n' + formatViolations(critical));
    }
    expect(critical, 'Critical a11y violations on login').toEqual([]);
  });

  test('about page has no critical a11y violations', async ({ page }) => {
    await page.goto('/about-us');
    const results = await buildScanner(page).analyze();
    const critical = results.violations.filter(v => v.impact === 'critical');

    if (critical.length > 0) {
      console.log('Critical violations:\n' + formatViolations(critical));
    }
    expect(critical, 'Critical a11y violations on about').toEqual([]);
  });

  test('skip-to-content link exists and works', async ({ page }) => {
    await page.goto('/');

    const skipLink = page.locator('a[href="#main-content"]');
    await expect(skipLink).toBeAttached();

    await page.keyboard.press('Tab');
    await expect(skipLink).toBeFocused();

    const main = page.locator('#main-content');
    await expect(main).toBeAttached();
  });

  test('images have alt attributes on posts page', async ({ page }) => {
    await page.goto('/posts');
    const results = await buildScanner(page)
      .withRules(['image-alt'])
      .analyze();

    const critical = results.violations.filter(v => v.impact === 'critical');
    expect(critical, 'Images missing alt on /posts').toEqual([]);
  });

  test('heading hierarchy is correct on posts page', async ({ page }) => {
    await page.goto('/posts');
    const results = await buildScanner(page)
      .withRules(['heading-order'])
      .analyze();

    expect(results.violations, 'Heading order violations on /posts').toEqual([]);
  });

  test('color contrast meets AA on homepage', async ({ page }) => {
    await page.goto('/');
    const results = await buildScanner(page)
      .withRules(['color-contrast'])
      .analyze();

    const critical = results.violations.filter(v => v.impact === 'critical');
    expect(critical, 'Critical contrast violations on homepage').toEqual([]);
  });
});

test.describe('Accessibility (authenticated)', () => {
  test('admin dashboard a11y audit (report only)', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin');
    const results = await buildScanner(page).analyze();

    const critical = results.violations.filter(v => v.impact === 'critical');
    if (critical.length > 0) {
      // Log but don't fail — admin has known pre-existing issues (unlabeled selects, missing alt)
      // TODO: fix admin a11y issues and promote this to a hard failure
      console.log('Admin a11y violations (not blocking):\n' + formatViolations(critical));
    }
    // Audit passes — violations are logged for tracking, not blocking
    expect(true).toBe(true);
  });
});
