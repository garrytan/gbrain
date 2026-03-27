import { describe, it, expect, vi } from 'vitest';
import { scoreColor, scoreBadge, timeAgo, escapeHtml, digestBodyToPreviewHtml, statusIcon, statusColor, apiFetch } from './helpers';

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

  it('converts newlines to Gmail div format', () => {
    const result = digestBodyToPreviewHtml('line1\n\nline2', []);
    expect(result).toContain('<div><br></div>');
    expect(result).toContain('<div>line2</div>');
    expect(result).not.toContain('<br><br>');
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

  it('resolves captioned media tags to img elements', () => {
    const media = [{ id: 1, alt: 'test', url: 'https://cdn.example.com/img.jpg' }];
    const result = digestBodyToPreviewHtml('Check this: {{media:1|A nice caption}}', media);
    expect(result).toContain('<img src="https://cdn.example.com/img.jpg"');
    expect(result).not.toContain('{{media:');
  });

  it('strips unknown captioned media tags', () => {
    const result = digestBodyToPreviewHtml('Missing: {{media:999|caption text}}', []);
    expect(result).not.toContain('{{media:999');
  });
});

describe('statusIcon', () => {
  it('returns filled circle for approved', () => {
    expect(statusIcon('approved')).toBe('\u25CF');
  });

  it('returns open circle for generated and pending', () => {
    expect(statusIcon('generated')).toBe('\u25CB');
    expect(statusIcon('pending')).toBe('\u25CB');
  });

  it('returns half circle for generating and sending', () => {
    expect(statusIcon('generating')).toBe('\u25D0');
    expect(statusIcon('sending')).toBe('\u25D0');
  });

  it('returns circle with line for skipped', () => {
    expect(statusIcon('skipped')).toBe('\u2298');
  });

  it('returns checkmark for sent', () => {
    expect(statusIcon('sent')).toBe('\u2713');
  });

  it('returns x mark for failed', () => {
    expect(statusIcon('failed')).toBe('\u2717');
  });

  it('returns open circle for unknown status', () => {
    expect(statusIcon('unknown')).toBe('\u25CB');
  });
});

describe('statusColor', () => {
  it('returns blue for approved', () => {
    expect(statusColor('approved')).toBe('#2563eb');
  });

  it('returns gray for pending and generated', () => {
    expect(statusColor('pending')).toBe('#6b7280');
    expect(statusColor('generated')).toBe('#6b7280');
  });

  it('returns amber for generating and sending', () => {
    expect(statusColor('generating')).toBe('#d97706');
    expect(statusColor('sending')).toBe('#d97706');
  });

  it('returns light gray for skipped', () => {
    expect(statusColor('skipped')).toBe('#9ca3af');
  });

  it('returns green for sent', () => {
    expect(statusColor('sent')).toBe('#059669');
  });

  it('returns red for failed', () => {
    expect(statusColor('failed')).toBe('#dc2626');
  });

  it('returns gray for unknown status', () => {
    expect(statusColor('unknown')).toBe('#6b7280');
  });
});

describe('apiFetch', () => {
  it('calls fetch with JSON content type and CSRF token', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    await apiFetch('/api/test', 'my-csrf-token');

    expect(mockFetch).toHaveBeenCalledWith('/api/test', {
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': 'my-csrf-token',
      },
    });

    vi.restoreAllMocks();
  });

  it('merges additional options', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    await apiFetch('/api/test', 'token', { method: 'POST', body: '{"a":1}' });

    expect(mockFetch).toHaveBeenCalledWith('/api/test', {
      method: 'POST',
      body: '{"a":1}',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': 'token',
      },
    });

    vi.restoreAllMocks();
  });
});
