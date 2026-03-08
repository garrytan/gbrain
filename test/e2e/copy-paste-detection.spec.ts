import { test, expect } from '@playwright/test';
import { signUpAndNavigateToEssays } from './helpers/membership';

const COPY_PASTE_MESSAGE = "I know this is a long form, but everything about this site relies on knowing more about you so we can give you information that you actually care about. Don't just paste the answers. Write what is true for you.";

// Original essay answers that should NOT trigger the copy-paste detector
const ORIGINAL_ESSAYS = {
  grew_up: 'I was born and raised in Oakland, California. My parents worked in healthcare and taught me the importance of community service and giving back to the neighborhood.',
  civic_anger_story: 'When our local community center was shut down to make way for a luxury condo development, I organized a petition with my neighbors to save the space that hosted after-school programs.',
  most_broken: 'The public transit system in the East Bay is unreliable and underfunded. Buses come late or not at all, forcing people with no car to miss work and appointments regularly.',
  influential_leader: 'Scott Wiener opened my eyes to how state-level housing policy can override local NIMBYism. His work on SB 35 showed me that real legislative change is possible when leaders push hard.',
};

/**
 * Simulate pasting text into a textarea by dispatching a synthetic paste event.
 * Works cross-platform (macOS + Linux CI) — doesn't rely on system clipboard or Meta/Ctrl+V.
 */
async function clipboardPaste(page: typeof test extends (...args: any) => any ? never : import('@playwright/test').Page, selector: string, text: string) {
  await page.locator(selector).focus();
  await page.evaluate(({ sel, txt }) => {
    const el = document.querySelector(sel) as HTMLTextAreaElement;
    // Set the value first (simulates what the browser does on a real paste)
    el.value = txt;
    // Dispatch paste event with clipboardData (triggers our Stimulus handler)
    const dt = new DataTransfer();
    dt.setData('text/plain', txt);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
    // Dispatch input event (triggers debounced evaluation)
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, { sel: selector, txt: text });
  // Wait for paste handler's setTimeout(0) to complete
  await page.waitForTimeout(100);
}

test.describe('Copy-paste detection', () => {
  test('blocks full paste of example answer', async ({ page, request }) => {
    await signUpAndNavigateToEssays(page, request);

    // Read the example text from the DOM (rendered from Membership::EXAMPLE_ANSWERS)
    const exampleText = await page.locator('[data-evaluatable-step="grew_up"]').getAttribute('data-example-text');
    expect(exampleText).toBeTruthy();

    // Paste the example answer using real clipboard
    await clipboardPaste(page, 'textarea[name="membership[grew_up]"]', exampleText!);

    // Assert: snarky message appears in the feedback element
    const feedback = page.locator('[data-evaluatable-step="grew_up"] .step-feedback');
    await expect(feedback).toContainText(COPY_PASTE_MESSAGE, { timeout: 5000 });
    await expect(feedback).toBeVisible();

    // Assert: Continue button is blocked
    const continueBtn = page.getByRole('button', { name: 'Continue' });
    await expect(continueBtn).toHaveClass(/btn-blocked/);
  });

  test('recovers when user clears and writes original text', async ({ page, request }) => {
    await signUpAndNavigateToEssays(page, request);

    // Paste example answer to trigger the block
    const exampleText = await page.locator('[data-evaluatable-step="grew_up"]').getAttribute('data-example-text');
    await clipboardPaste(page, 'textarea[name="membership[grew_up]"]', exampleText!);

    // Wait for block message
    const feedback = page.locator('[data-evaluatable-step="grew_up"] .step-feedback');
    await expect(feedback).toContainText(COPY_PASTE_MESSAGE, { timeout: 5000 });

    // Clear and write original text
    const textarea = page.locator('textarea[name="membership[grew_up]"]');
    await textarea.clear();
    await textarea.fill(ORIGINAL_ESSAYS.grew_up);

    // Wait for debounced evaluation to fire and feedback to change
    // The copy-paste check passes, then server eval fail-opens → pass
    await expect(feedback).not.toContainText(COPY_PASTE_MESSAGE, { timeout: 10000 });

    // Fill remaining essays with original content so we can check Continue state
    await page.locator('textarea[name="membership[civic_anger_story]"]').fill(ORIGINAL_ESSAYS.civic_anger_story);
    await page.locator('textarea[name="membership[most_broken]"]').fill(ORIGINAL_ESSAYS.most_broken);
    await page.locator('textarea[name="membership[influential_leader]"]').fill(ORIGINAL_ESSAYS.influential_leader);

    // Wait for all evaluations to complete (debounce + server roundtrip)
    // Continue should eventually unblock
    const continueBtn = page.getByRole('button', { name: 'Continue' });
    await expect(continueBtn).not.toHaveClass(/btn-blocked/, { timeout: 15000 });
  });

  test('per-essay isolation — copied essay blocks, originals do not', async ({ page, request }) => {
    await signUpAndNavigateToEssays(page, request);

    // Fill 3 essays with original text (using fill, which triggers debounced eval)
    await page.locator('textarea[name="membership[grew_up]"]').fill(ORIGINAL_ESSAYS.grew_up);
    await page.locator('textarea[name="membership[civic_anger_story]"]').fill(ORIGINAL_ESSAYS.civic_anger_story);
    await page.locator('textarea[name="membership[most_broken]"]').fill(ORIGINAL_ESSAYS.most_broken);

    // Paste example answer into the 4th essay using real clipboard
    const exampleText = await page.locator('[data-evaluatable-step="influential_leader"]').getAttribute('data-example-text');
    await clipboardPaste(page, 'textarea[name="membership[influential_leader]"]', exampleText!);

    // Assert: influential_leader shows copy-paste block
    const blockedFeedback = page.locator('[data-evaluatable-step="influential_leader"] .step-feedback');
    await expect(blockedFeedback).toContainText(COPY_PASTE_MESSAGE, { timeout: 5000 });

    // Wait for the original essays to get evaluated (debounce + server fail-open)
    // They should show pass feedback (green checkmark), not the copy-paste message
    for (const essay of ['grew_up', 'civic_anger_story', 'most_broken']) {
      const fb = page.locator(`[data-evaluatable-step="${essay}"] .step-feedback`);
      // Should eventually show pass (green) feedback — not the copy-paste message
      await expect(fb).not.toContainText(COPY_PASTE_MESSAGE, { timeout: 10000 });
    }

    // Continue should still be blocked because one essay is blocked
    const continueBtn = page.getByRole('button', { name: 'Continue' });
    await expect(continueBtn).toHaveClass(/btn-blocked/);
  });
});
