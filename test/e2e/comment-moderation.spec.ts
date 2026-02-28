import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const MEMBER_EMAIL = 'verified@example.com';
const ADMIN_EMAIL = 'admin@garryslist.org';
const POST_SLUG = 'published-test-post';
const POST_PATH = `/posts/${POST_SLUG}`;

test.describe.serial('Comment moderation', () => {
  const COMMENT_BODY = `E2E test comment ${Date.now()}`;

  test('member can post a comment', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto(POST_PATH);

    await page.locator('textarea[name="comment[body]"]').fill(COMMENT_BODY);
    await page.getByRole('button', { name: 'Post Comment' }).click();

    // Wait for page to reload or turbo update
    await expect(page.locator('text=' + COMMENT_BODY)).toBeVisible({ timeout: 5000 });
  });

  test('admin can hide a comment and sees Hidden badge with moderator info', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(POST_PATH);

    // Find the comment we just posted
    const commentEl = page.locator(`text=${COMMENT_BODY}`).locator('xpath=ancestor::div[contains(@id, "comment_")]').first();
    await expect(commentEl).toBeVisible({ timeout: 5000 });

    // Click Hide — accept the turbo_confirm dialog
    page.on('dialog', dialog => dialog.accept());
    await commentEl.getByRole('button', { name: 'Hide' }).click();

    // After turbo_stream replaces, should see Hidden badge
    await expect(commentEl.locator('text=Hidden').first()).toBeVisible({ timeout: 5000 });
    // Should show moderator name
    await expect(commentEl.locator('text=Admin User')).toBeVisible();
    // Unhide button should now be present
    await expect(commentEl.getByRole('button', { name: 'Unhide' })).toBeVisible();
  });

  test('author still sees own hidden comment without Hidden badge', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto(POST_PATH);

    // Author should still see their comment body
    await expect(page.locator(`text=${COMMENT_BODY}`)).toBeVisible({ timeout: 5000 });

    // But should NOT see the Hidden badge (only admins see that)
    const commentEl = page.locator(`text=${COMMENT_BODY}`).locator('xpath=ancestor::div[contains(@id, "comment_")]').first();
    await expect(commentEl.locator('span:has-text("Hidden")')).toHaveCount(0);
  });

  test('other user does not see the hidden comment', async ({ page }) => {
    // Visit as unauthenticated user
    await page.goto(POST_PATH);

    // The hidden comment should not be visible at all
    await expect(page.locator(`text=${COMMENT_BODY}`)).toHaveCount(0);
  });

  test('admin can unhide the comment', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(POST_PATH);

    const commentEl = page.locator(`text=${COMMENT_BODY}`).locator('xpath=ancestor::div[contains(@id, "comment_")]').first();
    await expect(commentEl).toBeVisible({ timeout: 5000 });

    await commentEl.getByRole('button', { name: 'Unhide' }).click();

    // After unhide, should see Hide button again (visible state)
    await expect(commentEl.getByRole('button', { name: 'Hide' })).toBeVisible({ timeout: 5000 });
    // Hidden badge should be gone
    await expect(commentEl.locator('span:has-text("Hidden")')).toHaveCount(0);
  });
});

test.describe.serial('Comment approval flow', () => {
  const PENDING_BODY = `Approval test ${Date.now()}`;

  test('admin enables comment approval for a user', async ({ page }) => {
    await signInAsAdmin(page);

    // Navigate to verified user's admin page via the users list
    await page.goto('/admin/users');
    // Find the row with "Verified User" and click its "View" link
    const row = page.locator('tr', { has: page.locator('text=Verified User') });
    await row.getByRole('link', { name: 'View' }).click();

    // Click "Require Comment Approval" button — accept confirm dialog
    page.on('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Require Comment Approval' }).click();

    // Should now see the warning banner
    await expect(page.locator('text=Comment approval required')).toBeVisible({ timeout: 5000 });
    // Button should now say "Remove Comment Approval"
    await expect(page.getByRole('button', { name: 'Remove Comment Approval' })).toBeVisible();
  });

  test('approval-required user posts comment and it becomes pending', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto(POST_PATH);

    await page.locator('textarea[name="comment[body]"]').fill(PENDING_BODY);
    await page.getByRole('button', { name: 'Post Comment' }).click();

    // Author sees their own comment (shadow moderation — they don't know it's pending)
    await expect(page.locator(`text=${PENDING_BODY}`)).toBeVisible({ timeout: 5000 });
  });

  test('other user cannot see the pending comment', async ({ page }) => {
    await page.goto(POST_PATH);
    await expect(page.locator(`text=${PENDING_BODY}`)).toHaveCount(0);
  });

  test('admin sees pending comment in moderation queue', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/admin/comments');

    // Scope to the comments table to avoid matching sidebar "Recent Comments" widget
    const table = page.getByRole('table');
    await expect(table.getByText(PENDING_BODY)).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('button', { name: 'Approve' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Hide' }).first()).toBeVisible();
  });

  test('admin sees Pending Approval badge on post page', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(POST_PATH);

    const commentEl = page.locator(`text=${PENDING_BODY}`).locator('xpath=ancestor::div[contains(@id, "comment_")]').first();
    await expect(commentEl.locator('text=Pending Approval')).toBeVisible({ timeout: 5000 });
    await expect(commentEl.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(commentEl.getByRole('button', { name: 'Reject' })).toBeVisible();
  });

  test('admin approves the pending comment', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(POST_PATH);

    const commentEl = page.locator(`text=${PENDING_BODY}`).locator('xpath=ancestor::div[contains(@id, "comment_")]').first();
    await commentEl.getByRole('button', { name: 'Approve' }).click();

    // After approval, should show Hide button (now visible)
    await expect(commentEl.getByRole('button', { name: 'Hide' })).toBeVisible({ timeout: 5000 });
    // Pending badge should be gone
    await expect(commentEl.locator('text=Pending Approval')).toHaveCount(0);
  });

  test('approved comment now visible to everyone', async ({ page }) => {
    await page.goto(POST_PATH);
    await expect(page.locator(`text=${PENDING_BODY}`)).toBeVisible({ timeout: 5000 });
  });

  test('admin removes comment approval requirement', async ({ page }) => {
    await signInAsAdmin(page);

    await page.goto('/admin/users');
    const row = page.locator('tr', { has: page.locator('text=Verified User') });
    await row.getByRole('link', { name: 'View' }).click();

    page.on('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Remove Comment Approval' }).click();

    // Banner should be gone, button should flip back
    await expect(page.getByRole('button', { name: 'Require Comment Approval' })).toBeVisible({ timeout: 5000 });
  });
});
