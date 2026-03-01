import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { CopyBar } from '../CopyBar';

describe('CopyBar', () => {
  let mockWriteText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockWriteText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: mockWriteText },
    });
  });

  it('copy response button copies message content', async () => {
    render(<CopyBar responseContent="Hello world" />);
    const btn = screen.getByLabelText('Copy response');
    await act(async () => { fireEvent.click(btn); });
    expect(mockWriteText).toHaveBeenCalledWith('Hello world');
  });

  it('copy input button copies paired user message', async () => {
    render(<CopyBar responseContent="Response" inputContent="User question" />);
    const btn = screen.getByLabelText('Copy input');
    await act(async () => { fireEvent.click(btn); });
    expect(mockWriteText).toHaveBeenCalledWith('User question');
  });

  it('copy reasoning button copies traces + response', async () => {
    render(<CopyBar responseContent="Answer" reasoningContent="My reasoning here" />);
    const btn = screen.getByLabelText('Copy reasoning');
    await act(async () => { fireEvent.click(btn); });
    expect(mockWriteText).toHaveBeenCalledWith('My reasoning here');
  });

  it('shows Copied confirmation after click', async () => {
    render(<CopyBar responseContent="Hello" />);
    const btn = screen.getByLabelText('Copy response');
    await act(async () => { fireEvent.click(btn); });
    expect(screen.getByText('Copied')).toBeInTheDocument();
  });

  it('confirmation resets after 1200ms', async () => {
    vi.useFakeTimers();
    render(<CopyBar responseContent="Hello" />);
    const btn = screen.getByLabelText('Copy response');
    await act(async () => { fireEvent.click(btn); });
    expect(screen.getByText('Copied')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1200); });
    expect(screen.queryByText('Copied')).not.toBeInTheDocument();
    vi.useRealTimers();
  });

  it('clipboard API failure does not throw', async () => {
    mockWriteText.mockRejectedValue(new Error('Clipboard blocked'));
    render(<CopyBar responseContent="Hello" />);
    const btn = screen.getByLabelText('Copy response');
    // Should not throw
    await act(async () => { fireEvent.click(btn); });
    expect(screen.queryByText('Copied')).not.toBeInTheDocument();
  });

  it('bar has opacity classes for hover visibility', () => {
    render(<CopyBar responseContent="Hello" />);
    const bar = screen.getByTestId('copy-bar');
    expect(bar.className).toContain('opacity-0');
    expect(bar.className).toContain('group-hover:opacity-100');
  });
});
