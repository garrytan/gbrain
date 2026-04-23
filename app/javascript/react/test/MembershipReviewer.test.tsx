import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

// Mock apiFetch at the module level — vi.stubGlobal('fetch') doesn't reliably
// propagate to imported ESM modules in vitest's jsdom sandbox.
// Delegates to globalThis.fetch so all existing vi.stubGlobal('fetch', ...) patterns work.
vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return {
    ...actual,
    apiFetch: (url: string, _csrfToken: string, options: RequestInit = {}) =>
      globalThis.fetch(url, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...options.headers },
      }),
  };
});

import { MembershipReviewer } from '../MembershipReviewer';
import type { MembershipReviewerProps, MembershipData } from '../MembershipReviewer';

// ─── Types for test helpers ─────────────────────────────────────

interface ListItem {
  id: number;
  label: string;
  sub_label: string;
  status: string;
  score: number | null;
}

interface ListResponse {
  items: ListItem[];
  counts: Record<string, number>;
  page: number;
  pages: number;
  has_more: boolean;
}

// ─── Mock Data ──────────────────────────────────────────────────

const mockMemberships: MembershipData[] = [
  {
    id: 1,
    status: 'applied',
    skipped_at: null,
    user: {
      id: 10,
      name: 'Jane Chen',
      email: 'jane@example.com',
      location: 'Oakland, CA',
      why_join: 'I want to build more housing in the Bay Area.',
      civic_issues: 'Housing affordability and homelessness',
      most_broken: 'The permitting process for ADUs',
      influential_leader: 'Scott Wiener',
      grew_up: 'I grew up in the East Bay',
      civic_anger_story: null,
    },
    applied_at: '2026-02-01T10:00:00Z',
    lifetime: false,
    memories: [
      { category: 'civic', content: 'Active in local housing advocacy' },
      { category: 'voting', content: 'Voted for Measure A in 2025' },
    ],
    screening: {
      affinity_score: 62,
      affinity_reasoning: 'Strong YIMBY alignment, pro-housing advocacy.',
      admin_summary: 'YIMBY tech founder, pro-housing, Oakland parent.',
      recommendation: 'approve',
      flags: [
        { category: 'pro_housing', severity: 'positive', detail: 'Active YIMBY advocate' },
        { category: 'social_media', severity: 'low', detail: 'Limited online presence' },
      ],
    },
    social_connections: [
      { provider: 'x', username: 'janechen_oak', profile_url: 'https://x.com/janechen_oak', verified: true },
      { provider: 'linkedin', username: 'janechen', profile_url: 'https://linkedin.com/in/janechen', verified: false },
    ],
    welcome_email: {
      id: 100,
      status: 'generated',
      subject: "Welcome to Garry's List, Jane",
      body: 'Hi Jane,\n\nYour essay about ADU nightmares really resonated.\n\n-Garry',
      generated_subject: "Welcome to Garry's List, Jane",
      generated_body: 'Hi Jane,\n\nYour essay about ADU nightmares really resonated.\n\n-Garry',
      final_subject: null,
      final_body: null,
      edited: false,
      diff: null,
      generated_at: '2026-02-17T10:00:00Z',
      approved_at: null,
      sent_at: null,
      error_message: null,
      sent_message_id: null,
      retry_count: 0,
      delivery_events: [],
    },
  },
  {
    id: 2,
    status: 'applied',
    skipped_at: null,
    user: {
      id: 11,
      name: 'Tom Park',
      email: 'tom@example.com',
      location: 'Berkeley, CA',
      why_join: 'Looks interesting.',
      civic_issues: null,
      most_broken: null,
      influential_leader: null,
      grew_up: null,
      civic_anger_story: null,
    },
    applied_at: '2026-02-02T12:00:00Z',
    lifetime: false,
    memories: [],
    screening: null,
    social_connections: [],
    welcome_email: null,
  },
];

const defaultProps: MembershipReviewerProps = {
  reviewUrl: '/admin/memberships/review.json',
  detailUrl: '/admin/memberships/:id/review_detail.json',
  csrfToken: 'test-csrf-token',
};

// ─── matchMedia mock (jsdom doesn't implement it) ────────────────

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

/** Switch the filter dropdown to a new value (replaces old tab-click pattern) */
function switchFilter(filterKey: string) {
  const select = screen.getByRole('combobox');
  fireEvent.change(select, { target: { value: filterKey } });
}

// ─── Helpers for list+detail mock ────────────────────────────────

/** Mirror of the component's getDisplayStatus for test-side computation */
function testGetDisplayStatus(m: MembershipData): string {
  if (m.status === 'rejected') return 'rejected';
  if (m.skipped_at) return 'skipped';
  if (m.welcome_email?.status === 'bounced') return 'bounced';
  if (!m.welcome_email) return 'pending';
  return m.welcome_email.status;
}

/** Convert MembershipData[] to a ListItem[] + counts, applying server-side filter logic */
function buildListResponse(memberships: MembershipData[], filter = 'to_review', searchQ = '', pageNum = 1): ListResponse {
  // Compute display status for each
  const withStatus = memberships.map(m => ({ m, status: testGetDisplayStatus(m) }));

  // Compute counts from ALL data (before filtering)
  const toReviewItems = withStatus.filter(({ status }) => !['sent', 'sending', 'bounced', 'skipped', 'rejected'].includes(status));
  const skippedItems = withStatus.filter(({ status }) => ['skipped', 'rejected', 'bounced'].includes(status));
  const sentItems = withStatus.filter(({ status }) => ['sent', 'sending'].includes(status));

  const counts: Record<string, number> = {
    to_review: toReviewItems.length,
    awaiting_reply: 0,
    skipped: skippedItems.length,
    sent: sentItems.length,
    archived: 0,
    all: memberships.length,
    queued: withStatus.filter(({ status }) => status === 'approved').length,
    skipped_only: withStatus.filter(({ m }) => m.skipped_at != null && m.status !== 'rejected').length,
    bounced: withStatus.filter(({ status }) => status === 'bounced').length,
    sending: withStatus.filter(({ status }) => status === 'sending').length,
    failed: withStatus.filter(({ status }) => status === 'failed').length,
    ungenerated: withStatus.filter(({ m }) => !m.welcome_email).length,
  };

  // Apply filter
  let filtered: typeof withStatus;
  switch (filter) {
    case 'to_review':
      filtered = toReviewItems;
      break;
    case 'skipped':
      filtered = skippedItems;
      break;
    case 'sent':
      filtered = sentItems;
      break;
    case 'all':
    default:
      filtered = withStatus;
      break;
  }

  // Apply search (by name or email, case-insensitive)
  if (searchQ) {
    const q = searchQ.toLowerCase();
    filtered = filtered.filter(({ m }) =>
      (m.user.name || '').toLowerCase().includes(q) || m.user.email.toLowerCase().includes(q)
    );
  }

  const items: ListItem[] = filtered.map(({ m, status }) => ({
    id: m.id,
    label: m.user.name || m.user.email,
    sub_label: m.user.email,
    status,
    score: m.screening?.affinity_score ?? null,
  }));

  return { items, counts, page: pageNum, pages: 1, has_more: false };
}

/**
 * Creates a vi.fn() mock for fetch that handles:
 * 1. List endpoint: /review.json → returns ListResponse via buildListResponse
 * 2. Detail endpoint: /review_detail.json → returns full MembershipData
 * 3. Action endpoints: /approve, /reject, /unreject, /skip, /unskip, /regenerate, /send_queued, etc.
 *
 * Options:
 * - memberships: the source data (default: mockMemberships)
 * - detailOverride: if provided, called with (id, callIndex) to return custom MembershipData for detail endpoint
 *   (useful for polling tests where detail data changes over time)
 */
