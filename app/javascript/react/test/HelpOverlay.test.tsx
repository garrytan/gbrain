import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { HelpOverlay } from '../membership_reviewer/HelpOverlay';

describe('HelpOverlay', () => {
  it('renders nothing when closed', () => {
    const { container } = render(<HelpOverlay open={false} onClose={vi.fn()} isV2={true} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders shortcuts when open', () => {
    render(<HelpOverlay open={true} onClose={vi.fn()} isV2={true} />);
    expect(screen.getByText('Keyboard Shortcuts')).toBeInTheDocument();
    expect(screen.getByText('Next applicant')).toBeInTheDocument();
    expect(screen.getByText('Queue draft')).toBeInTheDocument();
    expect(screen.getByText('Archive')).toBeInTheDocument();
    expect(screen.getByText('Block (permanent)')).toBeInTheDocument();
    expect(screen.getByText('Send all queued')).toBeInTheDocument();
  });

  it('calls onClose when backdrop is clicked', () => {
    const onClose = vi.fn();
    render(<HelpOverlay open={true} onClose={onClose} isV2={true} />);
    // Click the backdrop (outer div)
    fireEvent.click(screen.getByText('Keyboard Shortcuts').closest('.absolute')!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when X button is clicked', () => {
    const onClose = vi.fn();
    render(<HelpOverlay open={true} onClose={onClose} isV2={true} />);
    fireEvent.click(screen.getByText('\u00D7'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows v2-only shortcuts for v2', () => {
    render(<HelpOverlay open={true} onClose={vi.fn()} isV2={true} />);
    expect(screen.getByText('Generate outreach')).toBeInTheDocument();
    expect(screen.getByText('Decision tab')).toBeInTheDocument();
    expect(screen.getByText('Reject')).toBeInTheDocument();
  });

  it('hides v2-only shortcuts for v1', () => {
    render(<HelpOverlay open={true} onClose={vi.fn()} isV2={false} />);
    expect(screen.queryByText('Generate outreach')).not.toBeInTheDocument();
    expect(screen.queryByText('Decision tab')).not.toBeInTheDocument();
  });

  it('shows v1-only shortcuts for v1', () => {
    render(<HelpOverlay open={true} onClose={vi.fn()} isV2={false} />);
    expect(screen.getByText('Approve without email')).toBeInTheDocument();
  });

  it('hides v1-only shortcuts for v2', () => {
    render(<HelpOverlay open={true} onClose={vi.fn()} isV2={true} />);
    expect(screen.queryByText('Approve without email')).not.toBeInTheDocument();
  });
});
