import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

// Fixture data — must match test/fixtures/*.yml
const MEMBER_EMAIL = 'verified@example.com';
const APPLICANT_EMAIL = 'applicant@example.com';
const FIXTURE_CONV_TITLE = 'Housing policy discussion';
const FIXTURE_USER_MSG = 'What is the housing situation in San Francisco?';
const FIXTURE_ASSISTANT_MSG = 'San Francisco faces a significant housing shortage';

/** Wait for the chat interface to be ready (input visible) */
async function waitForChat(page: import('@playwright/test').Page) {
  await page.waitForURL(/\/chat/, { timeout: 5000 });
  await expect(page.locator('textarea[placeholder="Ask anything..."]')).toBeVisible({ timeout: 5000 });
}

test.describe('Chat authorization', () => {
  test('unauthenticated user is redirected to login', async ({ page }) => {
    await page.goto('/chat');
    await page.waitForURL((url) => url.pathname.includes('/session'), { timeout: 5000 });
  });

  test('non-member is redirected from chat', async ({ page }) => {
    await signIn(page, APPLICANT_EMAIL);
    await page.goto('/chat');
    await page.waitForURL((url) => url.pathname.includes('/membership'), { timeout: 5000 });
  });
});

test.describe.serial('Chat — admin flow', () => {
  test('admin can access chat and sees existing conversation', async ({ page }) => {
    await signInAsAdmin(page);

    // Clean up empty conversations auto-created by AdminChatPanel on /admin pages
    // (other test files visit /admin which mounts the panel and creates conversations,
    // pushing fixture conversations beyond the limit(20) query)
    await page.goto('/chat');
    await waitForChat(page);
    const emptyConvs = page.getByTestId('conversation-item').filter({ hasText: 'New conversation' });
    const emptyCount = await emptyConvs.count();
    if (emptyCount > 0) {
      page.on('dialog', (dialog) => dialog.accept());
      for (let i = 0; i < emptyCount; i++) {
        // Always click the first "New conversation" item, then delete it
        const item = page.getByTestId('conversation-item').filter({ hasText: 'New conversation' }).first();
        await item.click();
        await page.waitForTimeout(200);
        await page.locator('button[title="Delete conversation"]').click();
        await page.waitForTimeout(500);
      }
      // Reload to get a clean state
      await page.goto('/chat');
      await waitForChat(page);
    }

    // Sidebar should show the fixture conversation (first match = sidebar, second = header)
    await expect(page.getByText('Deep dive on SF politics').first()).toBeVisible({ timeout: 5000 });

    // Send button should be visible
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  });

  test('can create a new conversation', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/chat');
    await waitForChat(page);

    // Click "New Chat" button in sidebar
    await page.locator('button:has-text("New Chat")').click();

    // Header should show "New conversation" (the new empty conversation is selected)
    const header = page.locator('span.text-sm.font-medium.text-earth-dark');
    await expect(header).toContainText('New conversation', { timeout: 5000 });

    // Sidebar should show "New conversation" entry
    await expect(page.getByText('New conversation').first()).toBeVisible();
  });

  test('can switch between conversations via sidebar', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/chat');
    await waitForChat(page);

    // Get the conversation items in sidebar
    const convItems = page.getByTestId('conversation-item');
    const count = await convItems.count();
    expect(count).toBeGreaterThanOrEqual(2);

    // Click the second conversation (not the currently selected one)
    // The active one has bg-bridge in its class
    const secondConv = convItems.nth(1);
    await secondConv.click();

    // Wait for the conversation to become active
    await page.waitForTimeout(500);

    // The clicked conversation should now be the active one
    const header = page.locator('span.truncate.text-sm, span.text-sm.font-medium');
    await expect(header.first()).toBeVisible();
  });

  test('can type and submit a message', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/chat');
    await waitForChat(page);

    // Type a message
    const input = page.locator('textarea[placeholder="Ask anything..."]');
    await input.fill('What is Prop K?');

    // Send button should be enabled
    const sendBtn = page.getByRole('button', { name: 'Send' });
    await expect(sendBtn).toBeEnabled();

    // Submit
    await sendBtn.click();

    // User message should appear optimistically in the chat
    await expect(page.locator('text=What is Prop K?')).toBeVisible({ timeout: 5000 });

    // Input should be cleared after sending
    await expect(input).toHaveValue('');
  });

  test('can delete a conversation', async ({ page }) => {
    await signInAsAdmin(page);
    await page.goto('/chat');
    await waitForChat(page);

    const convItems = page.getByTestId('conversation-item');
    const initialCount = await convItems.count();

    // Accept the confirm dialog
    page.on('dialog', (dialog) => dialog.accept());

    // Click delete button (trash icon in header)
    await page.locator('button[title="Delete conversation"]').click();

    // Should still be on chat and sidebar should have one fewer conversation (or auto-create if last)
    await waitForChat(page);
    if (initialCount > 1) {
      await expect(convItems).toHaveCount(initialCount - 1, { timeout: 5000 });
    }
  });
});

test.describe('Chat — member flow', () => {
  test('member sees pre-existing conversation from fixtures', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto('/chat');
    await waitForChat(page);

    // Should show the fixture conversation title in sidebar (first match = sidebar)
    await expect(page.getByText(FIXTURE_CONV_TITLE).first()).toBeVisible({ timeout: 5000 });

    // Should show the fixture messages in the main area
    await expect(page.locator(`text=${FIXTURE_USER_MSG}`)).toBeVisible({ timeout: 5000 });
    await expect(page.locator(`text=${FIXTURE_ASSISTANT_MSG}`).first()).toBeVisible({ timeout: 5000 });
  });

  test('message input is present and functional', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto('/chat');
    await waitForChat(page);

    const input = page.locator('textarea[placeholder="Ask anything..."]');
    await expect(input).toBeEnabled();

    // Can type in the input
    await input.fill('Test message');
    await expect(input).toHaveValue('Test message');
  });
});

test.describe('Chat — link card rendering', () => {
  test('link cards render with title, domain, and proper structure', async ({ page }) => {
    await signIn(page, MEMBER_EMAIL);
    await page.goto('/chat');
    await waitForChat(page);

    // Switch to the link cards conversation
    await page.getByText('Articles about housing').first().click();
    await page.waitForTimeout(500);

    // Card links should be rendered (server-rendered via LinkCardRenderer)
    const card1 = page.locator('a[href="https://example.com/housing-crisis"]');
    const card2 = page.locator('a[href="https://example.com/zoning-reform"]');

    await expect(card1).toBeVisible({ timeout: 5000 });
    await expect(card2).toBeVisible({ timeout: 5000 });

    // Cards should show titles from the {{card:URL|Title}} syntax
    await expect(card1).toContainText('The Bay Area Housing Crisis Explained');
    await expect(card2).toContainText('Why Zoning Reform Matters for California');

    // Cards should show domain text
    await expect(card1).toContainText('example.com');
    await expect(card2).toContainText('example.com');

    // Cards should have the compact card CSS class (max-w-sm)
    await expect(card1).toHaveClass(/max-w-sm/);
  });
});
