import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import { MembershipReviewer } from '../MembershipReviewer';
import type { MembershipReviewerProps, MembershipData } from '../MembershipReviewer';

// ─── Mock Data ──────────────────────────────────────────────────

const mockMemberships: MembershipData[] = [
  {
    id: 1,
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
    },
  },
  {
    id: 2,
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
    welcome_email: null,
  },
];

const defaultProps: MembershipReviewerProps = {
  reviewUrl: '/admin/memberships/review.json',
  csrfToken: 'test-csrf-token',
};

// ─── Fetch Mock ──────────────────────────────────────────────────

function createFetchMock() {
  return vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url.includes('/review.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mockMemberships) });
    }
    if (url.includes('/approve')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
    }
    if (url.includes('/reject')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'rejected' }) });
    }
    if (url.includes('/regenerate_welcome')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'regenerating' }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

// ─── Tests ───────────────────────────────────────────────────────

describe('MembershipReviewer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = createFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    // Clear URL hash so tests don't bleed state into each other
    window.location.hash = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders loading state initially', () => {
    render(<MembershipReviewer {...defaultProps} />);
    expect(screen.getByText('Loading applications...')).toBeInTheDocument();
  });

  it('renders applicant data after loading', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Chen')).toBeInTheDocument();
      expect(screen.getByText(/Oakland, CA/)).toBeInTheDocument();
      expect(screen.getByText(/jane@example.com/)).toBeInTheDocument();
    });
  });

  it('renders screening score badge', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/62/)).toBeInTheDocument();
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
    const noWelcomeMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockMemberships[1]]) })
    );
    vi.stubGlobal('fetch', noWelcomeMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Generate Welcome Email')).toBeInTheDocument();
    });
  });

  it('renders generating spinner when welcome email is generating', async () => {
    const generating = [{
      ...mockMemberships[0],
      welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
    }];
    const genMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(generating) })
    );
    vi.stubGlobal('fetch', genMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Generating welcome email...')).toBeInTheDocument();
    });
  });

  it('approve & send calls API with send_welcome', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Approve & Send/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Send/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.send_welcome).toBe(true);
    });
  });

  it('reject calls API', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/Reject/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/\[x\] Reject/));

    await waitFor(() => {
      const rejectCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/reject')
      );
      expect(rejectCalls.length).toBe(1);
    });
  });

  it('navigates between applicants with prev/next buttons', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Chen')).toBeInTheDocument();
      expect(screen.getByText('1 of 2 applied')).toBeInTheDocument();
    });

    // Compact nav buttons: just → and ←
    const nextBtn = screen.getAllByText('→').find(el => el.tagName === 'BUTTON')!;
    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(screen.getByText('Tom Park')).toBeInTheDocument();
      expect(screen.getByText('2 of 2 applied')).toBeInTheDocument();
    });

    const prevBtn = screen.getAllByText('←').find(el => el.tagName === 'BUTTON')!;
    fireEvent.click(prevBtn);
    await waitFor(() => {
      expect(screen.getByText('Jane Chen')).toBeInTheDocument();
      expect(screen.getByText('1 of 2 applied')).toBeInTheDocument();
    });
  });

  it('empty state when no applications', async () => {
    const emptyMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([]) })
    );
    vi.stubGlobal('fetch', emptyMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('No applications to review')).toBeInTheDocument();
      expect(screen.getByText('All caught up!')).toBeInTheDocument();
    });
  });

  it('removes applicant from list after approve (optimistic)', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('1 of 2 applied')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText(/Approve & Send/));

    await waitFor(() => {
      // After approving Jane, Tom should be shown and count should decrease
      expect(screen.getByText('Tom Park')).toBeInTheDocument();
      expect(screen.getByText('1 of 1 applied')).toBeInTheDocument();
    });
  });

  it('renders action bar with keyboard shortcut hints', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText(/\[a\] Approve & Send/)).toBeInTheDocument();
      expect(screen.getByText(/\[s\] Approve/)).toBeInTheDocument();
      expect(screen.getByText(/\[x\] Reject/)).toBeInTheDocument();
    });
  });

  it('handles nil screening gracefully', async () => {
    const noScreeningMock = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve([mockMemberships[1]]) })
    );
    vi.stubGlobal('fetch', noScreeningMock);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Tom Park')).toBeInTheDocument();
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
    fireEvent.click(screen.getByText(/Approve & Send/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.send_welcome).toBe(true);
      expect(body.final_body).toBe('Fixed body content');
    });
  });

  it('keyboard approve after navigation sends correct membership ID and no stale body', async () => {
    // Regression test for cross-person contamination bug:
    // Navigating from person A to person B, then pressing 'a' should send
    // the approve request to person B's endpoint, NOT with person A's body.
    const twoWithEmails: MembershipData[] = [
      {
        ...mockMemberships[0], // Jane (id: 1)
      },
      {
        id: 2,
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
        },
      },
    ];

    const twoFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/review.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(twoWithEmails) });
      }
      if (url.includes('/approve')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', twoFetch);

    render(<MembershipReviewer {...defaultProps} />);

    // Wait for Jane to load
    await waitFor(() => {
      expect(screen.getByText('Jane Chen')).toBeInTheDocument();
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Navigate to Tom using arrow button
    const nextBtn = screen.getAllByText('→').find(el => el.tagName === 'BUTTON')!;
    fireEvent.click(nextBtn);

    await waitFor(() => {
      expect(screen.getByText('Tom Park')).toBeInTheDocument();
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
      expect(body.send_welcome).toBe(true);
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
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
    }];
    const genFetch = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(generating) })
    );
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
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
    }];
    const genFetch = vi.fn().mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(generating) })
    );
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
        user: { id: 11, name: 'Tom Park', email: 'tom@example.com', location: 'Berkeley, CA', why_join: 'Looks interesting.', civic_issues: null, most_broken: null, influential_leader: null, grew_up: null, civic_anger_story: null },
        applied_at: '2026-02-02T12:00:00Z',
        lifetime: false,
        screening: null,
        social_connections: [],
        welcome_email: { id: 201, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
      },
    ];
    const mixedFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/review.json')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mixed) });
      }
      if (url.includes('/approve')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', mixedFetch);

    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('Jane Chen')).toBeInTheDocument();
      expect(screen.getByText(/\[a\] Approve & Send/)).toBeInTheDocument();
    });

    // Approve Jane (her email is ready)
    fireEvent.click(screen.getByText(/\[a\] Approve & Send/));

    // Tom becomes current — his email is still generating
    await waitFor(() => {
      expect(screen.getByText('Tom Park')).toBeInTheDocument();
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
    const generating: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: { id: 101, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
    }];
    const completedData: MembershipData[] = [{
      ...mockMemberships[0],
      welcome_email: {
        id: 101, status: 'generated',
        subject: "Welcome to Garry's List, Jane",
        body: 'Hi Jane, welcome!\n\n-Garry',
        generated_subject: "Welcome to Garry's List, Jane",
        generated_body: 'Hi Jane, welcome!\n\n-Garry',
        final_subject: null, final_body: null, edited: false, diff: null,
      },
    }];

    let callCount = 0;
    const pollingFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/review.json')) {
        callCount++;
        // First call returns generating, subsequent calls return generated
        const data = callCount <= 1 ? generating : completedData;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(data) });
      }
      if (url.includes('/approve')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'approved' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', pollingFetch);

    render(<MembershipReviewer {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText(/Waiting for email/)).toBeInTheDocument();
    });

    // Wait for the 3-second polling interval to fire and update state
    await waitFor(() => {
      expect(screen.getByText(/\[a\] Approve & Send/)).toBeInTheDocument();
      const btn = screen.getByText(/\[a\] Approve & Send/);
      expect(btn).not.toBeDisabled();
    }, { timeout: 8000 });
  }, 10000);

  it('approve omits final_body when not edited', async () => {
    render(<MembershipReviewer {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue(/ADU nightmares/)).toBeInTheDocument();
    });

    // Click approve without editing
    fireEvent.click(screen.getByText(/Approve & Send/));

    await waitFor(() => {
      const approveCalls = fetchMock.mock.calls.filter((c: any[]) =>
        c[0]?.includes('/approve')
      );
      expect(approveCalls.length).toBe(1);
      const body = JSON.parse(approveCalls[0][1]?.body || '{}');
      expect(body.send_welcome).toBe(true);
      expect(body.final_body).toBeUndefined();
    });
  });
});
