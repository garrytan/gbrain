import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

// Mock apiFetch at the module level — vi.stubGlobal('fetch') doesn't reliably
// propagate to imported ESM modules in vitest's jsdom sandbox.
const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return { ...actual, apiFetch: apiFetchMock };
});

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
  post_data: {
    article_selections: [
      { post_id: 1, reason: 'User cares about YIMBY and housing reform' },
      { post_id: 2, reason: 'Safety is a secondary concern for SF residents' },
    ],
    posts: [
      { id: 1, title: 'Housing Bill', channels: ['Housing'], relevance_score: 0.6, user_has_read: false, user_channel_match: ['Housing'] },
      { id: 2, title: 'Safety News', channels: ['Public Safety'], relevance_score: 0.3, user_has_read: false, user_channel_match: [] },
      { id: 3, title: 'Census Data', channels: ['Demographics'], relevance_score: 0.1, user_has_read: true, user_channel_match: [] },
    ],
  },
  personal_references: {
    essay_references: ['why_join', 'civic_anger_story'],
    memory_references: ['Works as architect in SF'],
    politician_references: ['Scott Wiener'],
    personal_question: 'What pushback on the ADU?',
  },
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
  retryFailedUrl: '/admin/digests/1/retry_failed',
  regenerateUrl: '/admin/digests/1/regenerate',
  approveAllUrl: '/admin/digests/1/approve_all',
  togglePauseUrl: '/admin/digests/1/toggle_pause',
  forceReadyUrl: '/admin/digests/1/force_ready',
  embeddablePosts: [
    { id: 1, title: 'Housing Bill', url: 'https://garryslist.org/posts/housing' },
  ],
  embeddableMedia: [
    { id: 101, alt: 'Photo', url: 'https://cdn.garryslist.org/media/101.jpg' },
  ],
  csrfToken: 'test-csrf-token',
};

// ─── matchMedia mock (jsdom doesn't implement it) ───────────
function mockMatchMedia(matches = false) {
  const listeners: ((e: MediaQueryListEvent) => void)[] = [];
  const mql = {
    matches,
    addEventListener: (_event: string, fn: (e: MediaQueryListEvent) => void) => listeners.push(fn),
    removeEventListener: (_event: string, fn: (e: MediaQueryListEvent) => void) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue(mql));
  return { mql, listeners };
}

const mockCounts = { to_review: 2, skipped: 0, sent: 0, all: 3, send_failed: 0, generation_failed: 0 };

// Simulate server-side filtering for the list endpoint
function filteredListResponse(url: string) {
  const urlObj = new URL(url, 'http://localhost');
  const q = urlObj.searchParams.get('q')?.toLowerCase();
  const filter = urlObj.searchParams.get('filter') || 'all';

  let items = mockEmails;

  // Server-side filter
  if (filter === 'to_review') {
    items = items.filter(e => ['pending', 'generating', 'generated', 'approved', 'sending'].includes(e.status));
  } else if (filter === 'skipped') {
    items = items.filter(e => e.status === 'skipped');
  } else if (filter === 'sent') {
    items = items.filter(e => e.status === 'sent');
  }

  // Server-side search
  if (q) {
    items = items.filter(e =>
      e.user_name.toLowerCase().includes(q) || e.user_email.toLowerCase().includes(q)
    );
  }

  return { items, counts: mockCounts };
}

// Default apiFetch mock implementation
function applyDefaultApiFetchMock() {
  apiFetchMock.mockImplementation((url: string) => {
    if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(filteredListResponse(url)) });
    }
    if (url.includes('/approve_all')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ approved: 2 }) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'approved' }) });
    }
    if (url.includes('/unskip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'generated' }) });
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
    if (url.includes('/retry_failed')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ sent: 1, failed: 0 }) });
    }
    if (url.includes('/send_queued')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sending' }) });
    }
    if (url.includes('/force_ready')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'ready_for_review', stranded_count: 2, generated_count: 1, total_count: 3 }) });
    }
    if (url.includes('/toggle_pause')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'paused', paused: true }) });
    }
    if (url.includes('/generation_status')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generating', total_count: 3, generated_count: 1, skipped_count: 0, failed_count: 0, approved_count: 0, sent_count: 0, last_email_completed_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }) });
    }
    if (url.includes('/user_notes.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    }
    // Default: return detail for any email ID
    return Promise.resolve({ ok: true, json: () => Promise.resolve(mockDetail) });
  });
}

