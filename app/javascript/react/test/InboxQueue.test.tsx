import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import { InboxQueue } from '../InboxQueue';
import type { InboxQueueProps } from '../InboxQueue';

// ─── Mock Data ──────────────────────────────────────────────────

const mockReplies = [
  {
    id: 1,
    user_id: 10,
    user_name: 'Sarah Martinez',
    user_email: 'sarah@example.com',
    subject: 'Re: Welcome!',
    body: 'Thanks Garry! Really excited to be part of this community.',
    received_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), // 2h ago
    inbox_status: 'needs_review',
    affinity_score: 62,
    admin_summary: 'YIMBY founder, pro-housing, admires Wiener. Oakland parent.',
    social_connections: [
      { provider: 'x', username: 'sarahm_sf', profile_url: 'https://x.com/sarahm_sf' },
      { provider: 'linkedin', username: 'sarahm', profile_url: 'https://linkedin.com/in/sarahm' },
    ],
    memories: [
      { category: 'personal', content: 'Works as an architect in SF' },
      { category: 'issue', content: 'ADU project ongoing in the Mission' },
    ],
    membership_status: 'active',
    response: {
      id: 200,
      body: 'Great to have you, Sarah. Your essay about ADU nightmares really resonated.',
      generated_body: 'Great to have you, Sarah. Your essay about ADU nightmares really resonated.',
      final_body: null,
      status: 'generated',
    },
  },
  {
    id: 2,
    user_id: 11,
    user_name: 'Mike Torres',
    user_email: 'mike@example.com',
    subject: 'Re: Weekly digest',
    body: 'Do you think the housing bill will actually pass this time?',
    received_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(), // 4h ago
    inbox_status: 'needs_review',
    affinity_score: null,
    admin_summary: null,
    social_connections: [],
    memories: [],
    membership_status: 'active',
    response: null,
  },
];

const defaultProps: InboxQueueProps = {
  inboxUrl: '/admin/inbox.json',
  csrfToken: 'test-csrf-token',
};

// ─── Fetch Mock ──────────────────────────────────────────────────

function createFetchMock() {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockReplies) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
    }
    if (url.includes('/skip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'skipped' }) });
    }
    if (url.includes('/regenerate')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

// ─── Tests ───────────────────────────────────────────────────────

describe('InboxQueue', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = createFetchMock();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders loading state initially', () => {
    render(<InboxQueue {...defaultProps} />);
    expect(screen.getByText('Loading inbox...')).toBeInTheDocument();
  });

  it('renders reply queue after loading', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // Names may appear in sidebar list + main content area
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders selected reply body', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // First reply is auto-selected; body text may appear in multiple panels
      const bodyElements = screen.getAllByText(/Thanks Garry! Really excited/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders user context panel with score and summary', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Score: 62/)).toBeInTheDocument();
      expect(screen.getByText('YIMBY founder, pro-housing, admires Wiener. Oakland parent.')).toBeInTheDocument();
    });
  });

  it('renders social connections as links', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/@sarahm_sf/)).toBeInTheDocument();
      expect(screen.getByText('linkedin')).toBeInTheDocument();
    });
  });

  it('renders memories as category: content strings', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('personal:')).toBeInTheDocument();
      expect(screen.getByText('Works as an architect in SF')).toBeInTheDocument();
      expect(screen.getByText('issue:')).toBeInTheDocument();
      expect(screen.getByText('ADU project ongoing in the Mission')).toBeInTheDocument();
      // Must NOT render [object Object]
      const container = document.body;
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('renders AI draft response in center panel', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/ADU nightmares really resonated/)).toBeInTheDocument();
    });
  });

  it('approve calls API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve/)).toBeInTheDocument();
    });

    const approveBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[a]'));
    if (approveBtn) fireEvent.click(approveBtn);

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
    });
  });

  it('skip calls API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const skipBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[x]'));
    if (skipBtn) fireEvent.click(skipBtn);

    await waitFor(() => {
      const skipCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/skip')
      );
      expect(skipCalls.length).toBe(1);
    });
  });

  it('empty state when no replies', async () => {
    const emptyMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    );
    vi.stubGlobal('fetch', emptyMock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Inbox zero!')).toBeInTheDocument();
    });
  });

  it('handles nil screening gracefully', async () => {
    const noScreeningMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockReplies[1]]) })
    );
    vi.stubGlobal('fetch', noScreeningMock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
      // No score badge, no admin summary, no memories — should not crash
      const container = document.body;
      expect(container.textContent).not.toContain('undefined');
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('selects different reply when clicking in queue', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Click the name in the sidebar list (first occurrence)
    fireEvent.click(screen.getAllByText('Mike Torres')[0]);
    await waitFor(() => {
      // Body text appears in sidebar preview + main content area
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });
});
