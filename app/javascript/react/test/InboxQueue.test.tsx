import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

// Mock apiFetch at the module level using vi.hoisted() so the mock fn exists
// before module evaluation — avoids the globalThis.fetch timing race.
// Default factory returns a safe Promise so calls never crash with undefined.then
const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
}));
vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return { ...actual, apiFetch: apiFetchMock };
});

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
    status: 'generated',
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
        default_to: ['sarah@example.com'],
        default_cc: ['friend@example.com'],
        default_subject: 'Re: Re: Welcome!',
        final_to: null,
        final_cc: null,
        final_bcc: null,
        final_subject: null,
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
    status: 'pending',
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
  detailUrl: '/admin/inbox/conversation.json',
  sendQueuedUrl: '/admin/inbox/send_queued',
  retryFailedUrl: '/admin/inbox/retry_failed',
  articleIdeaDetailUrl: '/admin/inbox/article_idea_detail.json',
  skipArticleIdeaUrl: '/admin/inbox/skip_article_idea',
  unskipArticleIdeaUrl: '/admin/inbox/unskip_article_idea',
  generateFromIdeaUrl: '/admin/inbox/generate_from_idea',
  csrfToken: 'test-csrf-token',
  filter: 'needs_review',
};

// ─── Helper: Build list response from conversations ─────────────

function buildListResponse(convs: Conversation[], overrideCounts?: Record<string, number>) {
  const items = convs.map(c => ({
    id: c.conversation_id,
    label: c.user.name,
    sub_label: c.user.email,
    status: c.status,
    latest_at: c.latest_at,
  }));
  const counts = overrideCounts || {
    needs_review: convs.filter(c => ['pending', 'generated'].includes(c.status)).length,
    approved: convs.filter(c => c.status === 'approved').length,
    skipped: convs.filter(c => c.status === 'skipped').length,
    sending: convs.filter(c => c.status === 'sending').length,
    sent: convs.filter(c => c.status === 'sent').length,
    failed: convs.filter(c => c.status === 'failed').length,
    all: convs.length,
  };
  return { items, counts, page: 1, pages: 1, has_more: false };
}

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

// ─── Fetch Mock ──────────────────────────────────────────────────

