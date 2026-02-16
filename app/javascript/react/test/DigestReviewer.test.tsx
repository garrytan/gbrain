import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import { DigestReviewer } from '../DigestReviewer';
import type { DigestReviewerProps, DigestRun, EmailSummary, EmailDetail } from '../DigestReviewer';

const mockRun: DigestRun = {
  id: 1,
  frequency: 'weekly',
  status: 'ready_for_review',
  audience: 'active',
  special_instructions: null,
  total_count: 3,
  generated_count: 3,
  approved_count: 0,
  sent_count: 0,
  skipped_count: 0,
  triggered_by: 'manual',
  created_at: '2026-02-10T09:00:00Z',
  generation_started_at: '2026-02-10T09:00:00Z',
  generation_completed_at: '2026-02-10T09:05:00Z',
  sent_at: null,
};

const mockEmails: EmailSummary[] = [
  { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'generated', subject: 'Housing update' },
  { id: 2, user_id: 20, user_name: 'Mike Chen', user_email: 'mike@example.com', status: 'generated', subject: null },
  { id: 3, user_id: 30, user_name: 'Sarah Lee', user_email: 'sarah@example.com', status: 'approved', subject: 'Safety news' },
];

const mockDetail: EmailDetail = {
  id: 1,
  user_id: 10,
  user_name: 'Jane Smith',
  user_email: 'jane@example.com',
  status: 'generated',
  generated_subject: 'Housing update',
  generated_body: 'Hi Jane - welcome to the digest.\n\n-Garry',
  final_subject: null,
  final_body: null,
  subject: 'Housing update',
  body: 'Hi Jane - welcome to the digest.\n\n-Garry',
  edited: false,
  diff: null,
  user_context: { first_name: 'Jane', membership_status: 'active' },
  post_data: {},
  membership_status: 'active',
  affinity_score: 72,
  admin_summary: 'YIMBY founder, pro-housing',
  social_connections: [{ provider: 'x', username: 'janesmith', profile_url: 'https://x.com/janesmith' }],
  memories: [{ category: 'issue', content: 'Supports housing reform' }],
  llm_prompt: 'System: You are Garry Tan...',
  llm_response: '{"subject":"Housing update","body":"Hi Jane"}',
  llm_model: 'claude-haiku-4-5-20251001',
  input_tokens: 3500,
  output_tokens: 500,
  llm_duration_ms: 1200,
  error_message: null,
  generated_at: '2026-02-10T09:02:00Z',
  approved_at: null,
  sent_at: null,
};

const defaultProps: DigestReviewerProps = {
  digestRun: mockRun,
  emailsUrl: '/admin/digests/1/emails.json',
  statusUrl: '/admin/digests/1/generation_status.json',
  sendQueuedUrl: '/admin/digests/1/send_queued',
  regenerateUrl: '/admin/digests/1/regenerate',
  embeddablePosts: [
    { id: 1, title: 'Housing Bill', url: 'https://garryslist.org/posts/housing' },
  ],
  embeddableMedia: [
    { id: 101, alt: 'Photo', url: 'https://cdn.garryslist.org/media/101.jpg' },
  ],
  csrfToken: 'test-csrf-token',
};

// Always return a valid fetch response for any URL
function createFetchMock() {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockEmails) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'approved' }) });
    }
    if (url.includes('/skip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'skipped' }) });
    }
    if (url.includes('/send_single')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'approved', sending: true }) });
    }
    if (url.includes('/regenerate')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'pending' }) });
    }
    if (url.includes('/reset')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'generated', edited: false }) });
    }
    if (url.includes('/send_queued')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sending' }) });
    }
    // Default: return detail for any email ID
    return Promise.resolve({ ok: true, json: () => Promise.resolve(mockDetail) });
  });
}

