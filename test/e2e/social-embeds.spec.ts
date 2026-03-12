import { test, expect } from '@playwright/test';
import { signIn, signInAsAdmin } from './helpers/auth';

const VERIFIED_EMAIL = 'verified@example.com';
const POST_SLUG = 'social-media-embeds-test';

/**
 * Social media embed rendering tests.
 *
 * Verifies that YouTube, Twitter/X, Instagram, TikTok, and Threads URLs
 * in post bodies render as inline embeds with the correct HTML structure.
 *
 * External embed.js scripts may not load in CI, so we test the server-rendered
 * HTML (blockquotes, iframes, data attributes) rather than the final widget state.
 */
test.describe('Social Media Embeds — Show Page', () => {
  test.beforeEach(async ({ page }) => {
    // Block external embed scripts so blockquote classes survive for assertions.
    // On CI, these scripts load fast enough to process blockquotes before tests run.
    await page.route('**/platform.twitter.com/**', route => route.abort());
    await page.route('**/www.instagram.com/embed.js', route => route.abort());
    await page.route('**/www.tiktok.com/embed.js', route => route.abort());
    await page.route('**/www.threads.net/embed.js', route => route.abort());

    await signIn(page, VERIFIED_EMAIL);
    await page.goto(`/posts/${POST_SLUG}`, { waitUntil: 'domcontentloaded' });
  });

  test('YouTube renders as inline iframe', async ({ page }) => {
    const iframe = page.locator('iframe[src*="youtube.com/embed/dQw4w9WgXcQ"]');
    await expect(iframe).toBeVisible({ timeout: 10000 });
    // Wrapped in a figure element
    const figure = page.locator('figure').filter({ has: iframe });
    await expect(figure).toBeVisible();
  });

  test('Twitter/X renders as blockquote with correct URL', async ({ page }) => {
    const blockquote = page.locator('blockquote.twitter-tweet');
    await expect(blockquote).toBeVisible({ timeout: 10000 });
    // TweetEmbedRenderer normalizes x.com → twitter.com
    const link = blockquote.locator('a[href*="twitter.com/garryslist/status/1234567890123456789"]');
    await expect(link).toBeVisible();
  });

  test('Instagram renders as embed blockquote', async ({ page }) => {
    const embed = page.locator('blockquote.instagram-media');
    await expect(embed).toBeVisible({ timeout: 10000 });
    await expect(embed).toHaveAttribute('data-instgrm-permalink', /instagram\.com\/p\/DAk3pQ1O7Lm/);
  });

  test('TikTok renders as embed blockquote', async ({ page }) => {
    const embed = page.locator('blockquote.tiktok-embed');
    await expect(embed).toBeVisible({ timeout: 10000 });
    await expect(embed).toHaveAttribute('data-video-id', '6718335390845095173');
  });

  test('Threads renders as embed blockquote', async ({ page }) => {
    const embed = page.locator('blockquote.text-post-media');
    await expect(embed).toBeVisible({ timeout: 10000 });
    await expect(embed).toHaveAttribute('data-text-post-permalink', /threads\.net/);
  });

  test('no duplicate embeds — each type appears exactly once', async ({ page }) => {
    // Wait for content to render
    await page.locator('.prose').waitFor({ timeout: 10000 });

    await expect(page.locator('iframe[src*="youtube.com/embed/dQw4w9WgXcQ"]')).toHaveCount(1);
    await expect(page.locator('blockquote.twitter-tweet')).toHaveCount(1);
    await expect(page.locator('blockquote.instagram-media')).toHaveCount(1);
    await expect(page.locator('blockquote.tiktok-embed')).toHaveCount(1);
    await expect(page.locator('blockquote.text-post-media')).toHaveCount(1);
  });

  test('social embeds are left-aligned (not centered)', async ({ page }) => {
    // Instagram, TikTok, Threads wrappers use margin: 32px 0 (left-aligned)
    const wrappers = page.locator('.not-prose').filter({
      has: page.locator('blockquote.instagram-media, blockquote.tiktok-embed, blockquote.text-post-media'),
    });
    const count = await wrappers.count();
    expect(count).toBe(3);

    for (let i = 0; i < count; i++) {
      const style = await wrappers.nth(i).getAttribute('style');
      expect(style).toContain('margin: 32px 0');
      expect(style).not.toContain('auto');
    }
  });

  test('embeds are block-level elements (not inline)', async ({ page }) => {
    // YouTube: figure element
    const figure = page.locator('figure').filter({
      has: page.locator('iframe[src*="youtube.com/embed"]'),
    });
    const figureDisplay = await figure.evaluate(el => getComputedStyle(el).display);
    expect(figureDisplay).toBe('block');

    // Social embed wrappers
    const wrappers = page.locator('.not-prose').filter({
      has: page.locator('blockquote.instagram-media, blockquote.tiktok-embed, blockquote.text-post-media'),
    });
    for (let i = 0; i < await wrappers.count(); i++) {
      const display = await wrappers.nth(i).evaluate(el => getComputedStyle(el).display);
      expect(display).toBe('block');
    }
  });

  test('embeds appear in correct order within the article body', async ({ page }) => {
    const body = page.locator('.prose[data-preview-section="body"]');
    await expect(body).toBeVisible({ timeout: 10000 });

    // Get vertical positions of each embed to verify order
    const positions = await body.evaluate((el) => {
      const youtube = el.querySelector('iframe[src*="youtube.com/embed"]');
      const tweet = el.querySelector('blockquote.twitter-tweet');
      const instagram = el.querySelector('blockquote.instagram-media');
      const tiktok = el.querySelector('blockquote.tiktok-embed');
      const threads = el.querySelector('blockquote.text-post-media');
      return {
        youtube: youtube?.getBoundingClientRect().top ?? -1,
        tweet: tweet?.getBoundingClientRect().top ?? -1,
        instagram: instagram?.getBoundingClientRect().top ?? -1,
        tiktok: tiktok?.getBoundingClientRect().top ?? -1,
        threads: threads?.getBoundingClientRect().top ?? -1,
      };
    });

    // All should be found (positive position)
    expect(positions.youtube).toBeGreaterThan(0);
    expect(positions.tweet).toBeGreaterThan(0);
    expect(positions.instagram).toBeGreaterThan(0);
    expect(positions.tiktok).toBeGreaterThan(0);
    expect(positions.threads).toBeGreaterThan(0);

    // Verify order: YouTube → Tweet → Instagram → TikTok → Threads
    expect(positions.youtube).toBeLessThan(positions.tweet);
    expect(positions.tweet).toBeLessThan(positions.instagram);
    expect(positions.instagram).toBeLessThan(positions.tiktok);
    expect(positions.tiktok).toBeLessThan(positions.threads);
  });
});

