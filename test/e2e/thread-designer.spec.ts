import { test, expect, type Page } from '@playwright/test';
import { signInAsAdmin } from './helpers/auth';
import { execSync } from 'child_process';

// ─── Thread Designer E2E Tests ───────────────────────────────────
//
// Tests the Thread Designer React app at /admin/x_threads/designer.
// Creates a test thread via Rails runner before each test.
//
// Covers:
//   - 3 posting modes (single, auto, manual)
//   - Mode toggle rendering and Post Now visibility
//   - Constraint inputs (max_tweet_chars, target_tweet_count)

// Create a draft XThread for the published_post in the test DB
// and return the post_id for navigation.
function ensureTestThread(): number {
  const output = execSync(
    `RAILS_ENV=test bin/rails runner "
      post = Post.find_by(title: 'Published Test Post')
      abort 'No published test post' unless post
      thread = XThread.find_or_create_by!(post: post, created_by: User.find_by(admin: true)) do |t|
        t.tweets = [
          { 'position' => 0, 'text' => 'E2E test opener', 'media_content_media_ids' => [], 'quote_tweet_url' => nil, 'card_url' => nil, 'x_tweet_id' => nil, 'posted_at' => nil },
          { 'position' => 1, 'text' => 'Middle tweet', 'media_content_media_ids' => [], 'quote_tweet_url' => nil, 'card_url' => nil, 'x_tweet_id' => nil, 'posted_at' => nil },
          { 'position' => 2, 'text' => 'Read more: https://garryslist.org/posts/test', 'media_content_media_ids' => [], 'quote_tweet_url' => nil, 'card_url' => nil, 'x_tweet_id' => nil, 'posted_at' => nil }
        ]
        t.status = 'draft'
        t.posting_mode = 'auto'
        t.generation_status = 'generated'
        t.target_account = 'personal'
      end
      puts post.id
    "`,
    { encoding: 'utf-8', timeout: 15000 },
  ).trim();

  const postId = parseInt(output.split('\n').pop()!, 10);
  if (isNaN(postId)) throw new Error(`Failed to create test thread. Output: ${output}`);
  return postId;
}

// Clean up test threads after all tests
function cleanupTestThreads(): void {
  try {
    execSync(
      `RAILS_ENV=test bin/rails runner "XThread.where(tweets: [{'position'=>0,'text'=>'E2E test opener','media_content_media_ids'=>[],'quote_tweet_url'=>nil,'card_url'=>nil,'x_tweet_id'=>nil,'posted_at'=>nil},{'position'=>1,'text'=>'Middle tweet','media_content_media_ids'=>[],'quote_tweet_url'=>nil,'card_url'=>nil,'x_tweet_id'=>nil,'posted_at'=>nil},{'position'=>2,'text'=>'Read more: https://garryslist.org/posts/test','media_content_media_ids'=>[],'quote_tweet_url'=>nil,'card_url'=>nil,'x_tweet_id'=>nil,'posted_at'=>nil}]).destroy_all"`,
      { encoding: 'utf-8', timeout: 10000 },
    );
  } catch {
    // Cleanup is best-effort
  }
}

test.describe('Thread Designer', () => {
  let postId: number;

  test.beforeAll(() => {
    postId = ensureTestThread();
  });

  test.afterAll(() => {
    cleanupTestThreads();
  });

  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  async function openDesigner(page: Page) {
    await page.goto(`/admin/x_threads/designer?post_id=${postId}`);
    await expect(page.getByText('Thread Designer')).toBeVisible({ timeout: 10000 });
  }

  // ─── Mode toggle rendering ───────────────────────────────────

  test('renders 3-mode toggle: Single Post, Auto Thread, Manual Thread', async ({
    page,
  }) => {
    await openDesigner(page);

    await expect(page.getByTestId('mode-single')).toBeVisible();
    await expect(page.getByTestId('mode-auto')).toBeVisible();
    await expect(page.getByTestId('mode-manual')).toBeVisible();

    await expect(page.getByTestId('mode-single')).toContainText('Single Post');
    await expect(page.getByTestId('mode-auto')).toContainText('Auto Thread');
    await expect(page.getByTestId('mode-manual')).toContainText('Manual Thread');
  });

  test('auto mode shows Post Now button', async ({ page }) => {
    await openDesigner(page);

    // Draft thread starts in auto mode — Post Now should be visible
    await expect(page.getByText('Post Now')).toBeVisible();
  });

  test('constraint inputs visible in auto mode', async ({ page }) => {
    await openDesigner(page);

    // Both constraint inputs should be visible (auto mode is default)
    await expect(page.getByTestId('max-tweet-chars')).toBeVisible();
    await expect(page.getByTestId('target-tweet-count')).toBeVisible();
  });

  test('max-tweet-chars input accepts values', async ({ page }) => {
    await openDesigner(page);

    const input = page.getByTestId('max-tweet-chars');
    await input.fill('200');
    await expect(input).toHaveValue('200');
  });

  test('target-tweet-count input accepts values', async ({ page }) => {
    await openDesigner(page);

    const input = page.getByTestId('target-tweet-count');
    await input.fill('5');
    await expect(input).toHaveValue('5');
  });
});