describe('DigestReviewer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = createFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the digest header', async () => {
    render(<DigestReviewer {...defaultProps} />);
    expect(screen.getByText('Weekly Digest')).toBeInTheDocument();
  });

  it('renders user list after loading', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
      expect(screen.getByText('Mike Chen')).toBeInTheDocument();
      expect(screen.getByText('Sarah Lee')).toBeInTheDocument();
    });
  });

  it('loads email detail when user selected', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const emailElements = screen.getAllByText(/jane@example.com/);
      expect(emailElements.length).toBeGreaterThan(0);
    });
  });

  it('renders subject in input', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const input = screen.getByDisplayValue('Housing update');
      expect(input).toBeInTheDocument();
    });
  });

  it('renders action buttons', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
      expect(screen.getByText(/Approve & Send/)).toBeInTheDocument();
    });
  });

  it('renders regenerate button for unsent emails', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Regenerate/)).toBeInTheDocument();
    });
  });

  it('hides regenerate button for sent emails', async () => {
    const sentEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'sent', subject: 'Housing update' },
    ];
    const sentFetch = vi.fn((url: string) => {
      if (url.includes('.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sentEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'sent' }) });
    });
    vi.stubGlobal('fetch', sentFetch);

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Sent')).toBeInTheDocument();
    });
    expect(screen.queryByText(/Regenerate/)).not.toBeInTheDocument();
  });

  it('renders send all queued button', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Send All Queued/)).toBeInTheDocument();
    });
  });

  it('renders right panel sections', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Embeds Reference/)).toBeInTheDocument();
      // "User Context" appears as right panel header + collapsible section for raw JSON
      expect(screen.getAllByText(/User Context/).length).toBeGreaterThan(0);
      expect(screen.getByText(/AI Logs/)).toBeInTheDocument();
    });
  });

  it('shows generation progress when run is generating', async () => {
    const generatingRun = { ...mockRun, status: 'generating', generated_count: 1 };
    render(<DigestReviewer {...defaultProps} digestRun={generatingRun} />);
    await waitFor(() => {
      expect(screen.getByText(/Generating emails/)).toBeInTheDocument();
    });
  });

  it('shows empty state when no emails', async () => {
    const emptyFetch = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    );
    vi.stubGlobal('fetch', emptyFetch);

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Select a user to review/)).toBeInTheDocument();
    });
  });

  it('shows error message when present', async () => {
    const errorDetail = { ...mockDetail, error_message: 'LLM call failed' };
    const errorFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(errorDetail) });
    });
    vi.stubGlobal('fetch', errorFetch);

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('LLM call failed')).toBeInTheDocument();
    });
  });

  it('approve calls API', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/approve'));
      expect(approveCalls.length).toBe(1);
    });
  });

  it('skip calls API', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    const buttons = screen.getAllByRole('button');
    const skipButton = buttons.find(b => b.textContent?.includes('Skip'));
    if (skipButton) fireEvent.click(skipButton);

    await waitFor(() => {
      const skipCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/skip'));
      expect(skipCalls.length).toBe(1);
    });
  });

  it('disables Approve & Send button when email is sent', async () => {
    const sentEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'sent', subject: 'Housing update' },
    ];
    const sentFetch = vi.fn((url: string, options?: RequestInit) => {
      if (url.includes('.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sentEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'sent' }) });
    });
    vi.stubGlobal('fetch', sentFetch);

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const btn = screen.getByText('Sent');
      expect(btn).toBeInTheDocument();
      expect(btn).toBeDisabled();
    });
  });

  it('embeds reference opens and shows content', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Embeds Reference/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Embeds Reference/));
    await waitFor(() => {
      expect(screen.getByText('Housing Bill')).toBeInTheDocument();
    });
  });

  it('user context panel shows data in right panel', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // User context panel in right panel shows user info directly
      // Score badge should appear
      expect(screen.getByText(/Score: 72/)).toBeInTheDocument();
      expect(screen.getByText(/YIMBY founder/)).toBeInTheDocument();
      expect(screen.getByText(/@janesmith/)).toBeInTheDocument();
    });
  });

  it('user context panel shows memories', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Supports housing reform/)).toBeInTheDocument();
    });
  });

  it('raw user context opens and shows data', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // Find the collapsible "User Context" section (raw JSON) in right panel
      const buttons = screen.getAllByRole('button');
      const ucButton = buttons.find(b => b.textContent?.includes('User Context'));
      expect(ucButton).toBeTruthy();
    });

    // Click to expand
    const buttons = screen.getAllByRole('button');
    const ucButton = buttons.find(b => b.textContent?.includes('User Context'));
    if (ucButton) fireEvent.click(ucButton);
    await waitFor(() => {
      expect(screen.getByText(/first_name/)).toBeInTheDocument();
    });
  });

  it('AI logs opens and shows model info', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/AI Logs/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/AI Logs/));
    await waitFor(() => {
      expect(screen.getByText(/claude-haiku/)).toBeInTheDocument();
    });
  });

  it('shows digest stats in top bar', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const stats = screen.getAllByText(/to review/);
      expect(stats.length).toBeGreaterThan(0);
    });
  });

  it('shows keyboard shortcut status bar', async () => {
    render(<DigestReviewer {...defaultProps} />);
    expect(screen.getByText(/j\/k nav/)).toBeInTheDocument();
  });

  it('updates hash on email selection', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    // First email should be auto-selected, hash should update
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-1');
    });

    // Click second email
    fireEvent.click(screen.getByText('Mike Chen'));
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-2');
    });
  });

  it('reads hash on mount to auto-select email', async () => {
    window.location.hash = '#email-2';

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Mike Chen')).toBeInTheDocument();
    });

    // The detail should be loaded for email ID 2
    await waitFor(() => {
      // Verify the fetch was called with the correct email ID
      const detailCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/2.json'));
      expect(detailCalls.length).toBeGreaterThan(0);
    });

    // Clean up
    window.location.hash = '';
  });

  // ─── Keyboard shortcut tests ────────────────────────────────

  it('j key navigates to next email', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-1');
    });

    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-2');
    });
  });

  it('k key navigates to previous email', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-1');
    });

    // Go to second first
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-2');
    });

    // Then back
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-1');
    });
  });

  it('a key triggers approve', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'a' });

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/approve'));
      expect(approveCalls.length).toBe(1);
    });
  });

  it('x key triggers skip', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      const skipCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/skip'));
      expect(skipCalls.length).toBe(1);
    });
  });

  it('keyboard shortcuts suppressed when input is focused', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('Housing update')).toBeInTheDocument();
    });

    // Focus the subject input
    const input = screen.getByDisplayValue('Housing update');
    input.focus();

    // Press 'a' - should NOT trigger approve (typing in input)
    const callsBefore = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/approve')).length;
    fireEvent.keyDown(input, { key: 'a' });

    // Give it a moment to not fire
    await new Promise(r => setTimeout(r, 50));
    const callsAfter = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/approve')).length;
    expect(callsAfter).toBe(callsBefore);
  });

  it('Escape blurs focused input', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('Housing update')).toBeInTheDocument();
    });

    const input = screen.getByDisplayValue('Housing update');
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).not.toBe(input);
  });
});
