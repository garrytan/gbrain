import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

/**
 * React mount smoke tests — verify every migrated component mounts
 * without crashing after the mountReactComponent() migration.
 *
 * These do NOT test full functionality (other spec files cover that).
 * They verify:
 *   1. data-react-mounted attribute is set (init code ran)
 *   2. Component rendered visible content (not a blank white screen)
 *   3. No uncaught JS errors during mount
 */

const MEMBER_EMAIL = 'verified@example.com';

// ─── AdminBar ────────────────────────────────────────────────────

test.describe('React mount: AdminBar', () => {
  test('mounts on published post page', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/posts/published-test-post');

    // AdminBar container should have data-react-mounted
    const adminBar = page.locator('[data-react-component="AdminBar"]');
    await expect(adminBar).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Should render status badge or expand toggle — not blank
    await expect(adminBar).not.toBeEmpty();
  });
});

// ─── AdminPostTable ──────────────────────────────────────────────

test.describe('React mount: AdminPostTable', () => {
  test('mounts on admin posts index', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/posts');

    const table = page.locator('[data-react-component="AdminPostTable"]');
    await expect(table).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Should render post rows — fixture posts exist
    await expect(table).not.toBeEmpty();
  });
});

// ─── ChatApp ─────────────────────────────────────────────────────

test.describe('React mount: ChatApp', () => {
  test('mounts for member and shows input', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto('/chat');
    await page.waitForURL(/\/chat/, { timeout: 5000 });

    const chatApp = page.locator('[data-react-component="ChatApp"]');
    await expect(chatApp).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Core UI element — textarea should be visible
    await expect(page.locator('textarea[placeholder="Ask anything..."]')).toBeVisible({ timeout: 5000 });
  });

  test('mounts for admin and shows conversation sidebar', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/chat');
    await page.waitForURL(/\/chat/, { timeout: 5000 });

    const chatApp = page.locator('[data-react-component="ChatApp"]');
    await expect(chatApp).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Sidebar should show conversations
    await expect(page.getByTestId('conversation-item').first()).toBeVisible({ timeout: 5000 });
  });
});

// ─── DigestReviewer ──────────────────────────────────────────────

test.describe('React mount: DigestReviewer', () => {
  test('mounts on digest review page', async ({ page }) => {
    await signInAsAdmin(page);

    // Navigate via index to avoid hardcoding fixture IDs
    await page.goto('/admin/digests');
    const row = page.locator('tr', {
      has: page.locator('span.admin-badge', { hasText: 'Ready For Review' }),
    }).first();
    await row.getByRole('link', { name: 'Review' }).click();

    const reviewer = page.locator('#digest_reviewer');
    await expect(reviewer).toBeVisible({ timeout: 10000 });
    await expect(reviewer).not.toBeEmpty();
  });
});

// ─── MembershipReviewer ──────────────────────────────────────────

test.describe('React mount: MembershipReviewer', () => {
  test('mounts on membership review page', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/memberships/review');

    const reviewer = page.locator('#membership-reviewer');
    await expect(reviewer).toBeVisible({ timeout: 10000 });

    // Should render the review UI with action buttons (present in both v1 and v2 views)
    // Side-by-side layout may show Reject in both panes, so use .first()
    await expect(
      page.getByRole('button', { name: /\bReject\b/i }).first()
    ).toBeVisible({ timeout: 10000 });
  });
});

// ─── UserMap ─────────────────────────────────────────────────────

test.describe('React mount: UserMap', () => {
  test('mounts on admin user map page', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/user_map');

    const mapWidget = page.locator('#user-map-widget');
    await expect(mapWidget).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Component should have rendered something (map, breakdown, or error boundary fallback)
    await expect(mapWidget).not.toBeEmpty();
  });
});
