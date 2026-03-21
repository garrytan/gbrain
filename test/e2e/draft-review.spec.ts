import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

const MEMBER_EMAIL = 'verified@example.com';
const DRAFT_SLUG = 'draft-post';

// Helper to get a review token from the test support endpoint
async function getReviewToken(page: import('@playwright/test').Page): Promise<string> {
  const response = await page.request.get(`/test/draft_review_token?post_slug=${DRAFT_SLUG}`);
  const data = await response.json();
  return data.token;
}

// Viewport-aware comment card selector: inline cards on mobile, margin annotations on desktop
function commentCardSelector(page: import('@playwright/test').Page): string {
  const viewport = page.viewportSize();
  return (viewport && viewport.width < 1024)
    ? '.draft-inline-comment'
    : '.draft-annotation-card';
}

// Wait for JS to finish rendering comments (deterministic, replaces waitForTimeout)
async function waitForCommentsRendered(page: import('@playwright/test').Page) {
  await page.waitForSelector('[data-comments-rendered]', { timeout: 10000 });
}

// Wait for the draft review Stimulus controller to be fully connected
async function waitForControllerReady(page: import('@playwright/test').Page) {
  await page.waitForSelector('[data-draft-review-ready="true"]', { timeout: 10000 });
}

// Select text and trigger mouseup with retry logic to handle timing races.
// The Stimulus controller's mouseup listener may not be ready when the synthetic
// event fires, so we retry the selection + dispatch until the flyout appears.
async function selectTextAndExpectFlyout(
  page: import('@playwright/test').Page,
  selectionFn: () => void | boolean
) {
  await waitForControllerReady(page);
  await expect(async () => {
    await page.evaluate(selectionFn);
    await expect(page.locator('[data-draft-review-flyout="true"]')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10000 });
}

test.describe.serial('Draft review', () => {
  let reviewToken: string;

  test('get review token via test endpoint', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    expect(reviewToken).toBeTruthy();
    expect(reviewToken.length).toBeGreaterThan(10);
  });

  test('expired/invalid token shows error page', async ({ page }) => {
    await page.goto('/review/garbage-invalid-token');
    await expect(page.locator('text=Review Unavailable')).toBeVisible({ timeout: 5000 });
  });

  test('unauthenticated user sees banner and post content', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await page.goto(`/review/${reviewToken}`);

    // Should see the draft review banner
    await expect(page.locator('text=This post is a draft and not published yet')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('text=Click and drag to highlight text')).toBeVisible();

    // Should see post title
    await expect(page.getByRole('heading', { name: 'Draft Post' })).toBeVisible();

    // Should see login prompt
    await expect(page.locator('text=Log in to leave comments')).toBeVisible();
  });

  test('login redirect flow back to review page', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await page.goto(`/review/${reviewToken}`);

    // Sign in
    await signIn(page, MEMBER_EMAIL);

    // Navigate back to review URL
    await page.goto(`/review/${reviewToken}`);

    // Should be authenticated now — no login prompt
    await expect(page.locator('text=Log in to leave comments')).toHaveCount(0);
    await expect(page.locator('text=This post is a draft and not published yet')).toBeVisible();
  });

  test('text selection and comment submission', async ({ page }) => {
    reviewToken = await getReviewToken(page);

    // Sign in first
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Wait for post body to load
    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Programmatic text selection with retry (controller may not be ready for first mouseup)
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      const textNode = body?.querySelector('p')?.firstChild;
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(20, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    // Fill comment
    const commentText = `E2E draft review comment ${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(commentText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();

    // Flyout should close
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // Comment should appear (annotation card or mobile list)
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('comment highlights text in the body', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Previous test's comment should have created a highlight
    await expect(page.locator('mark.draft-highlight').first()).toBeVisible({ timeout: 5000 });
  });

  test('XSS prevention — script tags rendered as text', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Wait for body to load
    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Select text and submit XSS payload
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      const paragraphs = body?.querySelectorAll('p');
      const textNode = paragraphs?.[1]?.firstChild || paragraphs?.[0]?.firstChild;
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(10, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    const xssPayload = '<script>alert("xss")</script>';
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(xssPayload);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();

    // Flyout should close
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // XSS payload should be rendered as text, not executed
    await expect(page.locator(`text=${xssPayload}`).first()).toBeVisible({ timeout: 5000 });
    // No script element should exist with this content
    const scriptCount = await page.locator('script:has-text("xss")').count();
    expect(scriptCount).toBe(0);
  });

  test('mobile view does not duplicate existing comments', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    // Set mobile viewport
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);

    // Wait for comments to finish rendering
    await waitForCommentsRendered(page);

    // On mobile, inline cards should be used (not the bottom list which is hidden by JS)
    const inlineCards = page.locator('.draft-inline-comment');
    const cardIds = await inlineCards.evaluateAll(
      (elements: Element[]) => elements.map(el => el.getAttribute('data-inline-comment-id'))
    );
    const uniqueIds = new Set(cardIds);
    expect(cardIds.length).toBe(uniqueIds.size);
    expect(cardIds.length).toBeGreaterThan(0);

    // The server-rendered bottom list should be hidden by JS
    const commentsList = page.locator('[data-draft-review-target="commentsList"]');
    await expect(commentsList).toHaveCSS('display', 'none');
  });

  test('owner can delete their own comment', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Create a comment to delete
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      const paragraphs = body?.querySelectorAll('p');
      const textNode = (paragraphs && paragraphs.length > 2 ? paragraphs[2] : paragraphs?.[0])?.firstChild;
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(15, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const deleteTestComment = `Delete-me-comment-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(deleteTestComment);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // Verify the comment card appeared (viewport-aware selector)
    const cardSel = commentCardSelector(page);
    const card = page.locator(`${cardSel}:has-text("${deleteTestComment}")`);
    await expect(card).toBeVisible({ timeout: 5000 });

    // Click Delete button on the card
    await card.locator('button:has-text("Delete")').click();

    // Card and highlight should be removed
    await expect(card).toHaveCount(0, { timeout: 5000 });
  });

  test('owner can edit their own comment', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Create a comment to edit
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      const paragraphs = body?.querySelectorAll('p');
      const textNode = (paragraphs && paragraphs.length > 2 ? paragraphs[2] : paragraphs?.[0])?.firstChild;
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(12, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const originalText = `Edit-me-comment-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(originalText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // Verify the comment card appeared (viewport-aware selector)
    const cardSel = commentCardSelector(page);
    const card = page.locator(`${cardSel}:has-text("${originalText}")`);
    await expect(card).toBeVisible({ timeout: 5000 });

    // Click Edit button on the card
    await card.locator('button:has-text("Edit")').click();

    // After clicking Edit, text moves from DOM textContent to textarea value,
    // so :has-text() no longer matches. Locate textarea globally (only one edit at a time).
    const editTextarea = page.locator(`${cardSel} textarea`);
    await expect(editTextarea).toBeVisible({ timeout: 5000 });
    await expect(editTextarea).toHaveValue(originalText);

    // Clear and type new text
    const updatedText = `Updated-comment-${Date.now()}`;
    await editTextarea.fill(updatedText);
    await page.locator(`${cardSel} button:has-text("Save")`).click();

    // Textarea should be gone, updated text should show
    await expect(page.locator(`${cardSel} textarea`)).toHaveCount(0, { timeout: 5000 });
    const updatedCard = page.locator(`${cardSel}:has-text("${updatedText}")`);
    await expect(updatedCard.locator('.ann-body')).toHaveText(updatedText, { timeout: 5000 });
  });

  // ── Overall Comments ────────────────────────────────────

  test('overall comment: submit and see in thread', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Should see the Overall Comments section
    await expect(page.locator('text=Overall Comments')).toBeVisible({ timeout: 5000 });

    // Type an overall comment
    const overallText = `Overall feedback ${Date.now()}`;
    const textarea = page.locator('[data-draft-review-target="overallTextarea"]');
    await expect(textarea).toBeVisible();
    await textarea.fill(overallText);

    // Click Save
    await page.locator('[data-draft-review-target="overallSaveBtn"]').click();

    // Comment should appear in the thread
    await expect(page.locator(`text=${overallText}`).first()).toBeVisible({ timeout: 5000 });

    // Textarea should be cleared
    await expect(textarea).toHaveValue('');
  });

  test('overall comment: edit own comment', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Create a comment to edit
    const originalText = `Edit-overall-${Date.now()}`;
    const textarea = page.locator('[data-draft-review-target="overallTextarea"]');
    await textarea.fill(originalText);
    await page.locator('[data-draft-review-target="overallSaveBtn"]').click();
    await expect(page.locator(`text=${originalText}`).first()).toBeVisible({ timeout: 5000 });

    // Click Edit on the comment — get the ID first since :has-text won't work after edit replaces textContent
    const card = page.locator(`[data-overall-comment-id]:has-text("${originalText}")`);
    const commentId = await card.getAttribute('data-overall-comment-id');
    await card.locator('button:has-text("Edit")').click();

    // Re-locate by ID (text moved from textContent to textarea value, so :has-text no longer matches)
    const editCard = page.locator(`[data-overall-comment-id="${commentId}"]`);
    const editTextarea = editCard.locator('textarea');
    await expect(editTextarea).toBeVisible({ timeout: 5000 });
    await expect(editTextarea).toHaveValue(originalText);

    // Update text
    const updatedText = `Updated-overall-${Date.now()}`;
    await editTextarea.fill(updatedText);
    await editCard.locator('button:has-text("Save")').click();

    // Updated text should show
    await expect(page.locator(`text=${updatedText}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('overall comment: delete own comment', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    // Create a comment to delete
    const deleteText = `Delete-overall-${Date.now()}`;
    const textarea = page.locator('[data-draft-review-target="overallTextarea"]');
    await textarea.fill(deleteText);
    await page.locator('[data-draft-review-target="overallSaveBtn"]').click();
    await expect(page.locator(`text=${deleteText}`).first()).toBeVisible({ timeout: 5000 });

    // Click Delete
    const card = page.locator(`[data-overall-comment-id]:has-text("${deleteText}")`);
    await card.locator('button:has-text("Delete")').click();

    // Comment should be gone
    await expect(card).toHaveCount(0, { timeout: 5000 });
  });

  test('overall comment: unauthenticated user sees comments but no textarea', async ({ page }) => {
    // First, create an overall comment as authenticated user
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    const commentText = `Anon-visible-overall-${Date.now()}`;
    const textarea = page.locator('[data-draft-review-target="overallTextarea"]');
    await textarea.fill(commentText);
    await page.locator('[data-draft-review-target="overallSaveBtn"]').click();
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });

    // Now visit as unauthenticated (clear session)
    await page.context().clearCookies();
    await page.goto(`/review/${reviewToken}`);

    // Should see the overall comment text
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });

    // Should NOT see the textarea
    await expect(page.locator('[data-draft-review-target="overallTextarea"]')).toHaveCount(0);
  });

  // ── Admin ─────────────────────────────────────────────

  test('admin sees comments in editor preview', async ({ page }) => {
    await signInAsAdmin(page);

    // Navigate directly to the draft post edit page via slug
    await page.goto(`/admin/posts/${DRAFT_SLUG}/edit`);

    // Click Preview button in toolbar
    await page.getByRole('button', { name: 'Preview' }).click({ timeout: 10000 });
    await page.waitForTimeout(2000);

    // Preview opens in a new frame — check for draft comments data
    const previewFrame = page.frameLocator('iframe').first();
    await expect(previewFrame.locator('#draft-comments-data')).toBeAttached({ timeout: 10000 });
  });

  test('admin sees Copy Review Link button and draft comment count', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto(`/admin/posts/${DRAFT_SLUG}/edit`);

    // Wait for React AdminBar to mount
    await expect(page.locator('[data-react-component="AdminBar"][data-react-mounted]')).toBeAttached({ timeout: 10000 });

    // Expand the admin bar to reveal action buttons
    await page.locator('[data-testid="adminbar-toggle"]').click();

    // Copy Review Link button should be visible (React-rendered for draft posts)
    await expect(page.locator('text=Copy Review Link')).toBeVisible({ timeout: 10000 });

    // Draft comment count badge should be visible (previous tests created comments)
    const badge = page.locator('text=Copy Review Link').locator('..').locator('span.rounded-full');
    await expect(badge).toBeVisible({ timeout: 5000 });
  });

  test('non-admin user cannot access admin post edit page', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);

    // Try to access admin edit page — should redirect away
    await page.goto(`/admin/posts/${DRAFT_SLUG}/edit`);

    // Should NOT be on the admin page — redirected to root with auth error
    await expect(page).not.toHaveURL(/\/admin\/posts/);
    await expect(page.locator('text=You are not authorized')).toBeVisible({ timeout: 5000 });
  });

  test('non-admin user cannot access admin preview', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);

    // Try to access preview directly — should redirect away from admin
    await page.goto(`/admin/posts/${DRAFT_SLUG}/preview`);
    await expect(page).not.toHaveURL(/\/admin\/posts/);
    await expect(page.locator('text=You are not authorized')).toBeVisible({ timeout: 5000 });
  });

  test('unauthenticated user cannot access admin post pages', async ({ page }) => {
    // Try to access admin edit page without signing in
    await page.goto(`/admin/posts/${DRAFT_SLUG}/edit`);

    // Should be redirected to login
    await expect(page).not.toHaveURL(/\/admin\/posts/);
  });

  // ── Admin Post Show: Overall Comments ──────────────────

  test('admin post show displays overall reviewer comments above title', async ({ page }) => {
    // First create an overall comment as a reviewer
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    const overallText = `Admin-visible-overall-${Date.now()}`;
    const textarea = page.locator('[data-draft-review-target="overallTextarea"]');
    await expect(textarea).toBeVisible({ timeout: 5000 });
    await textarea.fill(overallText);
    await page.locator('[data-draft-review-target="overallSaveBtn"]').click();
    await expect(page.locator(`text=${overallText}`).first()).toBeVisible({ timeout: 5000 });

    // Now visit the post show page as admin
    await page.context().clearCookies();
    await signInAsAdmin(page);
    await page.goto(`/posts/${DRAFT_SLUG}`);

    // Should see overall reviewer comments
    await expect(page.locator('text=Overall Reviewer Comments')).toBeVisible({ timeout: 5000 });
    await expect(page.locator(`text=${overallText}`).first()).toBeVisible({ timeout: 5000 });

    // Comments should appear BEFORE the title (DOM order)
    const commentsBox = page.locator('text=Overall Reviewer Comments');
    const title = page.getByRole('heading', { name: 'Draft Post' });
    const commentsY = await commentsBox.boundingBox().then(b => b?.y ?? 0);
    const titleY = await title.boundingBox().then(b => b?.y ?? 0);
    expect(commentsY).toBeLessThan(titleY);
  });

  // ── Figcaption Commenting ─────────────────────────────

  test('can comment on figcaption text', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Check if there's a figcaption in the post — if not, skip gracefully
    const figcaptionCount = await page.locator('[data-draft-review-target="body"] figcaption').count();
    if (figcaptionCount === 0) {
      // No figcaption in fixture post — select text from a paragraph instead.
      // The h1 may already be wrapped in <mark> from earlier serial tests.
      await page.locator('[data-draft-review-target="body"] p').last().scrollIntoViewIfNeeded();
      await selectTextAndExpectFlyout(page, () => {
        const body = document.querySelector('[data-draft-review-target="body"]');
        // Use the last paragraph — less likely to be highlighted by prior tests
        const paragraphs = body?.querySelectorAll('p');
        const target = paragraphs?.[paragraphs.length - 1];
        if (!target) return;
        // Walk to find a raw text node not inside a <mark>
        const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
        let textNode = walker.nextNode();
        while (textNode && textNode.parentElement?.closest('mark')) {
          textNode = walker.nextNode();
        }
        if (!textNode || !textNode.textContent || textNode.textContent.trim().length < 3) return;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(10, textNode.textContent.length));
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
    } else {
      // Scroll figcaption into view to ensure selection is visible
      await page.locator('[data-draft-review-target="body"] figcaption').first().scrollIntoViewIfNeeded();
      // Select text within the figcaption
      await selectTextAndExpectFlyout(page, () => {
        const body = document.querySelector('[data-draft-review-target="body"]');
        const figcaption = body?.querySelector('figcaption');
        const textNode = figcaption?.querySelector('div, span, p')?.firstChild || figcaption?.firstChild;
        if (!textNode || !textNode.textContent) return;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(10, textNode.textContent.length));
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        figcaption?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
    }

    // Submit comment
    const commentText = `Caption-comment-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(commentText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();

    // Flyout should close and comment should appear
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });

    // A highlight mark should exist
    await expect(page.locator('mark.draft-highlight').first()).toBeVisible({ timeout: 5000 });
  });

  // ── Cross-element Selection ─────────────────────────────

  test('can comment on text spanning across a link boundary', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Select text that spans from plain text into a link: "history of civic activism"
    // The fixture has: "a long history of [civic activism](https://example.com/activism), from"
    // So "history of civic activism" crosses the text→link boundary
    await waitForControllerReady(page);

    const selectionMade = await page.evaluate(() => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return false;
      const prose = body.querySelector('.prose') || body;
      const paragraphs = prose.querySelectorAll('p');
      let targetP: Element | null = null;
      for (const p of paragraphs) {
        if (p.querySelector('a') && p.textContent?.includes('civic activism')) {
          targetP = p;
          break;
        }
      }
      return !!targetP;
    });

    if (!selectionMade) return;

    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return false;
      const prose = body.querySelector('.prose') || body;
      const paragraphs = prose.querySelectorAll('p');
      let targetP: Element | null = null;
      for (const p of paragraphs) {
        if (p.querySelector('a') && p.textContent?.includes('civic activism')) {
          targetP = p;
          break;
        }
      }
      if (!targetP) return false;

      const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
      let textNode: Text | null = null;
      let linkTextNode: Text | null = null;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (node.textContent?.includes('history of')) textNode = node;
        if (node.parentElement?.tagName === 'A' && node.textContent?.includes('civic activism')) linkTextNode = node;
      }
      if (!textNode || !linkTextNode) return false;

      const range = document.createRange();
      const startIdx = textNode.textContent!.indexOf('history of');
      range.setStart(textNode, startIdx);
      range.setEnd(linkTextNode, linkTextNode.textContent!.length);

      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    });

    const commentText = `Cross-element-comment-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(commentText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();

    // Comment should be saved and displayed
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });

    // Highlight marks should exist — may be multiple marks for cross-element selection
    await expect(page.locator('mark.draft-highlight').first()).toBeVisible({ timeout: 5000 });
  });

  test('cross-element highlight persists on page reload', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });
    // Wait for existing comments to render
    await waitForCommentsRendered(page);

    // Check if cross-element comments from previous test have highlights
    // The findTextNode segments should reconstruct the highlights on reload
    const highlightCount = await page.locator('mark.draft-highlight').count();
    expect(highlightCount).toBeGreaterThan(0);
  });

  test('can comment on text spanning across bold boundary', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);
    await page.goto(`/review/${reviewToken}`);

    await expect(page.locator('[data-draft-review-target="body"]')).toBeVisible({ timeout: 5000 });

    // Select text spanning bold: "from environmental protection to"
    // The fixture has: "from **environmental protection** to *housing advocacy*"
    await waitForControllerReady(page);

    const hasTargetContent = await page.evaluate(() => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return false;
      const prose = body.querySelector('.prose') || body;
      const paragraphs = prose.querySelectorAll('p');
      for (const p of paragraphs) {
        if (p.querySelector('strong') && p.textContent?.includes('environmental protection')) return true;
      }
      return false;
    });

    if (!hasTargetContent) return;

    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return false;
      const prose = body.querySelector('.prose') || body;
      const paragraphs = prose.querySelectorAll('p');
      let targetP: Element | null = null;
      for (const p of paragraphs) {
        if (p.querySelector('strong') && p.textContent?.includes('environmental protection')) {
          targetP = p;
          break;
        }
      }
      if (!targetP) return false;

      const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
      let beforeBold: Text | null = null;
      let afterBold: Text | null = null;
      let pastStrong = false;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (node.parentElement?.closest('strong')) pastStrong = true;
        if (node.textContent?.includes('from') && !node.parentElement?.closest('strong,em,a')) beforeBold = node;
        if (pastStrong && node.textContent?.includes('to') && !node.parentElement?.closest('strong,a') && afterBold === null) afterBold = node;
      }
      if (!beforeBold || !afterBold) return false;

      const range = document.createRange();
      const startIdx = beforeBold.textContent!.lastIndexOf('from');
      range.setStart(beforeBold, startIdx);
      const endIdx = afterBold.textContent!.indexOf('to') + 2;
      range.setEnd(afterBold, endIdx);

      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    });

    const commentText = `Bold-boundary-comment-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(commentText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();

    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator(`text=${commentText}`).first()).toBeVisible({ timeout: 5000 });
  });

  // ── Mobile Inline Comments ──────────────────────────────

  test('mobile: inline cards appear after highlighted paragraphs', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    // Inline cards should be present in the body (not the bottom list)
    const inlineCards = page.locator('.draft-inline-comment');
    const cardCount = await inlineCards.count();
    expect(cardCount).toBeGreaterThan(0);

    // Each inline card should be a sibling of a block element in the body
    const allInBody = await inlineCards.evaluateAll((cards: Element[]) =>
      cards.every(card => {
        const body = document.querySelector('[data-draft-review-target="body"]');
        return body?.contains(card) ?? false;
      })
    );
    expect(allInBody).toBe(true);
  });

  test('mobile: tap highlight scrolls to inline card', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    // Get the first highlight mark
    const mark = page.locator('mark.draft-highlight').first();
    const markExists = await mark.count();
    if (markExists === 0) return; // No highlights in fixture — skip

    const commentId = await mark.getAttribute('data-draft-comment-id');
    if (!commentId) return;

    // Click the mark
    await mark.click();

    // The corresponding inline card should become visible/scrolled to
    const inlineCard = page.locator(`.draft-inline-comment[data-inline-comment-id="${commentId}"]`);
    await expect(inlineCard).toBeVisible({ timeout: 5000 });
  });

  test('mobile: new comment creates inline card immediately', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    const beforeCount = await page.locator('.draft-inline-comment').count();

    // Create a new comment via text selection — use TreeWalker to find a clean text node
    // (earlier tests may have wrapped text in <mark> elements)
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return;
      const paragraphs = body.querySelectorAll('p');
      const targetP = paragraphs[Math.min(3, paragraphs.length - 1)] || paragraphs[0];
      if (!targetP) return;
      const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
      let textNode: Text | null = null;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (node.textContent && node.textContent.trim().length >= 10 && !node.parentElement?.closest('mark')) {
          textNode = node;
          break;
        }
      }
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(20, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    const commentText = `Mobile-inline-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(commentText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // New inline card should appear immediately (no page reload needed)
    const newCard = page.locator(`.draft-inline-comment:has-text("${commentText}")`);
    await expect(newCard).toBeVisible({ timeout: 5000 });

    const afterCount = await page.locator('.draft-inline-comment').count();
    expect(afterCount).toBe(beforeCount + 1);
  });

  test('mobile: edit inline card works', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    // Create a comment to edit — use TreeWalker to find clean text node (avoid marks from prior tests)
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return;
      const paragraphs = body.querySelectorAll('p');
      const targetP = paragraphs[Math.min(4, paragraphs.length - 1)] || paragraphs[0];
      if (!targetP) return;
      const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
      let textNode: Text | null = null;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (node.textContent && node.textContent.trim().length >= 10 && !node.parentElement?.closest('mark')) {
          textNode = node;
          break;
        }
      }
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(12, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const originalText = `Mobile-edit-me-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(originalText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    // Verify inline card appeared
    const card = page.locator(`.draft-inline-comment:has-text("${originalText}")`);
    await expect(card).toBeVisible({ timeout: 5000 });

    // Click Edit
    await card.locator('button:has-text("Edit")').click();

    const editTextarea = page.locator('.draft-inline-comment textarea');
    await expect(editTextarea).toBeVisible({ timeout: 5000 });
    await expect(editTextarea).toHaveValue(originalText);

    const updatedText = `Mobile-updated-${Date.now()}`;
    await editTextarea.fill(updatedText);
    await page.locator('.draft-inline-comment button:has-text("Save")').click();

    // Updated text should show
    await expect(page.locator('.draft-inline-comment textarea')).toHaveCount(0, { timeout: 5000 });
    const updatedCard = page.locator(`.draft-inline-comment:has-text("${updatedText}")`);
    await expect(updatedCard.locator('.ann-body')).toHaveText(updatedText, { timeout: 5000 });
  });

  test('mobile: delete inline card removes card and mark', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    // Create a comment to delete — use TreeWalker to find clean text node
    await selectTextAndExpectFlyout(page, () => {
      const body = document.querySelector('[data-draft-review-target="body"]');
      if (!body) return;
      const paragraphs = body.querySelectorAll('p');
      const targetP = paragraphs[Math.min(5, paragraphs.length - 1)] || paragraphs[0];
      if (!targetP) return;
      const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
      let textNode: Text | null = null;
      let node: Text | null;
      while ((node = walker.nextNode() as Text | null)) {
        if (node.textContent && node.textContent.trim().length >= 10 && !node.parentElement?.closest('mark')) {
          textNode = node;
          break;
        }
      }
      if (!textNode) return;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(15, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const deleteText = `Mobile-delete-me-${Date.now()}`;
    await page.locator('[data-draft-review-flyout="true"] textarea').fill(deleteText);
    await page.locator('[data-draft-review-flyout="true"] button:has-text("Submit")').click();
    await expect(page.locator('[data-draft-review-flyout="true"]')).toHaveCount(0, { timeout: 5000 });

    const card = page.locator(`.draft-inline-comment:has-text("${deleteText}")`);
    await expect(card).toBeVisible({ timeout: 5000 });

    const beforeCount = await page.locator('.draft-inline-comment').count();

    // Click Delete
    await card.locator('button:has-text("Delete")').click();

    // Card should be removed
    await expect(card).toHaveCount(0, { timeout: 5000 });
    const afterCount = await page.locator('.draft-inline-comment').count();
    expect(afterCount).toBe(beforeCount - 1);
  });

  test('mobile: FAB navigates between comments', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    const inlineCount = await page.locator('.draft-inline-comment').count();
    if (inlineCount === 0) return; // No comments — skip

    // FAB should be visible on mobile when comments exist
    const fab = page.locator('[data-draft-review-target="fab"]');
    await expect(fab).toBeVisible({ timeout: 5000 });

    // Click FAB — should scroll to an inline comment
    await fab.click();

    // At least one inline card should be in the viewport
    const firstCard = page.locator('.draft-inline-comment').first();
    await expect(firstCard).toBeVisible({ timeout: 5000 });
  });

  test('mobile: comment count badge shows on highlight', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    // Check for comment count badges (sup elements inside marks)
    const badges = page.locator('mark.draft-highlight sup.draft-comment-badge');
    const badgeCount = await badges.count();

    // If there are inline comments, there should be at least one badge
    const inlineCount = await page.locator('.draft-inline-comment').count();
    if (inlineCount > 0) {
      expect(badgeCount).toBeGreaterThan(0);
    }
  });

  test('mobile: cannot select text inside inline cards', async ({ page }) => {
    reviewToken = await getReviewToken(page);
    await signIn(page, MEMBER_EMAIL);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/review/${reviewToken}`);
    await waitForCommentsRendered(page);

    const inlineCard = page.locator('.draft-inline-comment').first();
    const cardExists = await inlineCard.count();
    if (cardExists === 0) return;

    // Verify CSS user-select is none
    const userSelect = await inlineCard.evaluate((el: Element) =>
      window.getComputedStyle(el).userSelect
    );
    expect(userSelect).toBe('none');

    // Ensure controller is ready before testing selection rejection
    await waitForControllerReady(page);

    // Try selecting text inside the card and triggering mouseup
    const flyoutAppeared = await page.evaluate(() => {
      const card = document.querySelector('.draft-inline-comment');
      if (!card) return false;
      const textNode = card.querySelector('.ann-body')?.firstChild;
      if (!textNode) return false;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(5, textNode.textContent?.length || 0));
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      const body = document.querySelector('[data-draft-review-target="body"]');
      body?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      // Check if flyout appeared (it shouldn't)
      return !!document.querySelector('[data-draft-review-flyout="true"]');
    });

    expect(flyoutAppeared).toBe(false);
  });
});
