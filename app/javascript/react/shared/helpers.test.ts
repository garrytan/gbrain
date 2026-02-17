import { describe, it, expect } from 'vitest';
import { scoreColor, scoreBadge, timeAgo, escapeHtml, digestBodyToPreviewHtml } from './helpers';

describe('scoreColor', () => {
  it('returns gray for null', () => {
    expect(scoreColor(null)).toBe('#6b7280');
  });

  it('returns green for high scores (>= 50)', () => {
    expect(scoreColor(50)).toBe('#059669');
    expect(scoreColor(100)).toBe('#059669');
  });

  it('returns blue for moderate scores (20-49)', () => {
    expect(scoreColor(20)).toBe('#2563eb');
    expect(scoreColor(49)).toBe('#2563eb');
  });

  it('returns amber for low positive scores (0-19)', () => {
    expect(scoreColor(0)).toBe('#d97706');
    expect(scoreColor(19)).toBe('#d97706');
  });

  it('returns red for negative scores', () => {
    expect(scoreColor(-1)).toBe('#dc2626');
    expect(scoreColor(-100)).toBe('#dc2626');
  });
});

describe('scoreBadge', () => {
  it('returns Unscored for null', () => {
    expect(scoreBadge(null)).toBe('Unscored');
  });

  it('returns Unscored for undefined', () => {
    expect(scoreBadge(undefined)).toBe('Unscored');
  });

  it('returns Strong for >= 50', () => {
    expect(scoreBadge(50)).toBe('Strong');
    expect(scoreBadge(100)).toBe('Strong');
  });

  it('returns Good for 20-49', () => {
    expect(scoreBadge(20)).toBe('Good');
    expect(scoreBadge(49)).toBe('Good');
  });

  it('returns Neutral for 0-19', () => {
    expect(scoreBadge(0)).toBe('Neutral');
    expect(scoreBadge(19)).toBe('Neutral');
  });

  it('returns Low for negative scores', () => {
    expect(scoreBadge(-1)).toBe('Low');
    expect(scoreBadge(-100)).toBe('Low');
  });
});

describe('timeAgo', () => {
  it('returns empty string for null', () => {
    expect(timeAgo(null)).toBe('');
  });

  it('returns "just now" for recent dates', () => {
    const now = new Date().toISOString();
    expect(timeAgo(now)).toBe('just now');
  });

  it('returns hours ago for same-day dates', () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    expect(timeAgo(twoHoursAgo)).toBe('2h ago');
  });

  it('returns days ago for recent dates', () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    expect(timeAgo(threeDaysAgo)).toBe('3d ago');
  });

  it('returns formatted date for older dates', () => {
    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const result = timeAgo(twoWeeksAgo);
    // Should be like "Feb 1" or "Jan 31"
    expect(result).toMatch(/\w{3} \d{1,2}/);
  });
});

describe('escapeHtml', () => {
  it('escapes ampersands', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  it('escapes angle brackets', () => {
    expect(escapeHtml('<script>')).toBe('&lt;script&gt;');
  });

  it('escapes quotes', () => {
    expect(escapeHtml('"hello" & \'world\'')).toBe('&quot;hello&quot; &amp; &#39;world&#39;');
  });

  it('returns empty string for empty input', () => {
    expect(escapeHtml('')).toBe('');
  });
});

describe('digestBodyToPreviewHtml', () => {
  it('returns empty string for empty body', () => {
    expect(digestBodyToPreviewHtml('', [])).toBe('');
  });

  it('converts bold markdown to <b> tags', () => {
    const result = digestBodyToPreviewHtml('**hello**', []);
    expect(result).toContain('<b>hello</b>');
  });

  it('converts newlines to <br> tags', () => {
    const result = digestBodyToPreviewHtml('line1\n\nline2', []);
    expect(result).toContain('<br><br>');
  });

  it('resolves media tags to img elements', () => {
    const media = [{ id: 1, alt: 'test', url: 'https://cdn.example.com/img.jpg' }];
    const result = digestBodyToPreviewHtml('Check this: {{media:1}}', media);
    expect(result).toContain('<img src="https://cdn.example.com/img.jpg"');
  });

  it('strips unknown media tags', () => {
    const result = digestBodyToPreviewHtml('Missing: {{media:999}}', []);
    expect(result).not.toContain('{{media:999}}');
  });
});
