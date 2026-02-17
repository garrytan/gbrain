import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import { InboxQueue } from '../InboxQueue';
import type { InboxQueueProps, Conversation } from '../InboxQueue';

// ─── Mock Data ──────────────────────────────────────────────────

const mockConversations: Conversation[] = [
  {
    conversation_id: 100,
    user: {
      id: 10,
      name: 'Sarah Martinez',
      email: 'sarah@example.com',
      affinity_score: 62,
      admin_summary: 'YIMBY founder, pro-housing, admires Wiener. Oakland parent.',
      membership_status: 'active',
      social_connections: [
        { provider: 'x', username: 'sarahm_sf', profile_url: 'https://x.com/sarahm_sf' },
        { provider: 'linkedin', username: 'sarahm', profile_url: 'https://linkedin.com/in/sarahm' },
      ],
      memories: [
        { category: 'personal', content: 'Works as an architect in SF' },
        { category: 'issue', content: 'ADU project ongoing in the Mission' },
      ],
    },
    latest_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    subject: 'Re: Welcome!',
    has_needs_review: true,
    messages: [
      {
        direction: 'outbound',
        from: 'garry@garryslist.org',
        to: ['sarah@example.com'],
        subject: 'Welcome to Garry\'s List, Sarah',
        body: 'Hi Sarah, welcome aboard!',
        timestamp: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        email_type: 'welcome',
      },
      {
        direction: 'inbound',
        from: 'sarah@example.com',
        to: ['email-100@reply.garryslist.org'],
        cc: ['friend@example.com'],
        subject: 'Re: Welcome!',
        body: 'Thanks Garry! Really excited to be part of this community.',
        html_body: '<p>Thanks Garry! Really excited to be part of this community.</p>',
        timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        inbox_status: 'needs_review',
        reply_id: 1,
      },
      {
        direction: 'draft',
        body: 'Great to have you, Sarah. Your essay about ADU nightmares really resonated.',
        generated_body: 'Great to have you, Sarah. Your essay about ADU nightmares really resonated.',
        final_body: null,
        status: 'generated',
        response_id: 200,
      },
    ],
  },
  {
    conversation_id: 101,
    user: {
      id: 11,
      name: 'Mike Torres',
      email: 'mike@example.com',
      affinity_score: null,
      admin_summary: null,
      membership_status: 'active',
      social_connections: [],
      memories: [],
    },
    latest_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
    subject: 'Re: Weekly digest',
    has_needs_review: true,
    messages: [
      {
        direction: 'outbound',
        from: 'garry@garryslist.org',
        to: ['mike@example.com'],
        subject: 'Weekly digest',
        body: 'Hi Mike, here is your weekly digest.',
        timestamp: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
        email_type: 'digest',
      },
      {
        direction: 'inbound',
        from: 'mike@example.com',
        to: ['email-101@reply.garryslist.org'],
        subject: 'Re: Weekly digest',
        body: 'Do you think the housing bill will actually pass this time?',
        timestamp: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
        inbox_status: 'needs_review',
        reply_id: 2,
      },
    ],
  },
];

const defaultProps: InboxQueueProps = {
  inboxUrl: '/admin/inbox.json',
  csrfToken: 'test-csrf-token',
  filter: 'needs_review',
};

// ─── Fetch Mock ──────────────────────────────────────────────────

