import { test, expect, type Page, type Route } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';

/**
 * Writer Chat Plan Execution E2E tests.
 *
 * Tests the Execute flow: clicking Execute → loading state → completion.
 * Uses a fixture conversation with a pre-built edit plan
 * (e2e_writer_chat_with_plan) so we don't need real LLM calls.
 *
 * The PostWriterJob is intercepted at the generation_status polling level
 * to simulate job progression without actual Opus API calls.
 */

const POST_SLUG = 'published-test-post';

async function waitForWriterChat(page: Page) {
  const writerChat = page.locator('[data-react-component="WriterChat"]');
  await expect(writerChat).toHaveAttribute('data-react-mounted', 'true', { timeout: 10000 });
}

test.describe('Writer Chat Plan Execution', () => {
  test('shows edit plan with revise type edits and Execute button', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);
    await waitForWriterChat(page);

    // The fixture conversation has a 4-edit plan — Execute button should be visible
    const executeButton = page.getByRole('button', { name: /Execute.*\d+ edits/ });
    await expect(executeButton).toBeVisible({ timeout: 5000 });
    await expect(executeButton).toBeEnabled();

    // Plan / History tab should show badge with edit count
    const planTab = page.getByRole('button', { name: /Plan.*History/ });
    await expect(planTab).toBeVisible({ timeout: 5000 });
    await expect(planTab).toContainText('4');
  });

  test('plan view renders revise type edits with editorial notes', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);
    await waitForWriterChat(page);

    // Click Plan / History tab to see the edit plan details
    const planTab = page.getByRole('button', { name: /Plan.*History/ });
    await planTab.click();

    // Should show 4 revise-type edits — the editorial_notes are displayed
    await expect(page.getByText(/850,000 residents/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Jane M\. Smith/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Three decades/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Published Test Article/)).toBeVisible({ timeout: 5000 });

    // Each edit card should show "Revise" type label and "Pending" status
    // The EditNoteCard renders: "N. Revise" in the header
    await expect(page.getByText('1. Revise')).toBeVisible();
    await expect(page.getByText('2. Revise')).toBeVisible();
    await expect(page.getByText('3. Revise')).toBeVisible();
    await expect(page.getByText('4. Revise')).toBeVisible();
  });

  test('Execute transitions to loading state, not Start New Chat', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);
    await waitForWriterChat(page);

    const executeButton = page.getByRole('button', { name: /Execute.*\d+ edits/ });
    await expect(executeButton).toBeVisible({ timeout: 5000 });
    await expect(executeButton).toBeEnabled();

    // Intercept the execute POST to prevent actual DB state changes
    await page.route('**/execute_writer_plan**', async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'executing', edits: 4 }),
      });
    });

    // Intercept polling to simulate step progression then completion
    let pollCount = 0;
    await page.route('**/generation_status**', async (route: Route) => {
      pollCount++;
      if (pollCount <= 3) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: `writer_step_${Math.min(pollCount, 4)}_of_4`,
            async_job_type: 'writer_edit',
            async_job_started_at: new Date().toISOString(),
          }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'generated',
            async_job_type: null,
            async_job_started_at: null,
          }),
        });
      }
    });

    // Click Execute
    await executeButton.click();

    // CRITICAL: Should show "Executing..." loading state, NOT "Start New Chat"
    // This was the production bug on post 1340
    const executingButton = page.getByRole('button', { name: /Executing/ });
    await expect(executingButton).toBeVisible({ timeout: 5000 });
    await expect(executingButton).toBeDisabled();

    // "Start New Chat" should NOT be visible during execution
    const startNewChat = page.getByRole('button', { name: /Start New Chat/ });
    await expect(startNewChat).not.toBeVisible();

    // After polling detects completion (status: 'generated'), the page reloads
    // to refresh versions, post body, and plan state
    await page.waitForURL('**/writer_chat**', { timeout: 15000, waitUntil: 'load' });
  });

  test('shows step progress during execution', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);
    await waitForWriterChat(page);

    const executeButton = page.getByRole('button', { name: /Execute.*\d+ edits/ });
    await expect(executeButton).toBeVisible({ timeout: 5000 });

    // Intercept the execute POST
    await page.route('**/execute_writer_plan**', async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'executing', edits: 4 }),
      });
    });

    // Return step progress info from generation_status polling
    // Hold at step 2 so we can assert the progress banner is visible
    await page.route('**/generation_status**', async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'writer_step_2_of_4',
          async_job_type: 'writer_edit',
          async_job_started_at: new Date().toISOString(),
          step: { number: 2, total: 4, label: 'Applying edit 2 of 4' },
        }),
      });
    });

    await executeButton.click();

    // Progress banner should show step info: "Step 2/4: Applying edit 2 of 4"
    await expect(page.getByText(/Step 2\/4/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Applying edit 2 of 4/)).toBeVisible({ timeout: 5000 });
  });

  test('page URL stays on writer_chat during execution', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${POST_SLUG}/writer_chat`);
    await waitForWriterChat(page);

    const executeButton = page.getByRole('button', { name: /Execute.*\d+ edits/ });
    await expect(executeButton).toBeVisible({ timeout: 5000 });

    await page.route('**/execute_writer_plan**', async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'executing', edits: 4 }),
      });
    });

    let pollCount = 0;
    await page.route('**/generation_status**', async (route: Route) => {
      pollCount++;
      if (pollCount <= 2) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: `writer_step_${pollCount}_of_4`,
            async_job_type: 'writer_edit',
            async_job_started_at: new Date().toISOString(),
            step: { number: pollCount, total: 4, label: `Applying edit ${pollCount} of 4` },
          }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'generated', async_job_type: null, async_job_started_at: null }),
        });
      }
    });

    await executeButton.click();

    // Wait for execution to complete — page reloads on completion
    await page.waitForURL('**/writer_chat**', { timeout: 15000, waitUntil: 'load' });

    // URL should still be on writer_chat — no redirect during execution
    expect(page.url()).toContain('/writer_chat');
  });
});