describe('DigestReviewer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    applyDefaultApiFetchMock();
    fetchMock = apiFetchMock;
    mockMatchMedia(false); // desktop by default
    window.location.hash = '';
  });

  afterEach(() => {
    // Use mockClear (not mockReset) to preserve the mock implementation.
    // Pending async effects from the component may still resolve after the test
    // ends — if the implementation is cleared, those calls return undefined and
    // throw unhandled TypeErrors.
    apiFetchMock.mockClear();
    vi.unstubAllGlobals();
  });

  it('renders the digest header', async () => {
    render(<DigestReviewer {...defaultProps} />);
    expect(screen.getByText('Weekly Digest')).toBeInTheDocument();
  });

  it('renders user list after loading', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Jane Smith').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Mike Chen')).toBeInTheDocument();
      // Sarah has status 'approved' — hidden in default "To Review" filter
      // She appears when switching to "All"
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
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sentEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'sent' }) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Sent')).toBeInTheDocument();
    });
    // Per-email "↻ Regenerate" should be hidden for sent emails,
    // but bulk "Regenerate..." button remains in top bar
    expect(screen.queryByText('\u21BB Regenerate')).not.toBeInTheDocument();
    expect(screen.getByTestId('bulk-regenerate-btn')).toBeInTheDocument();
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
    fetchMock.mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [], counts: { to_review: 0, skipped: 0, sent: 0, all: 0 } }) })
    );

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Select a user to review/)).toBeInTheDocument();
    });
  });

  it('shows error message when present', async () => {
    const errorDetail = { ...mockDetail, error_message: 'LLM call failed' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(filteredListResponse(url)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(errorDetail) });
    });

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

    // Find the action bar skip button (contains "[x] Skip"), not the filter tab "Skipped"
    const buttons = screen.getAllByRole('button');
    const skipButton = buttons.find(b => b.textContent?.match(/\[x\]\s*Skip/));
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
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sentEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'sent' }) });
    });

    // Render with "all" filter so sent items are visible (they're filtered out of to_review)
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // Click the "All" tab to show sent items
      const allTab = screen.getByText('All');
      fireEvent.click(allTab);
    });
    await waitFor(() => {
      // The action bar should show a disabled "Sent" button (not the tab)
      const actionButtons = screen.getAllByRole('button');
      const sentBtn = actionButtons.find(b => b.textContent === 'Sent' && b.disabled);
      expect(sentBtn).toBeTruthy();
    });
  });

  it('embeds reference opens and shows content', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Embeds Reference/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Embeds Reference/));
    await waitFor(() => {
      // "Housing Bill" may appear in both ArticleSelectionPanel and EmbedsReference
      expect(screen.getAllByText('Housing Bill').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('user context panel shows data in right panel', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // User context panel in right panel shows user info directly
      // Score badge should appear
      expect(screen.getByText(/72 - Strong/)).toBeInTheDocument();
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

  it('cmd+r does not trigger regenerate', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    // Cmd+R (browser refresh) should NOT trigger regenerate
    const regenBefore = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate')).length;
    fireEvent.keyDown(window, { key: 'r', metaKey: true });

    await new Promise(r => setTimeout(r, 50));
    const regenAfter = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate')).length;
    expect(regenAfter).toBe(regenBefore);
  });

  it('ctrl+r does not trigger regenerate', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    // Ctrl+R (browser refresh on Windows/Linux) should NOT trigger regenerate
    const regenBefore = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate')).length;
    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });

    await new Promise(r => setTimeout(r, 50));
    const regenAfter = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate')).length;
    expect(regenAfter).toBe(regenBefore);
  });

  it('modifier keys do not trigger any shortcuts', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    const callsBefore = fetchMock.mock.calls.length;

    // Cmd+A (select all), Cmd+X (cut) should pass through to browser
    fireEvent.keyDown(window, { key: 'a', metaKey: true });
    fireEvent.keyDown(window, { key: 'x', metaKey: true });

    await new Promise(r => setTimeout(r, 50));
    // No approve or skip calls should have been made
    const approveCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/approve')).length;
    const skipCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/skip')).length;
    expect(approveCalls).toBe(0);
    expect(skipCalls).toBe(0);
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

  // ─── Button state machine tests ──────────────────────────────

  it('buttons disabled when email is pending', async () => {
    const pendingEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'pending', subject: null },
    ];
    const pendingDetail = { ...mockDetail, status: 'pending' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(pendingEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(pendingDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    // Action buttons should not be rendered for non-actionable states
    await waitFor(() => {
      const approveBtn = screen.queryByText(/Approve & Queue/);
      if (approveBtn) expect(approveBtn).toBeDisabled();
      // Find the action bar skip button ([x] Skip), not the filter tab "Skipped"
      const skipBtn = screen.getAllByRole('button').find(b => b.textContent?.match(/\[x\]\s*Skip/));
      if (skipBtn) expect(skipBtn).toBeDisabled();
    });
  });

  it('skip button shows Unskip when email is skipped', async () => {
    const skippedEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'skipped', subject: 'Housing update' },
    ];
    const skippedDetail = { ...mockDetail, status: 'skipped' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(skippedEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(skippedDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const buttons = screen.getAllByRole('button');
      const unskipBtn = buttons.find(b => b.textContent?.includes('Unskip'));
      expect(unskipBtn).toBeTruthy();
    });
  });

  it('x key on skipped email calls unskip not skip', async () => {
    const skippedEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'skipped', subject: 'Housing update' },
    ];
    const skippedDetail = { ...mockDetail, status: 'skipped' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(skippedEmails) });
      }
      if (url.includes('/unskip')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ id: 1, status: 'generated' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(skippedDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      const unskipCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/unskip'));
      expect(unskipCalls.length).toBe(1);
      const skipCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/skip') && !c[0]?.includes('/unskip'));
      expect(skipCalls.length).toBe(0);
    });
  });

  it('send all queued calls API and shows toast', async () => {
    const approvedEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'approved', subject: 'Housing update' },
      { id: 2, user_id: 20, user_name: 'Mike Chen', user_email: 'mike@example.com', status: 'approved', subject: 'Safety news' },
    ];
    const approvedRun = { ...mockRun, approved_count: 2 };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(approvedEmails) });
      }
      if (url.includes('/send_queued')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sending' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'approved' }) });
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<DigestReviewer {...defaultProps} digestRun={approvedRun} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    const sendBtns = screen.getAllByText(/Send All Queued/);
    fireEvent.click(sendBtns[0]);

    await waitFor(() => {
      const sendCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/send_queued'));
      expect(sendCalls.length).toBe(1);
    });

    // Toast should appear
    await waitFor(() => {
      expect(screen.getByText(/Sending 2 emails/)).toBeInTheDocument();
    });

    // Count should drop to 0 immediately (optimistic update)
    await waitFor(() => {
      const sendBtnsAfter = screen.getAllByText(/Send All Queued/);
      expect(sendBtnsAfter[0].textContent).toContain('(0)');
    });
  });

  it('send all queued count drops to 0 immediately', async () => {
    const approvedEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'approved', subject: 'Housing update' },
      { id: 2, user_id: 20, user_name: 'Mike Chen', user_email: 'mike@example.com', status: 'approved', subject: 'Safety news' },
      { id: 3, user_id: 30, user_name: 'Gian Vote', user_email: 'gian@example.com', status: 'approved', subject: 'Union bill' },
    ];
    const approvedRun = { ...mockRun, approved_count: 3 };
    // Detail fetch returns 'approved' (simulates stale backend response)
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(approvedEmails) });
      }
      if (url.includes('/send_queued')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sending' }) });
      }
      // Detail always returns 'approved' — simulates the race condition
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...mockDetail, status: 'approved' }) });
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<DigestReviewer {...defaultProps} digestRun={approvedRun} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    const sendBtns = screen.getAllByText(/Send All Queued/);
    // Verify it shows (3) before
    expect(sendBtns[0].textContent).toContain('(3)');

    fireEvent.click(sendBtns[0]);

    // After clicking, count must be 0 even though detail fetch returns 'approved'.
    // Wait for loadingAction to clear so button shows count instead of "Sending..."
    await waitFor(() => {
      const btnsAfter = screen.getAllByText(/Send All Queued/);
      expect(btnsAfter[0].textContent).toContain('(0)');
    });
  });

  it('e key does not focus editor when email is pending', async () => {
    const pendingEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'pending', subject: null },
    ];
    const pendingDetail = { ...mockDetail, status: 'pending' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(pendingEmails) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(pendingDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'e' });

    await new Promise(r => setTimeout(r, 50));
    // Editor textarea should NOT be focused for pending emails
    const textareas = document.querySelectorAll('textarea');
    textareas.forEach(ta => {
      expect(document.activeElement).not.toBe(ta);
    });
  });

  it('e key focuses editor when email is generated', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    // Wait for detail to load (generated status by default)
    await waitFor(() => {
      expect(screen.getByDisplayValue('Housing update')).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'e' });

    await new Promise(r => setTimeout(r, 50));
    // The body textarea should be focused
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
  });

  // ─── Send Single (Approve & Send) ─────────────────────────

  it('Approve & Send button calls send_single API', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Send/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Send/));

    await waitFor(() => {
      const sendCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/send_single'));
      expect(sendCalls.length).toBe(1);
    });
  });

  // ─── r key regenerate ──────────────────────────────────────

  it('r key calls regenerate API', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'r' });

    await waitFor(() => {
      const regenCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate'));
      expect(regenCalls.length).toBe(1);
    });
  });

  // ─── Rollback on approve failure ───────────────────────────

  it('rollback on approve failure shows error toast', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(filteredListResponse(url)) });
      }
      if (url.includes('/approve')) {
        return Promise.reject(new Error('Network error'));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'a' });

    // After failure, error toast should appear and Jane stays in the list
    await waitFor(() => {
      expect(screen.getByText(/Error approving/)).toBeInTheDocument();
    });

    // Jane should still be in the user list (sidebar)
    expect(screen.getAllByText('Jane Smith').length).toBeGreaterThanOrEqual(1);
  });

  // ─── Regenerate button click ───────────────────────────────

  it('per-email regenerate button calls API', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // Find the per-email "↻ Regenerate" button (not the bulk "Regenerate..." button)
      expect(screen.getByText('\u21BB Regenerate')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('\u21BB Regenerate'));

    await waitFor(() => {
      const regenCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate'));
      expect(regenCalls.length).toBe(1);
    });
  });

  // ─── Sidebar search & filter tests ────────────────────────────

  it('search filters email list by name', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
      expect(screen.getByText('Mike Chen')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'Jane' } });

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Smith');
      expect(sidebar!.textContent).not.toContain('Mike Chen');
    });
  });

  it('search filters email list by email', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'mike@' } });

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Mike Chen');
      expect(sidebar!.textContent).not.toContain('Jane Smith');
    });
  });

  it('"To Review" filter keeps queued (approved) emails visible, hides sent', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane (generated), Mike (generated), Sarah (approved) should all be visible
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Smith');
      expect(sidebar!.textContent).toContain('Mike Chen');
      expect(sidebar!.textContent).toContain('Sarah Lee');
    });
  });

  it('"All" filter shows all emails including approved', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });

    // Click "All" tab
    fireEvent.click(screen.getByText('All'));

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Smith');
      expect(sidebar!.textContent).toContain('Mike Chen');
      expect(sidebar!.textContent).toContain('Sarah Lee');
    });
  });

  // ─── j/k navigates only filtered list ─────────────────────────

  it('j/k navigates all "To Review" items including queued (approved)', async () => {
    // Default mockEmails: Jane (generated), Mike (generated), Sarah (approved)
    // "To Review" keeps approved items visible until sent. j/k walks all three.
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-1'); // Jane selected
    });

    // j → Mike (id:2, generated)
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-2');
    });

    // j → Sarah (id:3, approved — still visible in "To Review")
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-3');
    });

    // j again → end of list, stay on Sarah
    fireEvent.keyDown(window, { key: 'j' });
    await new Promise(r => setTimeout(r, 50));
    expect(window.location.hash).toBe('#email-3');

    // k → back to Mike
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      expect(window.location.hash).toBe('#email-2');
    });
  });

  // ─── Skip/polling removal on to_review filter ─────────────

  it('skip removes item from to_review sidebar and advances selection', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Jane Smith').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Chen').length).toBeGreaterThanOrEqual(1);
    });

    // Jane is selected (first item). Skip her with [x] key.
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Jane should be removed from sidebar on to_review filter
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).not.toContain('Jane Smith');
      // Mike should still be there and become selected
      expect(sidebar!.textContent).toContain('Mike Chen');
    });
  });

  it('send single keeps item as sending in sidebar', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Send$/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Send$/));

    await waitFor(() => {
      // Jane should still be in sidebar (sending stays visible in to_review)
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Smith');
    });
  });

  it('polling removes sent items from to_review sidebar', async () => {
    // Start with one sending email and one generated email
    const sendingEmails: EmailSummary[] = [
      { id: 1, user_id: 10, user_name: 'Jane Smith', user_email: 'jane@example.com', status: 'sending', subject: 'Housing update' },
      { id: 2, user_id: 20, user_name: 'Mike Chen', user_email: 'mike@example.com', status: 'generated', subject: null },
    ];
    const sendingDetail: EmailDetail = { ...mockDetail, status: 'sending' };
    const sentCounts = { to_review: 1, skipped: 0, sent: 1, all: 3 };

    let pollCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        pollCount++;
        if (pollCount >= 3) {
          // After a few polls, Jane is sent — the to_review server filter
          // excludes sent emails, so Jane is ABSENT from the response (not
          // present with status:'sent'). The frontend should detect the
          // missing email and remove it from the sidebar.
          const items = [
            { id: 2, user_id: 20, user_name: 'Mike Chen', user_email: 'mike@example.com', status: 'generated', subject: null },
          ];
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ items, counts: sentCounts }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: sendingEmails, counts: mockCounts }) });
      }
      // Detail endpoint
      return Promise.resolve({ ok: true, json: () => Promise.resolve(sendingDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Smith');
    });

    // Wait for polling to detect missing email → remove from to_review
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).not.toContain('Jane Smith');
      expect(sidebar!.textContent).toContain('Mike Chen');
    }, { timeout: 15000 });
  }, 20000);

  // ─── Mobile rendering ─────────────────────────────────────

  it('mobile: shows hamburger + info buttons, sidebar not inline', async () => {
    mockMatchMedia(true); // mobile
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('mobile-hamburger')).toBeInTheDocument();
      expect(screen.getByTestId('mobile-info')).toBeInTheDocument();
    });
    // Desktop sidebar should not be inline
    expect(document.querySelector('.w-60')).toBeNull();
  });

  it('mobile: shows Preview button instead of inline preview pane', async () => {
    mockMatchMedia(true); // mobile
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('mobile-preview-btn')).toBeInTheDocument();
    });
  });

  // ─── Article Selection Panel ──────────────────────────────

  it('renders Article Selection panel with article picks', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Article Selection/)).toBeInTheDocument();
    });

    // Should show article selections with reasons
    await waitFor(() => {
      expect(screen.getByTestId('article-selections')).toBeInTheDocument();
      expect(screen.getByText('User cares about YIMBY and housing reform')).toBeInTheDocument();
    });
  });

  it('renders relevance labels and personal references in Article Selection', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      // Relevance labels
      expect(screen.getByText(/high relevance/)).toBeInTheDocument();
      expect(screen.getByText(/medium relevance/)).toBeInTheDocument();
      expect(screen.getByText(/low relevance/)).toBeInTheDocument();
      // Personal references
      expect(screen.getByText(/why_join/)).toBeInTheDocument();
      expect(screen.getByText(/Scott Wiener/)).toBeInTheDocument();
      expect(screen.getByText(/What pushback on the ADU/)).toBeInTheDocument();
    });
  });

  it('handles empty post_data gracefully for Article Selection', async () => {
    const emptyPostDataDetail = { ...mockDetail, post_data: {}, personal_references: null };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/emails.json') && !url.match(/\/\d+\.json/)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(filteredListResponse(url)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyPostDataDetail) });
    });

    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    });
    // Article Selection should not render when no data
    expect(screen.queryByText(/Article Selection/)).not.toBeInTheDocument();
  });

  // ─── Bulk Regenerate Modal ────────────────────────────────

  it('Regenerate button appears in top bar', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-btn')).toBeInTheDocument();
    });
  });

  it('Regenerate button opens modal', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('bulk-regenerate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-modal')).toBeInTheDocument();
      expect(screen.getByText('Regenerate Digest')).toBeInTheDocument();
    });
  });

  it('Regenerate modal submits with correct scope params', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('bulk-regenerate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-modal')).toBeInTheDocument();
    });

    // Select "Generated and N more" scope
    const plusNRadio = screen.getByLabelText(/Generated and/);
    fireEvent.click(plusNRadio);

    // Change additional count
    const countInput = screen.getByTestId('additional-count-input');
    fireEvent.change(countInput, { target: { value: '25' } });

    // Submit
    const submitBtn = screen.getAllByText('Regenerate').find(b => b.closest('[data-testid="bulk-regenerate-modal"]'));
    if (submitBtn) fireEvent.click(submitBtn);

    await waitFor(() => {
      const regenCalls = fetchMock.mock.calls.filter((c: string[]) => c[0]?.includes('/regenerate'));
      expect(regenCalls.length).toBe(1);
      // Check the body contains correct params
      const body = JSON.parse(regenCalls[0][2]?.body);
      expect(body.scope).toBe('generated_plus_n');
      expect(body.additional_count).toBe(25);
    });
  });

  it('additional count input only enabled when Generated+N scope selected', async () => {
    render(<DigestReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('bulk-regenerate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('bulk-regenerate-modal')).toBeInTheDocument();
    });

    // Default scope is "generated" — count input should be disabled
    const countInput = screen.getByTestId('additional-count-input') as HTMLInputElement;
    expect(countInput.disabled).toBe(true);

    // Select "Generated and N more"
    const plusNRadio = screen.getByLabelText(/Generated and/);
    fireEvent.click(plusNRadio);
    expect(countInput.disabled).toBe(false);

    // Switch back to "All"
    const allRadio = screen.getByLabelText(/All — regenerate every/);
    fireEvent.click(allRadio);
    expect(countInput.disabled).toBe(true);
  });

  it('context panel includes Notes section when email is selected', async () => {
    render(<DigestReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Team Notes')).toBeInTheDocument();
    });
  });

  describe('Force Ready for Review', () => {
    const stuckRun: DigestRun = {
      ...mockRun,
      status: 'generating',
      total_count: 5,
      generated_count: 3,
      generation_started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      generation_completed_at: null,
    };

    it('shows the Force Ready button when generation appears stuck', async () => {
      render(<DigestReviewer {...defaultProps} digestRun={stuckRun} />);
      await waitFor(() => {
        expect(screen.getByTestId('force-ready-button')).toBeInTheDocument();
      });
    });

    it('POSTs to forceReadyUrl and transitions the run when confirmed', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      render(<DigestReviewer {...defaultProps} digestRun={stuckRun} />);

      const button = await screen.findByTestId('force-ready-button');
      fireEvent.click(button);

      await waitFor(() => {
        expect(apiFetchMock).toHaveBeenCalledWith(
          '/admin/digests/1/force_ready',
          'test-csrf-token',
          expect.objectContaining({ method: 'POST' })
        );
      });

      confirmSpy.mockRestore();
    });

    it('does nothing if the admin cancels the confirm dialog', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(<DigestReviewer {...defaultProps} digestRun={stuckRun} />);

      const button = await screen.findByTestId('force-ready-button');
      fireEvent.click(button);

      // Give async paths a tick to settle, then assert no call.
      await new Promise((r) => setTimeout(r, 0));
      const forceReadyCalls = apiFetchMock.mock.calls.filter((c) => String(c[0]).includes('/force_ready'));
      expect(forceReadyCalls.length).toBe(0);

      confirmSpy.mockRestore();
    });
  });
});