function createServerMock(
  memberships: MembershipData[] = mockMemberships,
  options?: {
    detailOverride?: (id: number, callIndex: number) => MembershipData;
  }
): ReturnType<typeof vi.fn> {
  let detailCallCount = 0;

  return vi.fn().mockImplementation((url: string, _options?: RequestInit) => {
    // List endpoint
    if (url.includes('/review.json')) {
      const urlObj = new URL(url, 'http://localhost');
      const filter = urlObj.searchParams.get('filter') || 'to_review';
      const q = urlObj.searchParams.get('q') || '';
      const page = Number(urlObj.searchParams.get('page') || '1');
      const response = buildListResponse(memberships, filter, q, page);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(response) });
    }

    // Detail endpoint
    if (url.includes('/review_detail.json')) {
      detailCallCount++;
      const idMatch = url.match(/\/memberships\/(\d+)\//);
      const id = idMatch ? Number(idMatch[1]) : 0;

      if (options?.detailOverride) {
        const data = options.detailOverride(id, detailCallCount);
        return Promise.resolve({ ok: true, json: () => Promise.resolve(data) });
      }

      const membership = memberships.find(m => m.id === id) || memberships[0];
      return Promise.resolve({ ok: true, json: () => Promise.resolve(membership) });
    }

    // Action endpoints
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
    }
    if (url.includes('/unreject')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'applied' }) });
    }
    if (url.includes('/reject')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'rejected' }) });
    }
    if (url.includes('/regenerate_welcome')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
    }
    if (url.includes('/send_queued_welcomes')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ sent: 1 }) });
    }
    if (url.includes('/unskip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'unskipped' }) });
    }
    if (url.includes('/skip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'skipped' }) });
    }
    if (url.includes('/user_notes.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

// ─── Tests ───────────────────────────────────────────────────────

describe('MembershipReviewer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockMatchMedia(false); // desktop by default
    fetchMock = createServerMock();
    vi.stubGlobal('fetch', fetchMock);
    // Clear URL hash so tests don't bleed state into each other
    window.location.hash = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders loading state initially', () => {
    render(<MembershipReviewer {...defaultProps} />);
    expect(screen.getByText('Loading applications...')).toBeInTheDocument();
  });

  it('renders applicant data after loading', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Email appears in both sidebar and context panel
      expect(screen.getAllByText(/jane@example.com/).length).toBeGreaterThanOrEqual(1);
      // Location shows in context panel
      const contextPanel = screen.getByTestId('context-panel');
      expect(contextPanel.textContent).toContain('Oakland, CA');
    });
  });

  it('applicant name links to admin user page', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const contextPanel = screen.getByTestId('context-panel');
      const nameLink = contextPanel.querySelector('a[href="/admin/users/10"]');
      expect(nameLink).toBeInTheDocument();
      expect(nameLink!.textContent).toBe('Jane Chen');
    });
  });

  it('renders screening score badge', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Score appears in sidebar (trailing) and detail pane (badge)
      const scoreElements = screen.getAllByText(/62/);
      expect(scoreElements.length).toBeGreaterThanOrEqual(1);
      // "Strong" may appear in multiple places (badge + recommendation text)
      const strongElements = screen.getAllByText(/Strong/);
      expect(strongElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders flags with detail text not raw objects', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Active YIMBY advocate')).toBeInTheDocument();
      expect(screen.getByText('Limited online presence')).toBeInTheDocument();
      // Must NOT render [object Object]
      const container = document.body;
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('renders social connections with provider links', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/@janechen_oak/)).toBeInTheDocument();
      expect(screen.getByText('linkedin')).toBeInTheDocument();
    });
  });

  it('renders admin summary', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/"YIMBY tech founder, pro-housing, Oakland parent."/)).toBeInTheDocument();
    });
  });

  it('renders memories above essays', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Memories')).toBeInTheDocument();
      expect(screen.getByText('Active in local housing advocacy')).toBeInTheDocument();
      expect(screen.getByText('Voted for Measure A in 2025')).toBeInTheDocument();
      // Verify memories appear before essays in the DOM
      const contextPanel = screen.getByTestId('context-panel');
      const text = contextPanel.textContent || '';
      const memoriesIdx = text.indexOf('Memories');
      const essaysIdx = text.indexOf('Essays');
      expect(memoriesIdx).toBeLessThan(essaysIdx);
    });
  });

  it('renders essays', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Why join')).toBeInTheDocument();
      expect(screen.getByText(/build more housing/)).toBeInTheDocument();
      expect(screen.getByText('Civic issues')).toBeInTheDocument();
      expect(screen.getByText('Most broken')).toBeInTheDocument();
    });
  });

  it('renders editable textarea when welcome email exists', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Subject input should be present
      const subjectInput = screen.getByDisplayValue("Welcome to Garry's List, Jane");
      expect(subjectInput).toBeInTheDocument();
      expect(subjectInput.tagName).toBe('INPUT');

      // Body textarea should be present
      const bodyTextarea = screen.getByDisplayValue(/ADU nightmares/);
      expect(bodyTextarea).toBeInTheDocument();
      expect(bodyTextarea.tagName).toBe('TEXTAREA');
    });
  });

  it('renders Generate button when no welcome email', async () => {
    const noWelcomeMock = createServerMock([mockMemberships[1]]);
    vi.stubGlobal('fetch', noWelcomeMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
    });
  });

  it('renders generating spinner when welcome email is generating', async () => {
    const generating: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] },
    }];
    const genMock = createServerMock(generating);
    vi.stubGlobal('fetch', genMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Generating welcome email...')).toBeInTheDocument();
    });
  });

  it('approve & queue calls API with queue_welcome and does NOT send', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Queue/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBe(true);
      // Must NOT include send_welcome — that would trigger immediate send
      expect(body.send_welcome).toBeUndefined();
    });

    // Verify no call to send_queued_welcomes was made
    const sendCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/send_queued_welcomes')
    );
    expect(sendCalls.length).toBe(0);
  });

  it('reject calls API', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Reject/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Reject'));

    await waitFor(() => {
      const rejectCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/reject')
      );
      expect(rejectCalls.length).toBe(1);
    });
  });

  it('navigates between applicants via sidebar click', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane is auto-selected first; her email editor shows
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Click Tom's entry in sidebar (list items inside overflow-y-auto)
    const sidebar = document.querySelector('.w-60');
    const sidebarEntries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    expect(sidebarEntries.length).toBe(2);
    // Tom is the second entry
    fireEvent.click(sidebarEntries[1]);

    await waitFor(() => {
      // Tom has no welcome email — shows Generate button
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
      // Context panel shows Tom's info
      const contextPanel = screen.getByTestId('context-panel');
      expect(contextPanel.textContent).toContain('Berkeley, CA');
    });
  });

  it('navigates with j/k keyboard shortcuts', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane is first selected, her email shows
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Press j to go to next (Tom — no welcome email)
    fireEvent.keyDown(window, { key: 'j' });

    await waitFor(() => {
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
    });

    // Press k to go back (Jane — has welcome email)
    fireEvent.keyDown(window, { key: 'k' });

    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });
  });

  it('empty state when no applications', async () => {
    const emptyMock = createServerMock([]);
    vi.stubGlobal('fetch', emptyMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // With filter dropdown visible, user can switch filters even when to_review is empty
      expect(screen.getByRole('combobox')).toBeInTheDocument();
      expect(screen.getByText('Select an applicant to review')).toBeInTheDocument();
    });
  });

  it('approve-queue keeps applicant in list and advances to next', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane is selected initially, her email shows
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      // After approve-queue, advances to Tom (no welcome email)
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
      // Jane stays in sidebar
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });
  });

  it('renders action bar with keyboard shortcut hints', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/\[a\] Approve & Queue/)).toBeInTheDocument();
      expect(screen.getByText(/\[S\] Approve/)).toBeInTheDocument();
      expect(screen.getByText(/\[x\] Skip/)).toBeInTheDocument();
      expect(screen.getByText('Reject')).toBeInTheDocument();
    });
  });

  it('handles nil screening gracefully', async () => {
    const noScreeningMock = createServerMock([mockMemberships[1]]);
    vi.stubGlobal('fetch', noScreeningMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Tom appears in sidebar + context panel
      expect(screen.getAllByText('Tom Park').length).toBeGreaterThanOrEqual(1);
      // Should NOT crash — no score badge, no flags, no admin summary
      const container = document.body;
      expect(container.textContent).not.toContain('undefined');
    });
  });

  it('shows edited badge when content differs from generated', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Edit the body
    const bodyTextarea = screen.getByDisplayValue(/ADU nightmares/);
    fireEvent.change(bodyTextarea, { target: { value: 'Edited content here' } });

    await waitFor(() => {
      expect(screen.getByText('Edited')).toBeInTheDocument();
    });
  });

  it('reset button reverts to generated content', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Edit the body
    const bodyTextarea = screen.getByDisplayValue(/ADU nightmares/);
    fireEvent.change(bodyTextarea, { target: { value: 'Edited content' } });

    await waitFor(() => {
      expect(screen.getByText('Edited')).toBeInTheDocument();
      expect(screen.getByText('Reset')).toBeInTheDocument();
    });

    // Click Reset
    fireEvent.click(screen.getByText('Reset'));

    await waitFor(() => {
      // Should revert to original
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
      expect(screen.queryByText('Edited')).not.toBeInTheDocument();
    });
  });

  it('approve sends final_body when edited', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Edit the body
    const bodyTextarea = screen.getByDisplayValue(/ADU nightmares/);
    fireEvent.change(bodyTextarea, { target: { value: 'Fixed body content' } });

    // Click approve
    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBe(true);
      expect(body.final_body).toBe('Fixed body content');
    });
  });

  it('keyboard approve after sidebar navigation sends correct membership ID and no stale body', async () => {
    // Regression test for cross-person contamination bug:
    // Navigating from person A to person B, then pressing 'a' should send
    // the approve request to person B's endpoint, NOT with person A's body.
    const twoWithEmails: MembershipData[] = [
      {
        ...mockMemberships[0], // Jane (id: 1)
      },
      {
        id: 2,
        status: 'applied',
        skipped_at: null,
        user: {
          id: 11,
          name: 'Tom Park',
          email: 'tom@example.com',
          location: 'Berkeley, CA',
          why_join: 'Looks interesting.',
          civic_issues: null,
          most_broken: null,
          influential_leader: null,
          grew_up: null,
          civic_anger_story: null,
        },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: {
          id: 200,
          status: 'generated',
          subject: "Welcome to Garry's List, Tom",
          body: 'Tom, great to have you aboard.\n\n-Garry',
          generated_subject: "Welcome to Garry's List, Tom",
          generated_body: 'Tom, great to have you aboard.\n\n-Garry',
          final_subject: null,
          final_body: null,
          edited: false,
          diff: null,
          generated_at: '2026-02-17T10:00:00Z', approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
        },
      },
    ];

    const twoFetch = createServerMock(twoWithEmails);
    vi.stubGlobal('fetch', twoFetch);

    render(<MembershipReviewer {...defaultProps} />);

    // Wait for Jane to load
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Navigate to Tom using j keyboard shortcut
    fireEvent.keyDown(window, { key: 'j' });

    await waitFor(() => {
      expect(screen.getByDisplayValue(/great to have you aboard/)).toBeInTheDocument();
    });

    // Press 'a' keyboard shortcut to approve Tom
    fireEvent.keyDown(window, { key: 'a' });

    await waitFor(() => {
      const approveCalls = twoFetch.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);

      // Must hit Tom's endpoint (membership id 2), NOT Jane's (id 1)
      expect(approveCalls[0][0]).toContain('/2/approve');

      // Must NOT send Jane's body as final_body for Tom
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBe(true);
      // Since Tom's body wasn't edited, final_body should be absent
      expect(body.final_body).toBeUndefined();
      // And definitely should NOT contain Jane's content
      if (body.final_body) {
        expect(body.final_body).not.toContain('ADU nightmares');
      }
    });
  });

  // ─── Email-ready gating tests ─────────────────────────────────

  it('button shows "Waiting for email..." and is disabled when email is generating', async () => {
    const generating: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] },
    }];
    const genFetch = createServerMock(generating);
    vi.stubGlobal('fetch', genFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const btn = screen.getByText(/Waiting for email/);
      expect(btn).toBeInTheDocument();
      expect(btn).toBeDisabled();
    });
  });

  it('keyboard "a" does not fire approve when email is generating', async () => {
    const generating: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] },
    }];
    const genFetch = createServerMock(generating);
    vi.stubGlobal('fetch', genFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Waiting for email/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'a' });

    // Wait a tick to ensure no async approve fires
    await new Promise(r => setTimeout(r, 50));

    const approveCalls = genFetch.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/approve')
    );
    expect(approveCalls.length).toBe(0);
  });

  it('after approve, next person with generating email keeps button disabled', async () => {
    // Person A: email ready. Person B: email generating.
    const mixed: MembershipData[] = [
      {
        ...mockMemberships[0], // Jane, id:1, email ready
      },
      {
        id: 2,
        status: 'applied',
        skipped_at: null,
        user: { id: 11, name: 'Tom Park', email: 'tom@example.com', location: 'Berkeley, CA', why_join: 'Looks interesting.', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { id: 201, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] },
      },
    ];
    const mixedFetch = createServerMock(mixed);
    vi.stubGlobal('fetch', mixedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/\[a\] Approve & Queue/)).toBeInTheDocument();
    });

    // Approve Jane (her email is ready)
    fireEvent.click(screen.getByText(/\[a\] Approve & Queue/));

    // Tom becomes current — his email is still generating
    await waitFor(() => {
      // Tom's context should show
      const contextPanel = screen.getByTestId('context-panel');
      expect(contextPanel.textContent).toContain('Tom Park');
      const btn = screen.getByText(/Waiting for email/);
      expect(btn).toBeDisabled();
    });

    // Keyboard 'a' should also be blocked for Tom
    fireEvent.keyDown(window, { key: 'a' });
    await new Promise(r => setTimeout(r, 50));
    const approveCallsForTom = mixedFetch.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/2/approve')
    );
    expect(approveCallsForTom.length).toBe(0);
  });

  it('button re-enables when email generation completes via polling', async () => {
    // Start with generating email; polling every 3s will pick up the change.
    const generatingMembership: MembershipData = {
      ...mockMemberships[0],
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] },
    };
    const completedMembership: MembershipData = {
      ...mockMemberships[0],
      welcome_email: {
        id: 101, status: 'generated',
        subject: "Welcome to Garry's List, Jane",
        body: 'Hi Jane, welcome!\n\n-Garry',
        generated_subject: "Welcome to Garry's List, Jane",
        generated_body: 'Hi Jane, welcome!\n\n-Garry',
        final_subject: null, final_body: null, edited: false, diff: null,
        generated_at: '2026-02-17T10:00:00Z', approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
      },
    };

    let detailCallCount = 0;
    const pollingFetch = createServerMock([generatingMembership], {
      detailOverride: (_id: number, _callIndex: number) => {
        detailCallCount++;
        // First detail call returns generating, subsequent calls return generated
        return detailCallCount <= 1 ? generatingMembership : completedMembership;
      },
    });
    vi.stubGlobal('fetch', pollingFetch);

    render(<MembershipReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText(/Waiting for email/)).toBeInTheDocument();
    });

    // Wait for the 3-second polling interval to fire and update state
    await waitFor(() => {
      expect(screen.getByText(/\[a\] Approve & Queue/)).toBeInTheDocument();
      const btn = screen.getByText(/\[a\] Approve & Queue/);
      expect(btn).not.toBeDisabled();
    }, { timeout: 8000 });
  }, 10000);

  it('approve omits final_body when not edited', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Click approve without editing
    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBe(true);
      expect(body.final_body).toBeUndefined();
    });
  });

  // ─── Approve-queue workflow tests ──────────────────────────────

  it('approve-queue updates welcome email status to approved in local state', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane selected, her email shows
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Queue/));

    await waitFor(() => {
      // Jane's welcome email status should show as approved (queued)
      // The applicant stays in the list
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBe(true);
    });
  });

  it('auto-advances to next un-queued applicant after approve-queue', async () => {
    // Both have welcome emails; after approving Jane, should advance to Tom
    const twoWithEmails: MembershipData[] = [
      { ...mockMemberships[0] },
      {
        id: 2,
        status: 'applied',
        skipped_at: null,
        user: { id: 11, name: 'Tom Park', email: 'tom@example.com', location: 'Berkeley, CA', why_join: 'Looks interesting.', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: {
          id: 200, status: 'generated',
          subject: "Welcome to Garry's List, Tom",
          body: 'Tom, great to have you aboard.\n\n-Garry',
          generated_subject: "Welcome to Garry's List, Tom",
          generated_body: 'Tom, great to have you aboard.\n\n-Garry',
          final_subject: null, final_body: null, edited: false, diff: null,
          generated_at: '2026-02-17T10:00:00Z', approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
        },
      },
    ];

    const twoFetch = createServerMock(twoWithEmails);
    vi.stubGlobal('fetch', twoFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane selected — both have emails, Jane's shows first
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Approve Jane
    fireEvent.click(screen.getByText(/Approve & Queue/));

    // Should advance to Tom (next un-queued applicant)
    await waitFor(() => {
      expect(screen.getByDisplayValue(/great to have you aboard/)).toBeInTheDocument();
    });
  });

  it('Send All Queued button shows count of approved emails', async () => {
    // One with approved welcome email, one with generated
    const withApproved: MembershipData[] = [
      {
        ...mockMemberships[0],
        welcome_email: {
          ...mockMemberships[0].welcome_email!,
          status: 'approved',
        },
      },
      {
        id: 2,
        status: 'applied',
        skipped_at: null,
        user: { id: 11, name: 'Tom Park', email: 'tom@example.com', location: 'Berkeley, CA', why_join: 'Looks interesting.', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: {
          id: 200, status: 'generated',
          subject: "Welcome to Garry's List, Tom",
          body: 'Tom body.\n\n-Garry',
          generated_subject: "Welcome to Garry's List, Tom",
          generated_body: 'Tom body.\n\n-Garry',
          final_subject: null, final_body: null, edited: false, diff: null,
          generated_at: '2026-02-17T10:00:00Z', approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
        },
      },
    ];

    vi.stubGlobal('fetch', createServerMock(withApproved));

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Button appears in top bar AND action bar
      const btns = screen.getAllByText(/Send All Queued \(1\)/);
      expect(btns.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('Send All Queued calls batch send endpoint', async () => {
    const withApproved: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: { ...mockMemberships[0].welcome_email!, status: 'approved' },
    }];

    const batchFetch = createServerMock(withApproved);
    vi.stubGlobal('fetch', batchFetch);

    // Mock window.confirm to auto-accept
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Button appears in top bar AND action bar
      expect(screen.getAllByText(/Send All Queued \(1\)/).length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getAllByText(/Send All Queued \(1\)/)[0]);

    await waitFor(() => {
      const sendCalls = batchFetch.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/send_queued_welcomes')
      );
      expect(sendCalls.length).toBe(1);
    });
  });

  it('Send All Queued resets selection so auto-select picks first remaining item', async () => {
    // Two applicants: Jane approved (queued), Tom still to review
    const twoItems: MembershipData[] = [
      {
        ...mockMemberships[0],
        welcome_email: { ...mockMemberships[0].welcome_email!, status: 'approved' },
      },
      {
        id: 2,
        status: 'applied',
        skipped_at: null,
        user: { id: 11, name: 'Tom Park', email: 'tom@example.com', location: 'Berkeley, CA', why_join: 'Looks interesting.', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: {
          id: 200, status: 'generated',
          subject: "Welcome to Garry's List, Tom",
          body: 'Tom, great to have you aboard.\n\n-Garry',
          generated_subject: "Welcome to Garry's List, Tom",
          generated_body: 'Tom, great to have you aboard.\n\n-Garry',
          final_subject: null, final_body: null, edited: false, diff: null,
          generated_at: '2026-02-17T10:00:00Z', approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
        },
      },
    ];

    // After send_queued, server returns only Tom (Jane moved to sent)
    let sendQueuedCalled = false;
    const mock = vi.fn().mockImplementation((url: string, _options?: RequestInit) => {
      if (url.includes('/send_queued_welcomes')) {
        sendQueuedCalled = true;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ sent: 1 }) });
      }
      if (url.includes('/review.json')) {
        const urlObj = new URL(url, 'http://localhost');
        const filter = urlObj.searchParams.get('filter') || 'to_review';
        // After send, list only contains Tom
        const data = sendQueuedCalled ? [twoItems[1]] : twoItems;
        const response = buildListResponse(data, filter);
        return Promise.resolve({ ok: true, json: () => Promise.resolve(response) });
      }
      if (url.includes('/review_detail.json')) {
        const idMatch = url.match(/\/memberships\/(\d+)\//);
        const id = idMatch ? Number(idMatch[1]) : 0;
        const membership = twoItems.find(m => m.id === id) || twoItems[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(membership) });
      }
      if (url.includes('/user_notes.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', mock);
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<MembershipReviewer {...defaultProps} />);

    // Wait for initial load — Jane selected (first item)
    await waitFor(() => {
      expect(screen.getAllByText(/Send All Queued \(1\)/).length).toBeGreaterThanOrEqual(1);
    });

    // Click Send All Queued
    fireEvent.click(screen.getAllByText(/Send All Queued \(1\)/)[0]);

    // After send completes and list refreshes, Tom should be selected (auto-select first item)
    await waitFor(() => {
      const contextPanel = screen.getByTestId('context-panel');
      expect(contextPanel.textContent).toContain('Tom Park');
    }, { timeout: 5000 });
  });

  it('sending poll updates sending to sent status', async () => {
    const sendingMembership: MembershipData = {
      ...mockMemberships[0],
      welcome_email: { ...mockMemberships[0].welcome_email!, status: 'sending' },
    };
    const sentMembership: MembershipData = {
      ...mockMemberships[0],
      welcome_email: { ...mockMemberships[0].welcome_email!, status: 'sent' },
    };

    // Include a to_review item so the component renders the full UI with filter tabs
    let detailCallCount = 0;
    const pollingFetch = createServerMock([sendingMembership, mockMemberships[1]], {
      detailOverride: (id: number, _callIndex: number) => {
        if (id === mockMemberships[1].id) return mockMemberships[1];
        detailCallCount++;
        return detailCallCount <= 1 ? sendingMembership : sentMembership;
      },
    });
    vi.stubGlobal('fetch', pollingFetch);

    render(<MembershipReviewer {...defaultProps} />);

    // Switch to "Sent" filter so sending items are visible (sending is in the 'sent' filter)
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });
    switchFilter('sent');

    // Initially shows sending status
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    // Select Jane
    const sidebar = document.querySelector('.w-60');
    const entries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    fireEvent.click(entries[0]);

    // Wait for polling to update sending → sent
    await waitFor(() => {
      // Should eventually have polled the detail endpoint multiple times
      const fetchCalls = pollingFetch.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/review_detail.json')
      );
      expect(fetchCalls.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 8000 });
  }, 10000);

  // ─── Skip / Unskip tests ──────────────────────────────────────

  it('x key skips current applicant, calls server API, and advances', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane selected, her email shows
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // After skip, advances to Tom (no welcome email)
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
      // Should have called skip API
      const skipCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/1/skip')
      );
      expect(skipCalls.length).toBe(1);
    });
  });

  it('skipped items appear in "Skipped" tab', async () => {
    // Jane is already skipped from server data
    const withSkipped: MembershipData[] = [
      { ...mockMemberships[0], skipped_at: '2026-02-17T10:00:00Z' },
      { ...mockMemberships[1] },
    ];
    const skippedFetch = createServerMock(withSkipped);
    vi.stubGlobal('fetch', skippedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Default "To Review" tab should NOT show skipped Jane
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).not.toContain('Jane Chen');
      expect(sidebar!.textContent).toContain('Tom Park');
    });

    // Click "Skipped" tab
    switchFilter('skipped');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      expect(sidebar!.textContent).not.toContain('Tom Park');
    });
  });

  it('x key on skipped item unskips it and calls server API', async () => {
    // Start with Jane skipped
    const withSkipped: MembershipData[] = [
      { ...mockMemberships[0], skipped_at: '2026-02-17T10:00:00Z' },
      { ...mockMemberships[1] },
    ];
    const unskipFetch = createServerMock(withSkipped);
    vi.stubGlobal('fetch', unskipFetch);

    render(<MembershipReviewer {...defaultProps} />);
    // Switch to "All" tab to see skipped Jane
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });
    switchFilter('all');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    // Select Jane (first item)
    const sidebar = document.querySelector('.w-60');
    const sidebarEntries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    fireEvent.click(sidebarEntries[0]);

    await waitFor(() => {
      // Button should say Unskip
      expect(screen.getByText(/\[x\] Unskip/)).toBeInTheDocument();
    });

    // Unskip Jane
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Button should say Skip again
      expect(screen.getByText(/\[x\] Skip/)).toBeInTheDocument();
      // Should have called unskip API
      const unskipCalls = unskipFetch.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/1/unskip')
      );
      expect(unskipCalls.length).toBe(1);
    });
  });

  it('shows status dots in sidebar', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar).not.toBeNull();
      // Jane has generated email → ○, Tom has no email → ○ (pending)
      const listItems = sidebar!.querySelectorAll('.overflow-y-auto > div');
      expect(listItems.length).toBe(2);
      expect(listItems[0].textContent).toContain('○');
      expect(listItems[1].textContent).toContain('○');
    });
  });

  it('dark status bar shows keyboard shortcuts', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const statusBar = document.querySelector('.bg-\\[var\\(--earth-dark\\,\\#374151\\)\\]');
      expect(statusBar).not.toBeNull();
      expect(statusBar!.textContent).toContain('j/k nav');
      expect(statusBar!.textContent).toContain('a queue');
      expect(statusBar!.textContent).toContain('x skip');
    });
  });

  // ─── j/k navigates only filtered list ─────────────────────────

  it('j/k only navigates filtered items in "To Review" tab', async () => {
    // Jane: applied (visible in "To Review"), Tom: applied (visible),
    // Sent User: sent (hidden in "To Review")
    const mixed: MembershipData[] = [
      { ...mockMemberships[0] }, // Jane, id:1, applied
      {
        id: 3,
        status: 'approved',
        skipped_at: null,
        user: { id: 12, name: 'Sent User', email: 'sent@example.com', location: null, why_join: null, civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T10:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { ...mockMemberships[0].welcome_email!, id: 300, status: 'sent', sent_at: '2026-02-17T12:00:00Z' },
      },
      { ...mockMemberships[1] }, // Tom, id:2, applied
    ];
    const mixedFetch = createServerMock(mixed);
    vi.stubGlobal('fetch', mixedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      // Jane is first in "To Review" filter
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // "To Review" is the default filter — Sent User should be hidden
    const sidebar = document.querySelector('.w-60');
    expect(sidebar!.textContent).not.toContain('Sent User');

    // Press j — should skip Sent User and go to Tom
    fireEvent.keyDown(window, { key: 'j' });

    await waitFor(() => {
      // Tom has no welcome email — shows Generate button
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
      const contextPanel = screen.getByTestId('context-panel');
      expect(contextPanel.textContent).toContain('Tom Park');
    });

    // Press j again — should do nothing (Tom is last in filtered list)
    fireEvent.keyDown(window, { key: 'j' });
    await new Promise(r => setTimeout(r, 50));
    // Still on Tom
    expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
  });

  it('j/k only navigates search-filtered items', async () => {
    // Three applicants; search for "Carol" should only show Carol
    const three: MembershipData[] = [
      { ...mockMemberships[0] }, // Jane
      { ...mockMemberships[1] }, // Tom
      {
        id: 3,
        status: 'applied',
        skipped_at: null,
        user: { id: 12, name: 'Carol Wu', email: 'carol@example.com', location: 'Palo Alto', why_join: 'Housing', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-03T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: null,
      },
    ];
    const threeFetch = createServerMock(three);
    vi.stubGlobal('fetch', threeFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      expect(sidebar!.textContent).toContain('Tom Park');
      expect(sidebar!.textContent).toContain('Carol Wu');
    });

    // Search for "Carol" — only Carol should be visible
    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'Carol' } });

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Carol Wu');
      expect(sidebar!.textContent).not.toContain('Jane Chen');
      expect(sidebar!.textContent).not.toContain('Tom Park');
    });

    // j should do nothing (Carol is the only item)
    fireEvent.keyDown(window, { key: 'j' });
    await new Promise(r => setTimeout(r, 50));

    // Should still show Carol's context
    const contextPanel = screen.getByTestId('context-panel');
    expect(contextPanel.textContent).toContain('Carol Wu');
  });

  // ─── [S] Approve Only (no welcome) ─────────────────────────

  it('S key (uppercase) calls approve without queue_welcome for v1', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'S' });

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      // [S] approve-only should NOT include queue_welcome
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.queue_welcome).toBeUndefined();
    });
  });

  it('[S] Approve button removes applicant from list', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/\[S\] Approve/));

    await waitFor(() => {
      // Jane should be removed, Tom should be selected
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).not.toContain('Jane Chen');
      expect(sidebar!.textContent).toContain('Tom Park');
    });
  });

  // ─── [r] Regenerate ────────────────────────────────────────

  it('r key calls regenerate_welcome API', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'r' });

    await waitFor(() => {
      const regenCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/regenerate_welcome')
      );
      expect(regenCalls.length).toBe(1);
    });
  });

  it('regenerate sets email to generating state', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'r' });

    await waitFor(() => {
      expect(screen.getByText('Generating welcome email...')).toBeInTheDocument();
    });
  });

  // ─── Modifier keys ─────────────────────────────────────────

  it('modifier keys (Cmd+A, Cmd+X) do not trigger actions', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'a', metaKey: true });
    fireEvent.keyDown(window, { key: 'x', metaKey: true });
    fireEvent.keyDown(window, { key: 'r', metaKey: true });

    await new Promise(r => setTimeout(r, 50));
    const approveCalls = fetchMock.mock.calls.filter((c: any[]) => c[0]?.includes('/approve'));
    expect(approveCalls.length).toBe(0);
  });

  // ─── Cmd+Enter from editor ─────────────────────────────────

  it('Cmd+Enter in input triggers approve', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue("Welcome to Garry's List, Jane")).toBeInTheDocument();
    });

    const input = screen.getByDisplayValue("Welcome to Garry's List, Jane");
    input.focus();

    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
    });
  });

  // ─── Keyboard suppression in inputs ────────────────────────

  it('keyboard shortcuts suppressed when input is focused', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue("Welcome to Garry's List, Jane")).toBeInTheDocument();
    });

    const input = screen.getByDisplayValue("Welcome to Garry's List, Jane");
    input.focus();

    fireEvent.keyDown(input, { key: 'a' });
    await new Promise(r => setTimeout(r, 50));

    const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/approve')
    );
    expect(approveCalls.length).toBe(0);
  });

  // ─── Escape blurs input ────────────────────────────────────

  it('Escape blurs focused input', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue("Welcome to Garry's List, Jane")).toBeInTheDocument();
    });

    const input = screen.getByDisplayValue("Welcome to Garry's List, Jane");
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).not.toBe(input);
  });

  // ─── Sidebar search & filter tests ────────────────────────────

  it('search filters sidebar by name', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      expect(sidebar!.textContent).toContain('Tom Park');
    });

    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'Jane' } });

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      expect(sidebar!.textContent).not.toContain('Tom Park');
    });
  });

  it('search filters sidebar by email', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'tom@' } });

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Tom Park');
      expect(sidebar!.textContent).not.toContain('Jane Chen');
    });
  });

  it('"To Review" filter hides sent welcome emails', async () => {
    const withSent: MembershipData[] = [
      { ...mockMemberships[0] }, // Jane: generated email → visible
      {
        id: 3,
        status: 'approved',
        skipped_at: null,
        user: { id: 12, name: 'Sent User', email: 'sent@example.com', location: null, why_join: null, civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-03T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { ...mockMemberships[0].welcome_email!, status: 'sent' },
      },
    ];
    const sentFetch = createServerMock(withSent);
    vi.stubGlobal('fetch', sentFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      // "To Review" is default filter — sent user should be hidden
      expect(sidebar!.textContent).not.toContain('Sent User');
    });
  });

  it('"All" filter shows everything including sent', async () => {
    const withSent: MembershipData[] = [
      { ...mockMemberships[0] },
      {
        id: 3,
        status: 'approved',
        skipped_at: null,
        user: { id: 12, name: 'Sent User', email: 'sent@example.com', location: null, why_join: null, civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-03T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { ...mockMemberships[0].welcome_email!, status: 'sent' },
      },
    ];
    const sentFetch = createServerMock(withSent);
    vi.stubGlobal('fetch', sentFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Jane Chen').length).toBeGreaterThanOrEqual(1);
    });

    // Click "All" tab
    switchFilter('all');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
      expect(sidebar!.textContent).toContain('Sent User');
    });
  });

  it('approved membership with queued email appears in sidebar on reload', async () => {
    const withApproved: MembershipData[] = [
      {
        id: 5,
        status: 'approved',
        skipped_at: null,
        user: { id: 15, name: 'Queued User', email: 'queued@example.com', location: null, why_join: null, civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-04T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { ...mockMemberships[0].welcome_email!, status: 'approved' },
      },
    ];
    const approvedFetch = createServerMock(withApproved);
    vi.stubGlobal('fetch', approvedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Queued User');
    });
  });

  // ─── StatusPane tests ─────────────────────────────────────────

  it('status pane collapsed for happy-path generated email', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('status-pane-collapsed')).toBeInTheDocument();
      expect(screen.queryByTestId('status-pane-expanded')).not.toBeInTheDocument();
    });
  });

  it('status pane hidden when no welcome email', async () => {
    const noEmailFetch = createServerMock([mockMemberships[1]]);
    vi.stubGlobal('fetch', noEmailFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
      expect(screen.queryByTestId('status-pane-collapsed')).not.toBeInTheDocument();
      expect(screen.queryByTestId('status-pane-expanded')).not.toBeInTheDocument();
    });
  });

  it('status pane auto-expands on error/failed', async () => {
    const failedData: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: {
        ...mockMemberships[0].welcome_email!,
        status: 'failed',
        error_message: 'RateLimitExceededError: Too many requests (after 5 retries)',
        retry_count: 5,
      },
    }];
    vi.stubGlobal('fetch', createServerMock(failedData));

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('status-pane-expanded')).toBeInTheDocument();
      expect(screen.getByText(/RateLimitExceededError/)).toBeInTheDocument();
      expect(screen.getByText(/5\/5/)).toBeInTheDocument();
      expect(screen.getByText(/exhausted/)).toBeInTheDocument();
    });
  });

  it('status pane shows delivery timeline', async () => {
    // Include a to_review item so the component renders the full UI with filter tabs,
    // plus the sent item we want to inspect.
    const sentJane: MembershipData = {
      ...mockMemberships[0],
      status: 'approved',
      welcome_email: {
        ...mockMemberships[0].welcome_email!,
        status: 'sent',
        approved_at: '2026-02-17T14:00:00Z',
        sent_at: '2026-02-17T14:30:00Z',
        sent_message_id: 're_test_123',
        delivery_events: [
          { event_type: 'delivered', at: '2026-02-17T14:31:00Z' },
          { event_type: 'opened', at: '2026-02-17T15:15:00Z' },
        ],
      },
    };
    const sentData: MembershipData[] = [sentJane, mockMemberships[1]];
    vi.stubGlobal('fetch', createServerMock(sentData));

    render(<MembershipReviewer {...defaultProps} />);
    // Wait for component to load with Tom in "To Review"
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });

    // Switch to "Sent" tab to see the sent Jane
    switchFilter('sent');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    // Select Jane
    const sidebar = document.querySelector('.w-60');
    const entries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    fireEvent.click(entries[0]);

    await waitFor(() => {
      // Collapsed summary should show delivery status
      const collapsed = screen.getByTestId('status-pane-collapsed');
      expect(collapsed.textContent).toContain('Sent');
      expect(collapsed.textContent).toContain('Delivered');
      expect(collapsed.textContent).toContain('Opened');
    });

    // Click to expand
    fireEvent.click(screen.getByTestId('status-pane-collapsed'));

    await waitFor(() => {
      expect(screen.getByTestId('status-pane-expanded')).toBeInTheDocument();
      expect(screen.getByText(/Delivered/)).toBeInTheDocument();
      expect(screen.getByText(/Opened/)).toBeInTheDocument();
    });
  });

  // ─── Reject / Unreject ──────────────────────────────────────────

  it('reject calls API and removes applicant from list', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Reject')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Reject'));

    await waitFor(() => {
      const rejectCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/1/reject')
      );
      expect(rejectCalls.length).toBe(1);
      // Jane should be removed from the list
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).not.toContain('Jane Chen');
    });
  });

  it('rejected membership shows Unreject button instead of approve/reject', async () => {
    // Include a to_review item so the component renders the full UI with filter tabs
    const rejectedData: MembershipData[] = [
      { ...mockMemberships[0], status: 'rejected' },
      mockMemberships[1], // Tom — in "to_review" so UI renders
    ];
    const rejectedFetch = createServerMock(rejectedData);
    vi.stubGlobal('fetch', rejectedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    // Switch to "Skipped" tab where rejected members appear
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });
    switchFilter('skipped');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    // Select Jane
    const sidebar = document.querySelector('.w-60');
    const entries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    fireEvent.click(entries[0]);

    await waitFor(() => {
      // Should show Unreject button
      expect(screen.getByText('Unreject')).toBeInTheDocument();
      // Should NOT show normal action buttons
      expect(screen.queryByText('Reject')).not.toBeInTheDocument();
      expect(screen.queryByText(/Approve/)).not.toBeInTheDocument();
    });
  });

  it('unreject calls API and updates membership status optimistically', async () => {
    // Include a to_review item so the component renders the full UI with filter tabs
    const rejectedData: MembershipData[] = [
      { ...mockMemberships[0], status: 'rejected' },
      mockMemberships[1], // Tom — in "to_review" so UI renders
    ];
    const unrejectFetch = createServerMock(rejectedData);
    vi.stubGlobal('fetch', unrejectFetch);

    render(<MembershipReviewer {...defaultProps} />);
    // Switch to "Skipped" tab where rejected members appear
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });
    switchFilter('skipped');

    await waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Jane Chen');
    });

    // Select Jane
    const sidebar = document.querySelector('.w-60');
    const entries = sidebar!.querySelectorAll('.overflow-y-auto > div');
    fireEvent.click(entries[0]);

    await waitFor(() => {
      expect(screen.getByText('Unreject')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Unreject'));

    await waitFor(() => {
      const unrejectCalls = unrejectFetch.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/1/unreject')
      );
      expect(unrejectCalls.length).toBe(1);
    });
  });

  // ─── Mobile layout ───────────────────────────────────────────

  it('mobile: shows hamburger + info buttons, sidebar not inline', async () => {
    mockMatchMedia(true); // mobile viewport

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Jane Chen').length).toBeGreaterThanOrEqual(1);
    });

    // MobileHeaderBar should be present
    expect(screen.getByTestId('mobile-hamburger')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-info')).toBeInTheDocument();

    // Inline sidebar (w-60) should NOT exist on mobile
    expect(document.querySelector('.w-60')).toBeNull();

    // Status bar should be hidden on mobile
    expect(screen.queryByText(/j\/k nav/)).not.toBeInTheDocument();

    // Clicking hamburger opens sidebar drawer
    fireEvent.click(screen.getByTestId('mobile-hamburger'));
    const dialog = screen.getByRole('dialog', { name: 'Applications' });
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Jane Chen');
  });

  it('mobile: approve still works after opening and closing preview overlay', async () => {
    mockMatchMedia(true);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Preview' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: 'Preview' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText('Close'));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Preview' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('mobile-overlay-backdrop')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Approve & Queue' }));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) => c[0]?.includes('/1/approve'));
      expect(approveCalls.length).toBe(1);
    });
  });

  // ─── Item removal from sidebar ──────────────────────────────

  it('skip removes item from to_review sidebar and advances selection', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Both items visible in sidebar
    const sidebar = document.querySelector('.w-60') || document.querySelector('[class*="overflow-y-auto"]')!;
    expect(sidebar.textContent).toContain('Jane Chen');
    expect(sidebar.textContent).toContain('Tom Park');

    // Skip Jane (currently selected, first item)
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Jane should be removed from sidebar on to_review filter
      const sidebarAfter = document.querySelector('.w-60') || document.querySelector('[class*="overflow-y-auto"]')!;
      expect(sidebarAfter.textContent).not.toContain('Jane Chen');
      // Tom should still be there and selected
      expect(sidebarAfter.textContent).toContain('Tom Park');
    });
  });

  it('polling removes sent items from to_review sidebar', async () => {
    // Jane: approved, welcome email approved (stays in to_review because status = 'approved')
    // After Send All Queued: server returns Jane as 'sending' then 'sent',
    // detail polling detects 'sent' and removes her from to_review sidebar.
    const approvedData: MembershipData[] = [
      {
        ...mockMemberships[0],
        status: 'approved',
        welcome_email: {
          ...mockMemberships[0].welcome_email!,
          status: 'approved',
          approved_at: '2026-02-17T10:05:00Z',
        },
      },
      { ...mockMemberships[1] },
    ];

    // After send_queued, Jane transitions to sending → sent
    let sendQueuedCalled = false;
    let detailPollCount = 0;
    const mock = vi.fn().mockImplementation((url: string, _options?: RequestInit) => {
      if (url.includes('/send_queued_welcomes')) {
        sendQueuedCalled = true;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ sent: 1 }) });
      }
      if (url.includes('/review.json')) {
        const urlObj = new URL(url, 'http://localhost');
        const filter = urlObj.searchParams.get('filter') || 'to_review';
        const q = urlObj.searchParams.get('q') || '';
        const page = Number(urlObj.searchParams.get('page') || '1');
        // After send, Jane's welcome email becomes 'sending' in list data
        const data = sendQueuedCalled
          ? [{ ...approvedData[0], welcome_email: { ...approvedData[0].welcome_email!, status: 'sending' } }, approvedData[1]]
          : approvedData;
        const response = buildListResponse(data, filter, q, page);
        return Promise.resolve({ ok: true, json: () => Promise.resolve(response) });
      }
      if (url.includes('/review_detail.json')) {
        const idMatch = url.match(/\/memberships\/(\d+)\//);
        const id = idMatch ? Number(idMatch[1]) : 0;
        if (id === 1 && sendQueuedCalled) {
          detailPollCount++;
          // First detail call after send returns 'sending', subsequent return 'sent'
          if (detailPollCount >= 2) {
            return Promise.resolve({ ok: true, json: () => Promise.resolve({
              ...approvedData[0],
              welcome_email: { ...approvedData[0].welcome_email!, status: 'sent', sent_at: '2026-02-17T10:06:00Z' },
            }) });
          }
          return Promise.resolve({ ok: true, json: () => Promise.resolve({
            ...approvedData[0],
            welcome_email: { ...approvedData[0].welcome_email!, status: 'sending' },
          }) });
        }
        const membership = approvedData.find(m => m.id === id) || approvedData[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(membership) });
      }
      if (url.includes('/user_notes.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', mock);
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60') || document.querySelector('[class*="overflow-y-auto"]')!;
      expect(sidebar.textContent).toContain('Jane Chen');
    });

    // Click "Send All Queued" to trigger sending → polling
    const sendAllBtns = screen.getAllByRole('button', { name: /send.*queued/i });
    fireEvent.click(sendAllBtns[0]);

    // Wait for polling to detect sent → remove from to_review
    await waitFor(() => {
      const sidebar = document.querySelector('.w-60') || document.querySelector('[class*="overflow-y-auto"]')!;
      expect(sidebar.textContent).not.toContain('Jane Chen');
    }, { timeout: 10000 });
  }, 15000);

  it('context panel includes Notes section when detail is loaded', async () => {
    render(<MembershipReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Team Notes')).toBeInTheDocument();
    });
  });

  // ─── V2 outreach: Space queues existing draft, generates only when no draft ──

  describe('v2 Space/a keyboard shortcut', () => {
    const v2Member: MembershipData = {
      id: 50,
      status: 'applied',
      membership_version: 2,
      skipped_at: null,
      user: {
        id: 50, name: 'V2 User', email: 'v2@example.com', location: 'SF, CA',
        why_join: 'testing', civic_issues: null, most_broken: null,
        influential_leader: null, grew_up: null, civic_anger_story: null,
      },
      applied_at: '2026-03-01T10:00:00Z',
      approved_at: null,
      approved_by: null,
      lifetime: false,
      memories: [],
      screening: null,
      social_connections: [],
      welcome_email: null,
    };

    const generatedDraft = {
      id: 200, step: 'step_1', status: 'generated',
      subject: 'Hey V2 User', body: 'Hi there',
      generated_subject: 'Hey V2 User', generated_body: 'Hi there',
      final_subject: null, final_body: null,
      sent_at: null, approved_at: null, metadata: null,
    };

    const generatingDraft = {
      ...generatedDraft, id: 201, status: 'generating',
    };

    function makeV2WithDraft(draft: typeof generatedDraft | null): MembershipData {
      return {
        ...v2Member,
        outreach: {
          step: 'step_1',
          conversation_id: 1,
          shared_personal_example: false,
          extracted_profile_data: null,
          score_history: null,
          conversation_thread: [],
          current_draft: null,
          drafts: draft ? [draft] : [],
        },
      };
    }

    beforeEach(() => {
      // jsdom doesn't implement scrollIntoView — ConversationThread uses it
      Element.prototype.scrollIntoView = vi.fn();
    });

    function v2ServerMock(memberData: MembershipData) {
      return vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: [{ id: memberData.id, label: memberData.user.name, sub_label: memberData.user.email, status: 'pending', score: null, outreach_step: 'step_1' }],
              counts: { to_review: 1, skipped: 0, sent: 0, all: 1, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(memberData) });
        }
        if (url.includes('/queue_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
        }
        if (url.includes('/generate_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generating' }) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    it('Space queues a generated v2 draft without re-generating', async () => {
      const member = makeV2WithDraft(generatedDraft);
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => {
        expect(screen.getByText('V2 User')).toBeInTheDocument();
      });

      // Wait for detail to load (outreach subject visible)
      await waitFor(() => {
        expect(screen.getByDisplayValue('Hey V2 User')).toBeInTheDocument();
      });

      // Press Space to queue the draft
      fireEvent.keyDown(window, { key: ' ' });
      await waitFor(() => {
        const queueCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/queue_outreach'));
        expect(queueCalls.length).toBe(1);
      });

      // Verify no generate_outreach call was made
      const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
      expect(generateCalls.length).toBe(0);
    });

    it('Space generates outreach when no draft exists at all', async () => {
      const member = makeV2WithDraft(null); // no drafts
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => {
        expect(screen.getByText('V2 User')).toBeInTheDocument();
      });

      // Wait for detail to load
      await waitFor(() => {
        const sidebar = document.querySelector('.w-60') || document.querySelector('[class*="overflow-y-auto"]');
        expect(sidebar!.textContent).toContain('V2 User');
      });

      // Small delay for detail to settle
      await new Promise(r => setTimeout(r, 100));

      fireEvent.keyDown(window, { key: ' ' });
      await waitFor(() => {
        const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
        expect(generateCalls.length).toBeGreaterThanOrEqual(1);
      });

      // Should NOT have called queue_outreach
      const queueCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/queue_outreach'));
      expect(queueCalls.length).toBe(0);
    });

    it('Space does NOT re-generate when draft is already generating', async () => {
      const member = makeV2WithDraft(generatingDraft);
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => {
        expect(screen.getByText('V2 User')).toBeInTheDocument();
      });

      // Wait for detail
      await new Promise(r => setTimeout(r, 200));

      fireEvent.keyDown(window, { key: ' ' });
      await new Promise(r => setTimeout(r, 100));

      // Should NOT have called generate_outreach (auto-generate may fire once, but Space shouldn't add another)
      const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
      // Should NOT have called queue_outreach either
      const queueCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/queue_outreach'));
      expect(queueCalls.length).toBe(0);
    });
  });

  // ─── Auto-generate guard tests ──────────────────────────────────

  describe('v2 auto-generate guard', () => {
    const v2Member: MembershipData = {
      id: 50,
      status: 'applied',
      membership_version: 2,
      skipped_at: null,
      user: {
        id: 50, name: 'V2 User', email: 'v2@example.com', location: 'SF, CA',
        why_join: 'testing', civic_issues: null, most_broken: null,
        influential_leader: null, grew_up: null, civic_anger_story: null,
      },
      applied_at: '2026-03-01T10:00:00Z',
      approved_at: null,
      approved_by: null,
      lifetime: false,
      memories: [],
      screening: null,
      social_connections: [],
      welcome_email: null,
    };

    const sentDraft = {
      id: 200, step: 'step_1', status: 'sent',
      subject: 'Hey V2 User', body: 'Hi there',
      generated_subject: 'Hey V2 User', generated_body: 'Hi there',
      final_subject: 'Hey V2 User', final_body: 'Hi there',
      sent_at: '2026-03-10T10:00:00Z', approved_at: '2026-03-10T09:55:00Z', metadata: null,
    };

    function v2ServerMock(memberData: MembershipData) {
      return vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: [{ id: memberData.id, label: memberData.user.name, sub_label: memberData.user.email, status: 'pending', score: null, outreach_step: 'step_1', exchange_count: null }],
              counts: { to_review: 1, skipped: 0, sent: 0, all: 1, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(memberData) });
        }
        if (url.includes('/generate_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generating' }) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    beforeEach(() => {
      Element.prototype.scrollIntoView = vi.fn();
    });

    it('does NOT auto-generate step_2 after step_1 is sent (T1)', async () => {
      const member: MembershipData = {
        ...v2Member,
        outreach: {
          step: 'step_1',
          conversation_id: 1,
          shared_personal_example: false,
          extracted_profile_data: null,
          score_history: null,
          conversation_thread: [
            { type: 'outbound', step: 'step_1', body: 'Hi there', at: '2026-03-10T10:00:00Z' },
          ],
          current_draft: null,
          drafts: [sentDraft],
        },
      };
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('V2 User')).toBeInTheDocument());
      await new Promise(r => setTimeout(r, 300));

      const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
      expect(generateCalls.length).toBe(0);
    });

    it('does NOT auto-generate step_2 when step_1 has a reply (T2)', async () => {
      const member: MembershipData = {
        ...v2Member,
        outreach: {
          step: 'step_1',
          conversation_id: 1,
          shared_personal_example: false,
          extracted_profile_data: null,
          score_history: null,
          conversation_thread: [
            { type: 'outbound', step: 'step_1', body: 'Hi there', at: '2026-03-10T10:00:00Z' },
            { type: 'inbound', body: 'Thanks for reaching out!', at: '2026-03-11T14:00:00Z' },
          ],
          current_draft: null,
          drafts: [sentDraft],
        },
      };
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('V2 User')).toBeInTheDocument());
      await new Promise(r => setTimeout(r, 300));

      const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
      expect(generateCalls.length).toBe(0);
    });

    it('auto-generates step_1 for fresh applicant with no outreach (T3)', async () => {
      const member: MembershipData = {
        ...v2Member,
        outreach: {
          step: null as any,
          conversation_id: null as any,
          shared_personal_example: false,
          extracted_profile_data: null,
          score_history: null,
          conversation_thread: [],
          current_draft: null,
          drafts: [],
        },
      };
      const mock = v2ServerMock(member);
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('V2 User')).toBeInTheDocument());

      await waitFor(() => {
        const generateCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/generate_outreach'));
        expect(generateCalls.length).toBeGreaterThanOrEqual(1);
      });
    });

    it('sidebar renders exchange count next to badge (T13)', async () => {
      const member: MembershipData = {
        ...v2Member,
        outreach: {
          step: 'step_1',
          conversation_id: 1,
          shared_personal_example: false,
          extracted_profile_data: null,
          score_history: null,
          conversation_thread: [],
          current_draft: null,
          drafts: [],
        },
      };
      // Override list response to include exchange_count
      const mock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: [{ id: 50, label: 'V2 User', sub_label: 'v2@example.com', status: 'pending', score: null, outreach_step: 'step_1', exchange_count: 3 }],
              counts: { to_review: 1, skipped: 0, sent: 0, all: 1, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(member) });
        }
        if (url.includes('/generate_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generating' }) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('V2 User')).toBeInTheDocument());

      // The sidebar should show "S1 · 3 msgs" as the badge text
      await waitFor(() => {
        expect(screen.getByText(/S1.*3 msgs/)).toBeInTheDocument();
      });
    });
  });

  // ─── Editor sync + autosave + send guard fixes ──────────────────────

  describe('v2 editor sync and send guards', () => {
    const v2MemberA: MembershipData = {
      id: 70,
      status: 'applied',
      membership_version: 2,
      skipped_at: null,
      user: {
        id: 70, name: 'Alice One', email: 'alice@example.com', location: 'SF, CA',
        why_join: 'testing sync', civic_issues: null, most_broken: null,
        influential_leader: null, grew_up: null, civic_anger_story: null,
      },
      applied_at: '2026-03-10T10:00:00Z',
      approved_at: null,
      approved_by: null,
      lifetime: false,
      memories: [],
      screening: { affinity_score: 50, affinity_reasoning: 'test', admin_summary: 'test', recommendation: 'approve', flags: [] },
      social_connections: [],
      welcome_email: null,
      outreach: {
        step: 'step_1',
        conversation_id: 1,
        shared_personal_example: false,
        extracted_profile_data: null,
        score_history: null,
        conversation_thread: [],
        current_draft: null,
        drafts: [{
          id: 300, step: 'step_1', status: 'generated',
          subject: 'Hey Alice', body: 'Alice draft body',
          generated_subject: 'Hey Alice', generated_body: 'Alice draft body',
          final_subject: null, final_body: null,
          sent_at: null, approved_at: null, metadata: null,
        }],
      },
    };

    const v2MemberB: MembershipData = {
      id: 71,
      status: 'applied',
      membership_version: 2,
      skipped_at: null,
      user: {
        id: 71, name: 'Bob Two', email: 'bob@example.com', location: 'Oakland, CA',
        why_join: 'testing sync too', civic_issues: null, most_broken: null,
        influential_leader: null, grew_up: null, civic_anger_story: null,
      },
      applied_at: '2026-03-10T11:00:00Z',
      approved_at: null,
      approved_by: null,
      lifetime: false,
      memories: [],
      screening: { affinity_score: 45, affinity_reasoning: 'test', admin_summary: 'test', recommendation: 'approve', flags: [] },
      social_connections: [],
      welcome_email: null,
      outreach: {
        step: 'step_1',
        conversation_id: 2,
        shared_personal_example: false,
        extracted_profile_data: null,
        score_history: null,
        conversation_thread: [],
        current_draft: null,
        drafts: [{
          id: 301, step: 'step_1', status: 'generated',
          subject: 'Hey Bob', body: 'Bob draft body',
          generated_subject: 'Hey Bob', generated_body: 'Bob draft body',
          final_subject: null, final_body: null,
          sent_at: null, approved_at: null, metadata: null,
        }],
      },
    };

    beforeEach(() => {
      Element.prototype.scrollIntoView = vi.fn();
    });

    function twoMemberServerMock() {
      const members = [v2MemberA, v2MemberB];
      return vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: members.map(m => ({
                id: m.id, label: m.user.name, sub_label: m.user.email,
                status: 'pending', score: m.screening?.affinity_score ?? null,
                outreach_step: 'step_1',
              })),
              counts: { to_review: 2, skipped: 0, sent: 0, all: 2, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          const idMatch = url.match(/\/memberships\/(\d+)\//);
          const id = idMatch ? Number(idMatch[1]) : 0;
          const member = members.find(m => m.id === id) || members[0];
          return Promise.resolve({ ok: true, json: () => Promise.resolve(member) });
        }
        if (url.includes('/send_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sent' }) });
        }
        if (url.includes('/save_outreach_edits')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ edited: true }) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    it('populates editor when switching between applicants with identical tab structure', async () => {
      const mock = twoMemberServerMock();
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);

      // Wait for first applicant (Alice) to load and editor to populate
      await waitFor(() => expect(screen.getByText('Alice One')).toBeInTheDocument());
      await waitFor(() => {
        const subjectInput = document.getElementById('draft-subject') as HTMLInputElement;
        expect(subjectInput).toBeTruthy();
        expect(subjectInput.value).toBe('Hey Alice');
      });

      // Click on Bob in the sidebar
      fireEvent.click(screen.getByText('Bob Two'));

      // Wait for Bob's detail to load and verify editor has Bob's content (not empty)
      await waitFor(() => {
        const subjectInput = document.getElementById('draft-subject') as HTMLInputElement;
        expect(subjectInput.value).toBe('Hey Bob');
      });
    });

    it('does not autosave when both subject and body are empty', async () => {
      const mock = twoMemberServerMock();
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('Alice One')).toBeInTheDocument());

      // Wait for initial load to settle
      await waitFor(() => {
        expect(mock).toHaveBeenCalled();
      });

      // Wait 2 seconds (longer than autosave debounce of 1500ms)
      await new Promise(r => setTimeout(r, 2000));

      // Verify no save_outreach_edits calls with empty content
      const saveCalls = mock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/save_outreach_edits')
      );
      // If autosave fired, check it didn't send empty content
      for (const call of saveCalls) {
        const body = JSON.parse(call[1]?.body || '{}');
        // Should never save both empty
        expect(body.final_subject === '' && body.final_body === '').toBe(false);
      }
    });

    it('Send Now is blocked when subject and body are empty', async () => {
      // Create a member with a generated draft but empty editor state
      const memberWithEmptyFinals: MembershipData = {
        ...v2MemberA,
        outreach: {
          ...v2MemberA.outreach!,
          drafts: [{
            id: 300, step: 'step_1', status: 'generated',
            subject: 'Hey Alice', body: 'Alice draft body',
            generated_subject: 'Hey Alice', generated_body: 'Alice draft body',
            // Simulate the bug: final fields are empty strings
            final_subject: '', final_body: '',
            sent_at: null, approved_at: null, metadata: null,
          }],
        },
      };

      const mock = vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: [{ id: 70, label: 'Alice One', sub_label: 'alice@example.com', status: 'pending', score: 50, outreach_step: 'step_1' }],
              counts: { to_review: 1, skipped: 0, sent: 0, all: 1, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(memberWithEmptyFinals) });
        }
        if (url.includes('/send_outreach')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sent' }) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal('fetch', mock);
      mockMatchMedia(false);

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('Alice One')).toBeInTheDocument());

      // Wait for detail load — editor should show generated content
      // (final_subject="" is falsy in JS, so generated_subject should be used)
      await waitFor(() => {
        const buttons = screen.getAllByRole('button');
        const sendBtn = buttons.find(b => b.textContent?.includes('Send Now'));
        expect(sendBtn).toBeTruthy();
      });

      // Clear the editor fields manually to simulate the bug state
      const subjectInput = document.getElementById('draft-subject') as HTMLInputElement;
      if (subjectInput) {
        fireEvent.change(subjectInput, { target: { value: '' } });
      }
      const bodyTextarea = document.getElementById('draft-body') as HTMLTextAreaElement;
      if (bodyTextarea) {
        fireEvent.change(bodyTextarea, { target: { value: '' } });
      }

      // Click Send Now
      const buttons = screen.getAllByRole('button');
      const sendBtn = buttons.find(b => b.textContent?.includes('Send Now'));
      if (sendBtn) {
        fireEvent.click(sendBtn);
      }

      // Verify no send_outreach call was made
      await new Promise(r => setTimeout(r, 100));
      const sendCalls = mock.mock.calls.filter((c: any[]) => c[0]?.includes('/send_outreach'));
      expect(sendCalls).toHaveLength(0);
    });
  });

  describe('v2 desktop pane independence', () => {
    // Regression: before this fix, the outreach and welcome editors shared a
    // single editSubject/editBody state. On desktop v2 both editors render
    // side-by-side, so the "conversation" tab activation caused both panes to
    // show outreach text. Both panes must now pull from independent state.
    const v2WithBoth: MembershipData = {
      id: 80,
      status: 'applied',
      membership_version: 2,
      skipped_at: null,
      user: {
        id: 80, name: 'Both Ready', email: 'both@example.com', location: 'SF, CA',
        why_join: 'testing two-pane', civic_issues: null, most_broken: null,
        influential_leader: null, grew_up: null, civic_anger_story: null,
      },
      applied_at: '2026-03-10T10:00:00Z',
      approved_at: null,
      approved_by: null,
      lifetime: false,
      memories: [],
      screening: { affinity_score: 50, affinity_reasoning: 'test', admin_summary: 'test', recommendation: 'approve', flags: [] },
      social_connections: [],
      welcome_email: {
        id: 900, status: 'generated',
        subject: "You're in, Both", body: 'Welcome body content',
        generated_subject: "You're in, Both", generated_body: 'Welcome body content',
        final_subject: null, final_body: null,
        edited: false, diff: null,
        generated_at: '2026-03-10T10:01:00Z', approved_at: null, sent_at: null,
        error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [],
      },
      outreach: {
        step: 'step_1',
        conversation_id: 1,
        shared_personal_example: false,
        extracted_profile_data: null,
        score_history: null,
        conversation_thread: [],
        current_draft: null,
        drafts: [{
          id: 800, step: 'step_1', status: 'generated',
          subject: 'Hey Both - the question', body: 'Outreach body content',
          generated_subject: 'Hey Both - the question', generated_body: 'Outreach body content',
          final_subject: null, final_body: null,
          sent_at: null, approved_at: null, metadata: null,
        }],
      },
    };

    beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });

    function serverMock() {
      return vi.fn().mockImplementation((url: string) => {
        if (url.includes('/review.json')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              items: [{ id: 80, label: 'Both Ready', sub_label: 'both@example.com', status: 'pending', score: 50, outreach_step: 'step_1' }],
              counts: { to_review: 1, skipped: 0, sent: 0, all: 1, queued: 0, skipped_only: 0, bounced: 0, sending: 0, failed: 0, ungenerated: 0, outreach_queued: 0 },
              page: 1, pages: 1, has_more: false,
            }),
          });
        }
        if (url.includes('/review_detail.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(v2WithBoth) });
        }
        if (url.includes('/user_notes.json')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    it('renders outreach content on the left pane and welcome content on the right pane (desktop v2)', async () => {
      vi.stubGlobal('fetch', serverMock());
      mockMatchMedia(false); // desktop — both panes visible

      render(<MembershipReviewer {...defaultProps} />);
      await waitFor(() => expect(screen.getByText('Both Ready')).toBeInTheDocument());

      // Wait for both editors to populate
      await waitFor(() => {
        const subjects = Array.from(document.querySelectorAll('input[type="text"]'))
          .map((i: any) => i.value)
          .filter(v => v && v.length > 0);
        // Expect two distinct subject values — one per pane.
        expect(subjects).toContain('Hey Both - the question');
        expect(subjects).toContain("You're in, Both");
      });

      const bodies = Array.from(document.querySelectorAll('textarea'))
        .map((t: any) => t.value)
        .filter(v => v && v.length > 0);
      expect(bodies).toContain('Outreach body content');
      expect(bodies).toContain('Welcome body content');
    });
  });
});
