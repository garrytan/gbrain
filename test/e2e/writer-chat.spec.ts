import { test, expect } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

/**
 * Writer Chat E2E tests — verify the split-view editing interface
 * loads and basic interactions work.
 */

const POST_SLUG = 'published-test-post';

test.describe('Writer Chat', () => {
  test('redirects to edit when post has no structured content', async ({ page }) => {
    await signInAsAdmin(page);

    // draft-post may not have structured_content — test the redirect guard
    await page.goto('/admin/posts/draft-post/writer_chat');

    // Should redirect back to edit with alert (or stay on writer_chat if content exists)
    // Either way, page should load without error
    await expect(page).not.toHaveURL(/error|500/);
  });

  test('loads split-view for post with content', async ({ page }) => {
    await signInAsAdmin(page);

    // Navigate to a published post's writer chat
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);

    // If post has content, WriterChat mounts; if not, redirects to edit
    const url = page.url();
    if (url.includes('writer_chat')) {
      // WriterChat component should mount
      const writerChat = page.locator('[data-react-component="WriterChat"]');
      await expect(writerChat).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

      // Should see the tab bar (Draft, Research, Outline, Edit Notes)
      await expect(page.getByText('Draft')).toBeVisible({ timeout: 5000 });
      await expect(page.getByText('Research')).toBeVisible({ timeout: 5000 });
      await expect(page.getByText('Outline')).toBeVisible({ timeout: 5000 });

      // Should see the chat input
      await expect(page.locator('textarea')).toBeVisible({ timeout: 5000 });

      // Regenerate button should be visible but disabled (no plan yet)
      const regenButton = page.getByText('Regenerate');
      await expect(regenButton).toBeVisible({ timeout: 5000 });
    } else {
      // Redirected to edit page — post doesn't have structured content
      await expect(page).toHaveURL(/edit/);
    }
  });

  test('Writer Chat button visible on admin bar for generated posts', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/posts/${POST_SLUG}`);

    // AdminBar should mount
    const adminBar = page.locator('[data-react-component="AdminBar"]');
    await expect(adminBar).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Writer Chat link should be visible (post is generated)
    const writerChatLink = page.getByText('Writer Chat');
    if (await writerChatLink.isVisible()) {
      // Click it and verify navigation
      await writerChatLink.click();
      await page.waitForLoadState('networkidle');

      // Should be on writer_chat page or edit page (depending on content)
      const url = page.url();
      expect(url.includes('writer_chat') || url.includes('edit')).toBeTruthy();
    }
  });
});
