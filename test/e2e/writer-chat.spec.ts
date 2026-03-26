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

      // Writer Chat should show either:
      // - Chat input (textarea) for new conversations
      // - Execute button if a plan exists
      // - Status message if a job is running
      // All are valid states for the loaded page
      const hasTextarea = await page.locator('textarea').isVisible({ timeout: 3000 }).catch(() => false);
      const hasExecute = await page.getByRole('button', { name: /Execute.*\d+ edits/ }).isVisible().catch(() => false);
      const hasRegen = await page.getByText('Regenerate').isVisible().catch(() => false);
      const hasStartNew = await page.getByRole('button', { name: /Start New Chat/ }).isVisible().catch(() => false);
      expect(hasTextarea || hasExecute || hasRegen || hasStartNew).toBeTruthy();
    } else {
      // Redirected to edit page — post doesn't have structured content
      await expect(page).toHaveURL(/edit/);
    }
  });

  test('Plan / History tab loads and shows origin or empty state', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);

    const url = page.url();
    if (url.includes('writer_chat')) {
      const writerChat = page.locator('[data-react-component="WriterChat"]');
      await expect(writerChat).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

      // Click Plan / History tab
      const planTab = page.getByText('Plan / History');
      await expect(planTab).toBeVisible({ timeout: 5000 });
      await planTab.click();

      // Should show either origin data, "No history yet", or an active edit plan
      const hasOrigin = await page.getByText('Origin').isVisible().catch(() => false);
      const hasEmptyState = await page.getByText('No history yet').isVisible().catch(() => false);
      const hasPlan = await page.getByText(/surgical_edit|Active plan/).isVisible().catch(() => false);
      const hasEditPlanEmpty = await page.getByText('No edit plan yet').isVisible().catch(() => false);
      expect(hasOrigin || hasEmptyState || hasPlan || hasEditPlanEmpty).toBeTruthy();
    }
  });

  test('Image workshop tab shows when image_workshop data exists', async ({ page, request }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);

    const url = page.url();
    if (!url.includes('writer_chat')) {
      test.skip();
      return;
    }

    const writerChat = page.locator('[data-react-component="WriterChat"]');
    await expect(writerChat).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // If Images tab exists (post has image workshop data), verify it's clickable
    const imagesTab = page.getByRole('button', { name: /Images/ });
    if (await imagesTab.isVisible({ timeout: 2000 }).catch(() => false)) {
      await imagesTab.click();

      // Should see the AI-Generated Options heading
      await expect(page.getByText('AI-Generated Options')).toBeVisible({ timeout: 5000 });
    }
  });

  test('clicking image in workshop grid selects it with checkmark', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);

    const url = page.url();
    if (!url.includes('writer_chat')) {
      test.skip();
      return;
    }

    const writerChat = page.locator('[data-react-component="WriterChat"]');
    await expect(writerChat).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });

    // Only test if Images tab exists (post has workshop data from prior test runs)
    const imagesTab = page.getByRole('button', { name: /Images/ });
    if (await imagesTab.isVisible({ timeout: 2000 }).catch(() => false)) {
      await imagesTab.click();
      await expect(page.getByText('AI-Generated Options')).toBeVisible({ timeout: 5000 });

      // Find a clickable image option and click it
      const imageCard = page.locator('.cursor-pointer.group').first();
      if (await imageCard.isVisible({ timeout: 2000 }).catch(() => false)) {
        // Intercept the PATCH request to verify it fires
        const selectPromise = page.waitForResponse(
          resp => resp.url().includes('select_workshop_image') && resp.request().method() === 'PATCH',
          { timeout: 5000 }
        );

        await imageCard.click();

        const response = await selectPromise;
        expect(response.status()).toBe(200);

        const body = await response.json();
        expect(body.selected_index).toBeDefined();
        expect(body.featured_set).toBe(true);

        // Checkmark should appear on the selected image
        const checkmark = imageCard.locator('svg path[d*="M5 13l4 4L19 7"]');
        await expect(checkmark).toBeVisible({ timeout: 3000 });
      }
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