test.describe('Social Media Embeds — Preview Page', () => {
  test.beforeEach(async ({ page }) => {
    await signInAsAdmin(page);
  });

  test('preview page renders all five embed types', async ({ page }) => {
    // Block external embed scripts so blockquotes stay unprocessed for assertion
    await page.route('**/platform.twitter.com/**', route => route.abort());
    await page.route('**/www.instagram.com/embed.js', route => route.abort());
    await page.route('**/www.tiktok.com/embed.js', route => route.abort());
    await page.route('**/www.threads.net/embed.js', route => route.abort());

    await page.goto('/admin/posts');
    const row = page.locator('tr', {
      has: page.locator('text=Social Media Embeds Test'),
    }).first();

    const viewLink = row.getByRole('link', { name: 'View' });
    await expect(viewLink).toBeVisible({ timeout: 10000 });
    const href = await viewLink.getAttribute('href');
    const postId = href!.split('/').pop();

    await page.goto(`/admin/posts/${postId}/preview`);

    // YouTube iframe (server-rendered, not dependent on external scripts)
    await expect(page.locator('iframe[src*="youtube.com/embed"]')).toBeVisible({ timeout: 10000 });

    // Twitter blockquote (widgets.js blocked, so blockquote remains)
    await expect(page.locator('blockquote.twitter-tweet')).toBeVisible({ timeout: 10000 });

    // Instagram, TikTok, Threads blockquotes (embed.js blocked)
    await expect(page.locator('blockquote.instagram-media')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('blockquote.tiktok-embed')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('blockquote.text-post-media')).toBeVisible({ timeout: 10000 });
  });
});
