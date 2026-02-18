import { describe, it, expect } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { UserInfoPanel } from './UserInfoPanel';

const fullProps = {
  name: 'Jane Doe',
  email: 'jane@example.com',
  affinityScore: 65,
  adminSummary: 'Active YIMBY advocate',
  membershipStatus: 'active',
  socialConnections: [
    { provider: 'x', username: 'janedoe', profile_url: 'https://x.com/janedoe' },
    { provider: 'linkedin', username: null, profile_url: 'https://linkedin.com/in/jane' },
  ],
  memories: [
    { category: 'personal', content: 'Lives in the Mission' },
    { category: 'civic', content: 'Attends planning meetings' },
  ],
};

describe('UserInfoPanel', () => {
  it('renders name and email', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('Jane Doe')).toBeTruthy();
    expect(screen.getByText('jane@example.com')).toBeTruthy();
  });

  it('renders affinity score with color', () => {
    render(<UserInfoPanel {...fullProps} />);
    const badge = screen.getByText('Score: 65');
    expect(badge).toBeTruthy();
    // Score 65 >= 50, so color should be green (#059669)
    // JSDOM normalizes hex to rgb
    expect(badge.style.color).toBe('rgb(5, 150, 105)');
  });

  it('renders membership status', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('active')).toBeTruthy();
  });

  it('renders social connections with correct format', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('@janedoe')).toBeTruthy();
    expect(screen.getByText('linkedin')).toBeTruthy();
  });

  it('renders admin summary', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('Active YIMBY advocate')).toBeTruthy();
  });

  it('renders memories', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('Memories')).toBeTruthy();
    expect(screen.getByText('Lives in the Mission')).toBeTruthy();
    expect(screen.getByText('Attends planning meetings')).toBeTruthy();
  });

  it('renders category labels for memories', () => {
    render(<UserInfoPanel {...fullProps} />);
    expect(screen.getByText('personal:')).toBeTruthy();
    expect(screen.getByText('civic:')).toBeTruthy();
  });

  it('handles null affinity score gracefully', () => {
    render(<UserInfoPanel {...fullProps} affinityScore={null} />);
    expect(screen.queryByText(/Score:/)).toBeNull();
  });

  it('handles null admin summary gracefully', () => {
    render(<UserInfoPanel {...fullProps} adminSummary={null} />);
    expect(screen.queryByText('Active YIMBY advocate')).toBeNull();
  });

  it('handles empty social connections', () => {
    render(<UserInfoPanel {...fullProps} socialConnections={[]} />);
    expect(screen.queryByText('@janedoe')).toBeNull();
  });

  it('handles empty memories', () => {
    render(<UserInfoPanel {...fullProps} memories={[]} />);
    expect(screen.queryByText('Memories')).toBeNull();
  });

  it('handles null membership status', () => {
    render(<UserInfoPanel {...fullProps} membershipStatus={null} />);
    expect(screen.queryByText('active')).toBeNull();
  });

  it('renders negative scores with red color', () => {
    render(<UserInfoPanel {...fullProps} affinityScore={-15} />);
    const badge = screen.getByText('Score: -15');
    expect(badge.style.color).toBe('rgb(220, 38, 38)');
  });

  it('links name to admin user page when userId provided', () => {
    render(<UserInfoPanel {...fullProps} userId={42} />);
    const link = screen.getByText('Jane Doe').closest('a');
    expect(link).toBeTruthy();
    expect(link!.getAttribute('href')).toBe('/admin/users/42');
    expect(link!.getAttribute('target')).toBe('_blank');
  });

  it('renders plain text name when no userId', () => {
    render(<UserInfoPanel {...fullProps} userId={undefined} />);
    const nameEl = screen.getByText('Jane Doe');
    expect(nameEl.closest('a')).toBeNull();
  });
});