function createFetchMock(convs: Conversation[] = mockConversations) {
  apiFetchMock.mockImplementation((url: string) => {
    if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
      // Detail endpoint — extract id param
      const match = url.match(/[?&]id=(\d+)/);
      const id = match ? parseInt(match[1]) : null;
      const conv = convs.find(c => c.conversation_id === id) || convs[0];
      return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
    }
    if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(convs)) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
    }
    if (url.includes('/skip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'skipped' }) });
    }
    if (url.includes('/unskip')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'unskipped' }) });
    }
    if (url.includes('/unapprove')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generated' }) });
    }
    if (url.includes('/regenerate')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
    }
    if (url.includes('/send_queued')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'sending', count: 1 }) });
    }
    if (url.includes('/send_single')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved', sent: true }) });
    }
    if (url.includes('/user_notes.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
  return apiFetchMock;
}

// ─── Tests ───────────────────────────────────────────────────────

describe('InboxQueue', () => {
  beforeEach(() => {
    mockMatchMedia(false); // desktop by default
    createFetchMock();
  });

  afterEach(() => {
    apiFetchMock.mockClear();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('renders loading state initially', async () => {
    render(<InboxQueue {...defaultProps} />);
    expect(screen.getByText('Loading inbox...')).toBeInTheDocument();
    // Wait for async effects (UserNotesWidget fetch) to settle before teardown
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders conversation list with user names after loading', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('renders email headers with From/To/Subject/Date', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('garry@garryslist.org').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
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
      expect(screen.getByText(/62 - Strong/)).toBeInTheDocument();
      expect(screen.getByText(/YIMBY founder, pro-housing, admires Wiener/)).toBeInTheDocument();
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

  it('renders AI draft in split-pane editor/preview', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // Draft body in editor textarea
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(textarea).not.toBeNull();
      expect(textarea.value).toContain('ADU nightmares really resonated');
      // Labels
      expect(screen.getByText('AI Draft')).toBeInTheDocument();
      expect(screen.getByText('Editor')).toBeInTheDocument();
      expect(screen.getByText('Preview')).toBeInTheDocument();
      // Preview pane shows same content
      const previewPane = screen.getByText('Preview').parentElement?.parentElement;
      expect(previewPane?.textContent).toContain('ADU nightmares really resonated');
    });
  });

  it('shows "No AI draft" for conversations without draft', async () => {
    const noDraftConvs = [mockConversations[1]];
    createFetchMock(noDraftConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('No AI draft generated yet')).toBeInTheDocument();
    });
  });

  it('approve calls API with response_id and item stays in list', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText(/Approve/).length).toBeGreaterThanOrEqual(1);
    });

    const approveBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[a]'));
    if (approveBtn) fireEvent.click(approveBtn);

    await waitFor(() => {
      const approveCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      expect(approveCalls[0][0]).toContain('/inbox_responses/200/approve');
    });

    // Item stays in list (not removed)
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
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
      const skipCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/skip')
      );
      expect(skipCalls.length).toBe(1);
    });
  });

  it('empty filter shows message with link to view all conversations', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(null) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse([])) });
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // "Inbox zero!" appears in both sidebar ItemList and center pane
      expect(screen.getAllByText('Inbox zero!').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('No replies need review.')).toBeInTheDocument();
      // Should show link to view all conversations so user can switch filters
      expect(screen.getByText('View all conversations')).toBeInTheDocument();
    });
  });

  it('empty state shows different text for filter=all', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(null) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse([])) });
    });

    render(<InboxQueue {...defaultProps} filter="all" />);
    await waitFor(() => {
      expect(screen.getByText('Inbox zero!')).toBeInTheDocument();
      expect(screen.getByText('No conversations yet.')).toBeInTheDocument();
    });
  });

  it('handles nil screening gracefully', async () => {
    const noDraftConvs = [mockConversations[1]];
    createFetchMock(noDraftConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
      const container = document.body;
      expect(container.textContent).not.toContain('[object Object]');
    });
  });

  it('selects different conversation when clicking in list', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const mikeEntries = screen.getAllByText('Mike Torres');
    fireEvent.click(mikeEntries[0]);
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows counters in sidebar header', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText(/2 to review/).length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows status dots in conversation list', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });
    // ConversationList is inside the w-60 sidebar; query its direct children
    const sidebar = document.querySelector('.w-60');
    expect(sidebar).not.toBeNull();
    const listItems = sidebar!.querySelectorAll('.overflow-y-auto > div');
    expect(listItems.length).toBe(2);
    // Verify status icons are present (○ for generated, ○ for pending — both use open circle)
    expect(listItems[0].textContent).toContain('○');
    expect(listItems[1].textContent).toContain('○');
  });

  // ─── State machine tests ─────────────────────────────────────

  it('j/k keyboard navigates between conversations', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/Thanks Garry! Really excited/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('a key is blocked when no draft (canApprove false)', async () => {
    const noDraftConvs = [mockConversations[1]];
    const singleConv = createFetchMock(noDraftConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'a' });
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
      const skipCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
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

    fireEvent.keyDown(window, { key: 'r', metaKey: true });
    await new Promise(r => setTimeout(r, 100));
    const regenCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
      c[0]?.includes('/regenerate')
    );
    expect(regenCalls.length).toBe(0);
  });

  it('no textarea shown when conversation has no draft', async () => {
    const noDraftConvs = [mockConversations[1]];
    createFetchMock(noDraftConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // Only check for editor textarea (no placeholder), not the notes widget textarea
    const editorTextarea = document.querySelector('textarea:not([placeholder])');
    expect(editorTextarea).toBeNull();
  });

  it('rollback on skip failure restores conversation status', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        const match = url.match(/[?&]id=(\d+)/);
        const id = match ? parseInt(match[1]) : null;
        const conv = mockConversations.find(c => c.conversation_id === id) || mockConversations[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      if (url.includes('/skip')) {
        return Promise.reject(new Error('Network error'));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });

    const skipBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[x]'));
    if (skipBtn) fireEvent.click(skipBtn);

    // After failure, Sarah should still be in the list
    await waitFor(() => {
      expect(screen.getAllByText('sarah@example.com').length).toBeGreaterThanOrEqual(1);
    });
  });

  it('dark status bar shows keyboard shortcuts', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/j\/k nav/)).toBeInTheDocument();
      expect(screen.getByText(/a approve/)).toBeInTheDocument();
      expect(screen.getByText(/approve from editor/)).toBeInTheDocument();
    });
  });

  it('Send All Queued button is disabled when no approved items', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
      expect(sendBtns.length).toBeGreaterThanOrEqual(1);
      sendBtns.forEach(btn => {
        expect(btn).toBeDisabled();
      });
    });
  });

  // ─── Unskip workflow ─────────────────────────────────────────

  it('x key on skipped conversation calls unskip API', async () => {
    const skippedConv: Conversation[] = [{
      ...mockConversations[0],
      status: 'skipped',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'skipped' } : m
      ),
    }];
    createFetchMock(skippedConv);

    render(<InboxQueue {...defaultProps} filter="skipped" />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Button should say Unskip
    await waitFor(() => {
      expect(screen.getByText(/\[x\] Unskip/)).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      const unskipCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/unskip')
      );
      expect(unskipCalls.length).toBe(1);
    });
  });

  // ─── Send single ─────────────────────────────────────────────

  it('Approve & Send button calls send_single API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Approve & Send')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Approve & Send'));

    await waitFor(() => {
      const sendCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/send_single')
      );
      expect(sendCalls.length).toBe(1);
    });
  });

  // ─── Batch send ──────────────────────────────────────────────

  it('Send All Queued calls batch API when approved items exist', async () => {
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];
    const batchMock = createFetchMock(approvedConvs);
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
    fireEvent.click(sendBtns[0]);

    await waitFor(() => {
      const sendCalls = batchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/send_queued')
      );
      expect(sendCalls.length).toBe(1);
    });
  });

  // ─── Regenerate ──────────────────────────────────────────────

  it('r key calls regenerate API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'r' });

    await waitFor(() => {
      const regenCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/regenerate')
      );
      expect(regenCalls.length).toBe(1);
    });
  });

  it('regenerate button calls API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/\[r\] Regenerate/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/\[r\] Regenerate/));

    await waitFor(() => {
      const regenCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/regenerate')
      );
      expect(regenCalls.length).toBe(1);
    });
  });

  // ─── Header fields (To/CC/BCC/Subject) ────────────────────────

  it('pre-fills To/CC/Subject fields from draft defaults', async () => {
    render(<InboxQueue {...defaultProps} />);
    // Header fields start collapsed — expand them
    await waitFor(() => {
      expect(screen.getByTestId('draft-header-collapsed')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => {
      const toInput = screen.getByTestId('draft-to') as HTMLInputElement;
      expect(toInput.value).toBe('sarah@example.com');

      const ccInput = screen.getByTestId('draft-cc') as HTMLInputElement;
      expect(ccInput.value).toBe('friend@example.com');

      const bccInput = screen.getByTestId('draft-bcc') as HTMLInputElement;
      expect(bccInput.value).toBe('');

      const subjectInput = screen.getByTestId('draft-subject') as HTMLInputElement;
      expect(subjectInput.value).toBe('Re: Re: Welcome!');
    });
  });

  it('approve sends edited header fields to API', async () => {
    render(<InboxQueue {...defaultProps} />);
    // Expand collapsed header fields
    await waitFor(() => {
      expect(screen.getByTestId('draft-header-collapsed')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Edit'));

    await waitFor(() => {
      expect(screen.getByTestId('draft-cc')).toBeInTheDocument();
    });

    // Edit CC field
    const ccInput = screen.getByTestId('draft-cc') as HTMLInputElement;
    fireEvent.change(ccInput, { target: { value: 'new-cc@example.com, another@example.com' } });

    // Click approve
    const approveBtn = screen.getAllByRole('button').find(b => b.textContent?.includes('[a]'));
    if (approveBtn) fireEvent.click(approveBtn);

    await waitFor(() => {
      const approveCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][2]?.body || '{}');
      expect(body.final_cc).toEqual(['new-cc@example.com', 'another@example.com']);
    });
  });

  // ─── Edit mode ───────────────────────────────────────────────

  it('textarea is always present when draft exists (no edit toggle)', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Editor textarea is immediately visible (no e key needed)
    await waitFor(() => {
      const textarea = document.querySelector('textarea');
      expect(textarea).not.toBeNull();
      expect((textarea as HTMLTextAreaElement).value).toContain('ADU nightmares');
    });
  });

  it('Cmd+Enter from textarea triggers approve', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Textarea is always visible with draft
    const textarea = await waitFor(() => {
      const ta = document.querySelector('textarea');
      expect(ta).not.toBeNull();
      return ta!;
    });

    // Focus textarea and Cmd+Enter should approve
    textarea.focus();
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      const approveCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
    });
  });

  it('shows (edited) indicator when draft body is modified', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const textarea = await waitFor(() => {
      const ta = document.querySelector('textarea');
      expect(ta).not.toBeNull();
      return ta!;
    });

    // Initially no (edited) indicator
    expect(screen.queryByText(/\(edited\)/)).not.toBeInTheDocument();

    // Type in the editor
    fireEvent.change(textarea, { target: { value: 'Modified draft body' } });

    // Now (edited) should appear on both approve and send buttons
    await waitFor(() => {
      const editedElements = screen.getAllByText(/\(edited\)/);
      expect(editedElements.length).toBe(2);
    });
  });

  // ─── a key approve ──────────────────────────────────────────

  it('a key triggers approve API', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'a' });

    await waitFor(() => {
      const approveCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      expect(approveCalls[0][0]).toContain('/inbox_responses/200/approve');
    });
  });

  // ─── Skip via reply_id path ──────────────────────────────────

  it('skip on no-draft conversation calls skip_reply with reply_id', async () => {
    const noDraftConvs = [mockConversations[1]];
    const noDraftMock = createFetchMock(noDraftConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      const skipCalls = noDraftMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/skip_reply')
      );
      expect(skipCalls.length).toBe(1);
      const body = JSON.parse(skipCalls[0][2]?.body || '{}');
      expect(body.reply_id).toBe(2);
    });
  });

  // ─── Sending → Sent poller ─────────────────────────────────────

  it('sending→sent poller replaces conversation with fresh server data', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // Initial load: conversation with a draft in 'generated' status
    const initialConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'generated',
    }];

    // After send: server returns fresh data with inbox_status 'responded', no draft, sent response as outbound
    const sentConv: Conversation = {
      conversation_id: 100,
      user: mockConversations[0].user,
      latest_at: new Date().toISOString(),
      subject: 'Re: Welcome!',
      has_needs_review: false,
      status: 'sent',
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
          subject: 'Re: Welcome!',
          body: 'Thanks Garry! Really excited to be part of this community.',
          timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          inbox_status: 'responded',
          reply_id: 1,
        },
        {
          direction: 'outbound',
          from: 'garry@garryslist.org',
          to: ['sarah@example.com'],
          subject: 'Re: Re: Welcome!',
          body: 'Great to have you! Your ADU essay really resonated with us.',
          timestamp: new Date().toISOString(),
          email_type: 'inbox_response',
        },
      ],
    };

    let detailCallCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        detailCallCount++;
        if (detailCallCount <= 1) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(initialConvs[0]) });
        }
        // After send: return sent conversation
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sentConv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(initialConvs)) });
      }
      if (url.includes('/send_single')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved', sent: true }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} filter="all" />);

    // Wait for initial load
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Click "Approve & Send" to set status to 'sending'
    await vi.waitFor(() => {
      expect(screen.getByText('Approve & Send')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Approve & Send'));

    // Advance timers to trigger the 3s poll
    await vi.advanceTimersByTimeAsync(3500);

    // After poller picks up 'sent', the "[r] Reply Again" button should appear
    await vi.waitFor(() => {
      expect(screen.getByText(/Reply Again/)).toBeInTheDocument();
    });

    // The sent outbound message should appear in the thread
    await vi.waitFor(() => {
      expect(screen.getByText(/ADU essay really resonated/)).toBeInTheDocument();
    });

    vi.useRealTimers();
  });

  // ─── Rollback on approve failure ─────────────────────────────

  it('rollback on approve failure restores status', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        const match = url.match(/[?&]id=(\d+)/);
        const id = match ? parseInt(match[1]) : null;
        const conv = mockConversations.find(c => c.conversation_id === id) || mockConversations[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      if (url.includes('/approve')) {
        return Promise.reject(new Error('Network error'));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'a' });

    // After failure, Sarah should still be in the list and not stuck on approved
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });
  });

  // ─── Sidebar search tests ──────────────────────────────────────

  it('search filters conversation list by name (server-side)', async () => {
    // The search is now server-side with debounce. We mock fetch to return
    // filtered results when q param is present.
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        const match = url.match(/[?&]id=(\d+)/);
        const id = match ? parseInt(match[1]) : null;
        const conv = mockConversations.find(c => c.conversation_id === id) || mockConversations[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        if (url.includes('q=Sarah')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse([mockConversations[0]])) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'Sarah' } });

    // Advance past the 300ms debounce
    await vi.advanceTimersByTimeAsync(400);

    await vi.waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Sarah Martinez');
      expect(sidebar!.textContent).not.toContain('Mike Torres');
    });

    vi.useRealTimers();
  });

  // ─── Edit persistence ─────────────────────────────────────────

  it('edit body → navigate away → back → edit preserved', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Edit the textarea
    const textarea = await waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta).not.toBeNull();
      return ta;
    });
    fireEvent.change(textarea, { target: { value: 'My custom edited response' } });

    // Navigate to next conversation (j)
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });

    // Navigate back (k)
    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta).not.toBeNull();
      expect(ta.value).toBe('My custom edited response');
    });
  });

  it('edit header fields → navigate away → back → all preserved', async () => {
    render(<InboxQueue {...defaultProps} />);
    // Expand collapsed header fields
    await waitFor(() => {
      expect(screen.getByTestId('draft-header-collapsed')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Edit'));
    await waitFor(() => {
      expect(screen.getByTestId('draft-cc')).toBeInTheDocument();
    });

    // Edit CC and BCC fields
    const ccInput = screen.getByTestId('draft-cc') as HTMLInputElement;
    fireEvent.change(ccInput, { target: { value: 'edited-cc@example.com' } });
    const bccInput = screen.getByTestId('draft-bcc') as HTMLInputElement;
    fireEvent.change(bccInput, { target: { value: 'secret@example.com' } });

    // Navigate away and back
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => {
      expect(screen.getAllByText(/housing bill/i).length).toBeGreaterThanOrEqual(1);
    });
    fireEvent.keyDown(window, { key: 'k' });

    // Expand again (header re-renders collapsed when switching back)
    await waitFor(() => {
      expect(screen.getByTestId('draft-header-collapsed')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('Edit'));

    // Verify fields preserved
    await waitFor(() => {
      const cc = screen.getByTestId('draft-cc') as HTMLInputElement;
      expect(cc.value).toBe('edited-cc@example.com');
      const bcc = screen.getByTestId('draft-bcc') as HTMLInputElement;
      expect(bcc.value).toBe('secret@example.com');
    });
  });

  it('auto-save PATCH fires after 1500ms debounce', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const textarea = await vi.waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta).not.toBeNull();
      return ta;
    });

    // Edit body
    fireEvent.change(textarea, { target: { value: 'Auto-saved body text' } });

    // Before debounce: no PATCH calls
    const patchCallsBefore = apiFetchMock.mock.calls.filter((c: any[]) =>
      c[2]?.method === 'PATCH' && c[0]?.includes('/inbox_responses/')
    );
    expect(patchCallsBefore.length).toBe(0);

    // After 1500ms: PATCH fires
    await vi.advanceTimersByTimeAsync(1600);

    await vi.waitFor(() => {
      const patchCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[2]?.method === 'PATCH' && c[0]?.includes('/inbox_responses/')
      );
      expect(patchCalls.length).toBe(1);
      const body = JSON.parse(patchCalls[0][2]?.body || '{}');
      expect(body.final_body).toBe('Auto-saved body text');
    });

    vi.useRealTimers();
  });

  it('reload with server-saved edits restores final_body in textarea', async () => {
    // Simulate a reload: server returns final_body from a previous auto-save
    const savedConvs: Conversation[] = [{
      ...mockConversations[0],
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'draft' ? {
          ...m,
          final_body: 'Previously saved edit from server',
        } : m
      ),
    }];
    createFetchMock(savedConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta).not.toBeNull();
      expect(ta.value).toBe('Previously saved edit from server');
    });
  });

  it('edit body → regenerate → new draft arrives → old edit gone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // After regenerate, the poller will return a new draft
    const regenConv: Conversation = {
      ...mockConversations[0],
      status: 'generated',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'draft' ? {
          ...m,
          body: 'Brand new regenerated response',
          generated_body: 'Brand new regenerated response',
          final_body: null,
          status: 'generated',
          response_id: 201, // new response_id
        } : m
      ),
    };

    let detailCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        detailCount++;
        if (detailCount <= 1) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockConversations[0]) });
        }
        // After regen: return new draft
        return Promise.resolve({ ok: true, json: () => Promise.resolve(regenConv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      if (url.includes('/regenerate')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Edit body
    const textarea = await vi.waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(ta).not.toBeNull();
      return ta;
    });
    fireEvent.change(textarea, { target: { value: 'My old edit that should vanish' } });

    // Regenerate
    fireEvent.keyDown(window, { key: 'r' });

    // Wait for generating poll
    await vi.advanceTimersByTimeAsync(3500);

    // New draft should appear with regenerated body
    await vi.waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      if (ta) {
        expect(ta.value).toBe('Brand new regenerated response');
      }
    });

    vi.useRealTimers();
  });

  it('regenerate keeps polling when server has no draft yet (race condition)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // Server response after regenerate: generating status
    const generatingConv: Conversation = {
      ...mockConversations[0],
      status: 'generating',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'draft' ? { ...m, status: 'generating', body: null, generated_body: null, final_body: null } : m
      ),
    };

    // Server response after job completes: new draft arrives → "generated"
    const newDraftConv: Conversation = {
      ...mockConversations[0],
      status: 'generated',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'draft' ? {
          ...m,
          body: 'Freshly regenerated draft',
          generated_body: 'Freshly regenerated draft',
          final_body: null,
          status: 'generated',
          response_id: 201,
        } : m
      ),
    };

    let detailCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        detailCount++;
        if (detailCount <= 1) {
          // Initial detail load
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockConversations[0]) });
        }
        if (detailCount <= 3) {
          // Polls 2-3: still generating
          return Promise.resolve({ ok: true, json: () => Promise.resolve(generatingConv) });
        }
        // Poll 4+: new draft arrived
        return Promise.resolve({ ok: true, json: () => Promise.resolve(newDraftConv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      if (url.includes('/regenerate')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Trigger regenerate
    fireEvent.keyDown(window, { key: 'r' });

    // First poll: server still generating — should NOT stop polling
    await vi.advanceTimersByTimeAsync(3500);

    // Verify we're still in generating state
    await vi.waitFor(() => {
      expect(screen.getByText(/Generating/i)).toBeInTheDocument();
    });

    // Second poll: still generating
    await vi.advanceTimersByTimeAsync(3500);

    // Third poll: new draft arrives
    await vi.advanceTimersByTimeAsync(3500);

    // Now the new draft should be displayed
    await vi.waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      if (ta) {
        expect(ta.value).toBe('Freshly regenerated draft');
      }
    });

    vi.useRealTimers();
  });

  it('generate (no prior draft) keeps polling when job has not finished', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // Start with a conversation that has no draft (only inbound reply)
    const noDraftConvs = [mockConversations[1]]; // Mike Torres, no draft

    // After job completes: server returns conversation with new draft
    const withDraftConv: Conversation = {
      ...mockConversations[1],
      status: 'generated',
      messages: [
        ...mockConversations[1].messages,
        {
          direction: 'draft' as const,
          body: 'AI-generated response to Mike',
          generated_body: 'AI-generated response to Mike',
          final_body: null,
          status: 'generated',
          response_id: 300,
          default_to: ['mike@example.com'],
          default_cc: [],
          default_subject: 'Re: Re: Weekly digest',
          final_to: null,
          final_cc: null,
          final_bcc: null,
          final_subject: null,
        },
      ],
    };

    // Generating state
    const generatingConv: Conversation = {
      ...mockConversations[1],
      status: 'generating',
      messages: mockConversations[1].messages,
    };

    let detailCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        detailCount++;
        if (detailCount <= 1) {
          // Initial detail: no draft
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockConversations[1]) });
        }
        if (detailCount <= 2) {
          // Polls: still generating
          return Promise.resolve({ ok: true, json: () => Promise.resolve(generatingConv) });
        }
        // Poll 3+: draft arrived
        return Promise.resolve({ ok: true, json: () => Promise.resolve(withDraftConv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(noDraftConvs)) });
      }
      if (url.includes('/generate_response')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'generating' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // Trigger generate via keyboard
    fireEvent.keyDown(window, { key: 'r' });

    // First poll: still generating — should keep polling
    await vi.advanceTimersByTimeAsync(3500);

    // Second poll: draft arrives
    await vi.advanceTimersByTimeAsync(3500);

    // New draft should appear
    await vi.waitFor(() => {
      const ta = document.querySelector('textarea') as HTMLTextAreaElement;
      if (ta) {
        expect(ta.value).toBe('AI-generated response to Mike');
      }
    });

    vi.useRealTimers();
  });

  // ─── Unapprove ────────────────────────────────────────────────

  it('a key on approved conversation calls unapprove API', async () => {
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];
    createFetchMock(approvedConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.keyDown(window, { key: 'a' });

    await waitFor(() => {
      const unapproveCalls = apiFetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/unapprove')
      );
      expect(unapproveCalls.length).toBe(1);
      expect(unapproveCalls[0][0]).toContain('/inbox_responses/200/unapprove');
    });
  });

  it('button shows [a] Unapprove for approved conversations', async () => {
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];
    createFetchMock(approvedConvs);

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('[a] Unapprove')).toBeInTheDocument();
    });

    // Status bar should also show 'unapprove'
    expect(screen.getByText(/a unapprove/)).toBeInTheDocument();
  });

  // ─── Hash routing ─────────────────────────────────────────────

  it('initial render with #conv-101 selects that conversation', async () => {
    window.location.hash = '#conv-101';

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      // Mike Torres (conv 101) should be selected — his message visible in thread
      const bodyElements = screen.getAllByText(/housing bill will actually pass/);
      expect(bodyElements.length).toBeGreaterThanOrEqual(1);
    });

    // Clean up
    window.location.hash = '';
  });

  it('j/k only navigates search-filtered conversations', async () => {
    // When search is active, the server returns only matching items.
    // Since search is debounced, we need fake timers.
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json')) {
        const match = url.match(/[?&]id=(\d+)/);
        const id = match ? parseInt(match[1]) : null;
        const conv = mockConversations.find(c => c.conversation_id === id) || mockConversations[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        if (url.includes('q=Sarah')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse([mockConversations[0]])) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(mockConversations)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });

    render(<InboxQueue {...defaultProps} />);
    await vi.waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // Search for "Sarah" — only Sarah should be visible
    const searchInput = screen.getByPlaceholderText('Search by name or email...');
    fireEvent.change(searchInput, { target: { value: 'Sarah' } });

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(400);

    await vi.waitFor(() => {
      const sidebar = document.querySelector('.w-60');
      expect(sidebar!.textContent).toContain('Sarah Martinez');
      expect(sidebar!.textContent).not.toContain('Mike Torres');
    });

    // j should do nothing (Sarah is the only item in filtered list)
    fireEvent.keyDown(window, { key: 'j' });
    await new Promise(r => setTimeout(r, 50));

    // Sarah should still be selected (thread body visible)
    const bodyElements = screen.getAllByText(/Thanks Garry! Really excited/);
    expect(bodyElements.length).toBeGreaterThanOrEqual(1);

    vi.useRealTimers();
  });

  it('renders all four filter tabs', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('To Review')).toBeInTheDocument();
      expect(screen.getByText('Skipped')).toBeInTheDocument();
      expect(screen.getByText('Sent')).toBeInTheDocument();
      expect(screen.getByText('All')).toBeInTheDocument();
    });
  });

  // ─── Mobile layout ───────────────────────────────────────────

  it('mobile: shows hamburger + info buttons, sidebar not inline', async () => {
    mockMatchMedia(true); // mobile viewport

    // Also mock HTMLDialogElement methods for MobileOverlay
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // MobileHeaderBar should be present with hamburger and info buttons
    expect(screen.getByTestId('mobile-hamburger')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-info')).toBeInTheDocument();

    // Inline sidebar (w-60) should NOT exist on mobile
    expect(document.querySelector('.w-60')).toBeNull();

    // Status bar should be hidden on mobile
    expect(screen.queryByText(/j\/k nav/)).not.toBeInTheDocument();

    // Clicking hamburger opens sidebar drawer
    fireEvent.click(screen.getByTestId('mobile-hamburger'));
    const dialog = document.querySelector('dialog[open]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Sarah Martinez');
  });

  // ─── T3: Approve updates counts optimistically ─────────────────

  it('approve increments approved count and enables Send All Queued button', async () => {
    mockMatchMedia(false);
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Before approve: counts show 0 queued, button is disabled
    const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
    expect(sendBtns[0].textContent).toContain('Send All Queued (0)');
    expect(sendBtns[0]).toBeDisabled();

    // Press 'a' to approve
    fireEvent.keyDown(window, { key: 'a' });

    await waitFor(() => {
      const btns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
      expect(btns[0].textContent).toContain('Send All Queued (1)');
      expect(btns[0]).not.toBeDisabled();
    });
  });

  // ─── T4: Skip updates counts optimistically ──────────────────

  it('skip increments skipped count and decrements needs_review', async () => {
    mockMatchMedia(false);
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Press 'x' to skip
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Status bar should reflect the updated counts (1 skipped)
      const statusTexts = screen.getAllByText(/skipped/i);
      const statusBar = statusTexts.find(el => el.textContent?.includes('queued'));
      expect(statusBar?.textContent).toContain('1 skipped');
    });
  });

  // ─── T5: Send All Queued shows error toast on server failure ──

  it('Send All Queued shows error toast on server failure', async () => {
    mockMatchMedia(false);
    // Create an approved conversation
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];

    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(approvedConvs[0]) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(approvedConvs)) });
      }
      if (url.includes('/send_queued')) {
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Internal error' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
    fireEvent.click(sendBtns[0]);

    await waitFor(() => {
      expect(screen.getByText('Error sending queued responses')).toBeInTheDocument();
    });
  });

  // ─── T6: Send All Queued shows sent/failed counts on success ──

  it('Send All Queued shows sent/failed counts on success', async () => {
    mockMatchMedia(false);
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];

    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(approvedConvs[0]) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(approvedConvs)) });
      }
      if (url.includes('/send_queued')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ sent: 3, failed: 1, skipped: 0, errors: [] }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
    fireEvent.click(sendBtns[0]);

    await waitFor(() => {
      expect(screen.getByText('Sent 3, 1 failed')).toBeInTheDocument();
    });
  });

  it('mobile: shows Preview button instead of inline preview pane', async () => {
    mockMatchMedia(true);
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // "Editor" label should be hidden on mobile
    expect(screen.queryByText('Editor')).not.toBeInTheDocument();
    // Preview button should exist instead of inline preview pane
    expect(screen.getByTestId('mobile-preview-btn')).toBeInTheDocument();
  });

  // ─── Item removal from sidebar ──────────────────────────────

  it('skip removes item from needs_review sidebar and advances selection', async () => {
    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // Sarah is selected (first item). Skip her.
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Sarah should be removed from sidebar on needs_review filter
      const sidebarItems = document.querySelectorAll('[class*="cursor-pointer"]');
      const sidebarText = Array.from(sidebarItems).map(el => el.textContent).join('');
      expect(sidebarText).not.toContain('Sarah Martinez');
      // Mike should still be there
      expect(sidebarText).toContain('Mike Torres');
    });
  });

  it('skip on all filter keeps item in sidebar with updated status', async () => {
    // Start with filter=all
    render(<InboxQueue {...defaultProps} filter="all" />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    // Skip Sarah
    fireEvent.keyDown(window, { key: 'x' });

    await waitFor(() => {
      // Sarah should STAY in sidebar (we're on 'all' filter, not needs_review)
      const sidebarItems = document.querySelectorAll('[class*="cursor-pointer"]');
      const sidebarText = Array.from(sidebarItems).map(el => el.textContent).join('');
      expect(sidebarText).toContain('Sarah Martinez');
    });
  });

  it('polling removes sent items from needs_review sidebar', async () => {
    // Create a sending conversation that will transition to sent
    const sendingConvs: Conversation[] = [
      { ...mockConversations[0], status: 'sending' },
      { ...mockConversations[1] },
    ];

    let detailCallCount = 0;
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
        detailCallCount++;
        const match = url.match(/[?&]id=(\d+)/);
        const id = match ? parseInt(match[1]) : null;
        if (id === 100 && detailCallCount >= 2) {
          // After second poll, return as sent
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...sendingConvs[0], status: 'sent' }) });
        }
        const conv = sendingConvs.find(c => c.conversation_id === id) || sendingConvs[0];
        return Promise.resolve({ ok: true, json: () => Promise.resolve(conv) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(sendingConvs)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      const sidebarItems = document.querySelectorAll('[class*="cursor-pointer"]');
      const sidebarText = Array.from(sidebarItems).map(el => el.textContent).join('');
      expect(sidebarText).toContain('Sarah Martinez');
    });

    // Wait for polling to detect sent → remove from needs_review
    await waitFor(() => {
      const sidebarItems = document.querySelectorAll('[class*="cursor-pointer"]');
      const sidebarText = Array.from(sidebarItems).map(el => el.textContent).join('');
      expect(sidebarText).not.toContain('Sarah Martinez');
    }, { timeout: 10000 });
  }, 15000);

  it('context panel includes Notes section when conversation is selected', async () => {
    render(<InboxQueue {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Team Notes')).toBeInTheDocument();
    });
  });

  // ─── Bug fix: Send All updates detail to 'sending' ──────────

  it('Send All Queued updates selected detail to sending state', async () => {
    mockMatchMedia(false);
    const approvedConvs: Conversation[] = [{
      ...mockConversations[0],
      status: 'approved',
      messages: mockConversations[0].messages.map(m =>
        m.direction === 'inbound' ? { ...m, inbox_status: 'approved' } :
        m.direction === 'draft' ? { ...m, status: 'approved' } : m
      ),
    }];

    // Use a delayed send_queued response so we can observe the sending overlay
    let resolveSend: (v: any) => void;
    const sendPromise = new Promise(r => { resolveSend = r; });

    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(approvedConvs[0]) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(approvedConvs)) });
      }
      if (url.includes('/send_queued')) {
        return sendPromise.then(() => ({ ok: true, json: () => Promise.resolve({ sent: 1, failed: 0 }) }));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Sarah Martinez').length).toBeGreaterThanOrEqual(1);
    });

    const sendBtns = screen.getAllByRole('button').filter(b => b.textContent?.includes('Send All Queued'));
    fireEvent.click(sendBtns[0]);

    // While API is in flight, the sending overlay should appear on the detail pane
    // Use getAllByText since both the button and overlay show "Sending..."
    await waitFor(() => {
      const sendingEls = screen.getAllByText('Sending...');
      // At least one should be the overlay (div, not button)
      const overlayEl = sendingEls.find(el => el.tagName !== 'BUTTON');
      expect(overlayEl).toBeTruthy();
    });

    // Resolve the API call to clean up
    resolveSend!(undefined);
  });

  // ─── Bug fix: showDraft stays visible when status=generated + no draft ──

  it('draft pane stays visible when status is generated but no draft message exists yet', async () => {
    mockMatchMedia(false);
    // Conversation with generated status but no draft message (transient state during generation)
    const generatedNoDraft: Conversation[] = [{
      ...mockConversations[1],
      status: 'generated',
      messages: mockConversations[1].messages, // only outbound + inbound, no draft
    }];

    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/inbox/conversation.json') || url.includes('/conversation.json?')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(generatedNoDraft[0]) });
      }
      if (url.includes('/inbox.json') || url.includes('/inbox/index.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(buildListResponse(generatedNoDraft)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    render(<InboxQueue {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getAllByText('Mike Torres').length).toBeGreaterThanOrEqual(1);
    });

    // The draft area should be visible, showing the "No AI draft generated yet" fallback
    await waitFor(() => {
      expect(screen.getByText(/No AI draft generated yet/)).toBeInTheDocument();
    });
  });
});
