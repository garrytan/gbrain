import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

vi.mock('../shared/UserNotesWidget', () => ({
  UserNotesWidget: ({ userId, csrfToken }: { userId: number; csrfToken: string }) => (
    <div data-testid="user-notes-widget">Notes (userId={userId})</div>
  ),
}));

import { UserContextPanel } from '../shared/UserContextPanel';
import type { UserContextPanelProps } from '../shared/UserContextPanel';

const fullProps: UserContextPanelProps = {
  name: 'Jane Chen',
  email: 'jane@example.com',
  userId: 10,
  affinityScore: 62,
  adminSummary: 'YIMBY tech founder, pro-housing.',
  membershipStatus: 'active',
  location: 'Oakland, CA',
  appliedAt: '2026-02-01T10:00:00Z',
  approvedAt: '2026-02-05T10:00:00Z',
  approvedBy: { id: 1, name: 'Admin' },
  lifetime: true,
  recommendation: 'approve',
  affinityReasoning: 'Strong YIMBY alignment, pro-housing advocacy.',
  flags: [
    { category: 'pro_housing', severity: 'positive', detail: 'Active YIMBY advocate' },
    { category: 'social_media', severity: 'low', detail: 'Limited online presence' },
  ],
  essays: {
    why_join: 'I want to build more housing in the Bay Area.',
    civic_issues: 'Housing affordability and homelessness',
    most_broken: null,
    influential_leader: 'Scott Wiener',
    grew_up: null,
    civic_anger_story: null,
  },
  socialConnections: [
    { provider: 'x', username: 'janechen_oak', profile_url: 'https://x.com/janechen_oak', verified: true },
    { provider: 'linkedin', username: 'janechen', profile_url: 'https://linkedin.com/in/janechen', verified: false },
  ],
  memories: [
    { category: 'personal', content: 'Works as an architect in SF' },
    { category: 'issue', content: 'ADU project ongoing in the Mission' },
  ],
};

describe('UserContextPanel', () => {
  it('renders essays, flags, recommendation, and screening reasoning', () => {
    render(<UserContextPanel {...fullProps} />);

    // Essays
    expect(screen.getByText('I want to build more housing in the Bay Area.')).toBeInTheDocument();
    expect(screen.getByText('Housing affordability and homelessness')).toBeInTheDocument();
    expect(screen.getByText('Scott Wiener')).toBeInTheDocument();

    // Flags
    expect(screen.getByText('Active YIMBY advocate')).toBeInTheDocument();
    expect(screen.getByText('Limited online presence')).toBeInTheDocument();

    // Recommendation
    expect(screen.getByText('approve')).toBeInTheDocument();

    // Screening reasoning
    expect(screen.getByText('Strong YIMBY alignment, pro-housing advocacy.')).toBeInTheDocument();

    // Approved by
    expect(screen.getByText(/Approved by Admin/)).toBeInTheDocument();

    // Lifetime badge
    expect(screen.getByText('Lifetime')).toBeInTheDocument();
  });

  it('renders basic info: name, email, score, socials, memories', () => {
    render(<UserContextPanel {...fullProps} />);

    // Name links to admin user page
    const nameLink = screen.getByText('Jane Chen');
    expect(nameLink.closest('a')).toHaveAttribute('href', '/admin/users/10');

    // Email
    expect(screen.getByText(/jane@example\.com/)).toBeInTheDocument();

    // Location
    expect(screen.getByText(/Oakland, CA/)).toBeInTheDocument();

    // Score badge
    expect(screen.getByText(/62 - Strong/)).toBeInTheDocument();

    // Social connections
    expect(screen.getByText(/@janechen_oak/)).toBeInTheDocument();
    expect(screen.getByText(/linkedin/)).toBeInTheDocument();

    // Memories
    expect(screen.getByText('Works as an architect in SF')).toBeInTheDocument();
    expect(screen.getByText('ADU project ongoing in the Mission')).toBeInTheDocument();
  });

  it('renders Blocked badge when user is blocked', () => {
    render(<UserContextPanel {...fullProps} blocked={true} />);

    const badge = screen.getByText('Blocked');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveClass('bg-red-600', 'text-white');
  });

  it('does not render Blocked badge when user is not blocked', () => {
    render(<UserContextPanel {...fullProps} blocked={false} />);

    expect(screen.queryByText('Blocked')).toBeNull();
  });

  it('handles missing/null optional fields gracefully', () => {
    const minimalProps: UserContextPanelProps = {
      name: 'Tom Park',
      email: 'tom@example.com',
      affinityScore: null,
      adminSummary: null,
      socialConnections: [],
      memories: [],
    };

    const { container } = render(<UserContextPanel {...minimalProps} />);

    // Name renders as plain text (no link since no userId)
    expect(screen.getByText('Tom Park')).toBeInTheDocument();
    expect(screen.getByText('Tom Park').closest('a')).toBeNull();

    // No score badge
    expect(screen.queryByText(/Good|Strong|Neutral|Low/)).toBeNull();

    // No essays section
    expect(screen.queryByText('Essays')).toBeNull();

    // No screening reasoning
    expect(screen.queryByText('Screening Reasoning')).toBeNull();

    // No flags
    expect(container.querySelectorAll('[style*="background"]')).toHaveLength(0);

    // No memories section
    expect(screen.queryByText('Memories')).toBeNull();

    // No lifetime badge
    expect(screen.queryByText('Lifetime')).toBeNull();
  });

  it('renders Notes widget when userId and csrfToken are present', () => {
    render(<UserContextPanel {...fullProps} csrfToken="test-token" />);

    const widget = screen.getByTestId('user-notes-widget');
    expect(widget).toBeInTheDocument();
    expect(widget.textContent).toContain('userId=10');
  });

  it('hides Notes widget when csrfToken is missing', () => {
    render(<UserContextPanel {...fullProps} />);

    expect(screen.queryByTestId('user-notes-widget')).toBeNull();
  });

  it('renders admin rating chiclet when adminRating is provided', () => {
    render(<UserContextPanel {...fullProps} adminRating={1.5} />);

    const chiclet = screen.getByText(/★1\.5/);
    expect(chiclet).toBeInTheDocument();
    // Low rating → red color
    expect(chiclet).toHaveStyle({ color: '#dc2626' });
  });

  it('renders green admin rating chiclet for high ratings', () => {
    render(<UserContextPanel {...fullProps} adminRating={4.5} />);

    const chiclet = screen.getByText(/★4\.5/);
    expect(chiclet).toBeInTheDocument();
    expect(chiclet).toHaveStyle({ color: '#059669' });
  });

  it('does not render admin rating chiclet when adminRating is null', () => {
    render(<UserContextPanel {...fullProps} adminRating={null} />);

    expect(screen.queryByText(/★/)).toBeNull();
  });
});