function createFetchMock() {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockConversations) });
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

  it('renders conversation list after loading', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // Sender emails appear in conversation list
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('mike@example.com').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders email headers with From/To/Subject/Date', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // From header for outbound email
      expect(screen.getAllByText('garry@garryslist.org').length).toBeGreaterThanOrEqual(1);
      // From header for inbound reply
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
      // Subject
      expect(screen.getAllByText(/Welcome to Garry's List, Sarah/).length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders CC addresses when present', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('friend@example.com')).toBeInTheDocument();
    });
  });

  it('renders reply body in thread view', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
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
      const container = document.body;
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('renders AI draft response in thread', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/ADU nightmares really resonated/)).toBeInTheDocument();
      expect(screen.getByText('AI Draft')).toBeInTheDocument();
    });
  });

  it('shows "No AI draft" for conversations without draft', async () => {
    // Mike's conversation has no draft
    const singleConv = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockConversations[1]]) })
    );
    vi.stubGlobal('fetch', singleConv);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('No AI draft generated yet')).toBeInTheDocument();
    });
  });

  it('approve calls API with response_id', async () => {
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
      expect(approveCalls[0][0]).toContain('/inbox_responses/200/approve');
    });
  });

  it('skip calls API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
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

  it('empty state when no conversations', async () => {
    const emptyMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    );
    vi.stubGlobal('fetch', emptyMock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Inbox zero!')).toBeInTheDocument();
      expect(screen.getByText('No replies need review.')).toBeInTheDocument();
    });
  });

  it('empty state shows different text for filter=all', async () => {
    const emptyMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    );
    vi.stubGlobal('fetch', emptyMock);

    render(<InboxQueue {...defaultProps} filter="all" />);
    await waitFor(() => {
      expect(screen.getByText('Inbox zero!')).toBeInTheDocument();
      expect(screen.getByText('No conversations yet.')).toBeInTheDocument();
    });
  });

  it('handles nil screening gracefully', async () => {
    const noScreeningMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockConversations[1]]) })
    );
    vi.stubGlobal('fetch', noScreeningMock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
      const container = document.body;
      expect(container.textContent).not.toContain('undefined');
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('selects different conversation when clicking in list', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    // Click Mike's conversation in the sidebar
    fireEvent.click(screen.getAllByText('mike@example.com')[0]);
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows action buttons only for needs_review conversations', async () => {
    // Create a conversation without needs_review
    const noReviewConv: Conversation[] = [{
      ...mockConversations[0],
      has_needs_review: false,
    }];
    const mock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(noReviewConv) })
    );
    vi.stubGlobal('fetch', mock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    // No action buttons should be present
    const approveBtn = screen.queryByText(/\[a\] Approve/);
    expect(approveBtn).toBeNull();
  });

  it('shows conversation count in sidebar header', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('2 conversations')).toBeInTheDocument();
    });
  });

  // ─── State machine tests ─────────────────────────────────────

  it('j/k keyboard navigates between conversations', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    // Press j to move to Mike's conversation
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });

    // Press k to move back to Sarah's conversation
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/Thanks Garry! Really excited/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('a key is blocked when no draft (isActionable false)', async () => {
    // Mike's conversation has no draft
    const singleConv = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockConversations[1]]) })
    );
    vi.stubGlobal('fetch', singleConv);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // Press 'a' — should NOT call approve API since no draft
    fireEvent.keyDown(window, { key: 'a' });

    // Wait a tick then check no approve call was made
    await new Promise(r => setTimeout(r, 100));
    const approveCalls = singleConv.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/approve')
    );
    expect(approveCalls.length).toBe(0);
  });

  it('x key calls skip API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      const skipCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/skip')
      );
      expect(skipCalls.length).toBe(1);
    });
  });

  it('modifier keys (Cmd+R) do not trigger actions', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    // Cmd+R should not trigger regenerate
    fireEvent.keyDown(window, { key: 'r', metaKey: true });

    // Wait a tick then check no regenerate call was made
    await new Promise(r => setTimeout(r, 100));
    const regenCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/regenerate')
    );
    expect(regenCalls.length).toBe(0);
  });

  it('e key only opens edit when draft exists', async () => {
    // Mike's conversation has no draft — e should not enable editing
    const singleConv = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockConversations[1]]) })
    );
    vi.stubGlobal('fetch', singleConv);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'e' });

    // No textarea should appear (no edit mode entered)
    await new Promise(r => setTimeout(r, 100));
    const textarea = document.querySelector('textarea');
    expect(textarea).toBeNull();
  });

  it('rollback on skip failure restores conversation', async () => {
    // Make skip fail
    const failSkipMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockConversations) });
      }
      if (url.includes('/skip')) {
        return Promise.reject(new Error('Network error'));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', failSkipMock);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    // Click skip
    const skipBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[x]'));
    if (skipBtn) fireEvent.click(skipBtn);

    // After failure, Sarah should be restored in the list
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });
  });
});
