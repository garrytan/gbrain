import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return { ...actual, apiFetch: apiFetchMock };
});

import SendingProgress from '../shared/SendingProgress';

const mockRun = {
  status: 'sending',
  total_count: 5,
  sent_count: 0,
  skipped_count: 0,
  failed_count: 0,
};

describe('SendingProgress', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('renders progress bar with initial counts', () => {
    apiFetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve(mockRun) });

    render(
      <SendingProgress
        run={mockRun}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={vi.fn()}
      />
    );

    expect(screen.getByText('Sending emails...')).toBeInTheDocument();
    expect(screen.getByText(/0 \/ 5/)).toBeInTheDocument();
  });

  it('polls statusUrl and updates progress', async () => {
    const updatedStatus = { ...mockRun, sent_count: 3 };
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/status.json') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(updatedStatus) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    render(
      <SendingProgress
        run={mockRun}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={vi.fn()}
      />
    );

    // Wait for the 2s poll interval to fire and update
    await waitFor(() => {
      expect(screen.getByText(/3 \/ 5/)).toBeInTheDocument();
      expect(screen.getByText(/3 sent/)).toBeInTheDocument();
    }, { timeout: 5000 });
  }, 10000);

  it('calls onEmailsUpdate with list data each tick', async () => {
    const emailItems = [{ id: 1, status: 'sent' }, { id: 2, status: 'sending' }];
    const counts = { to_review: 1, sent: 1, skipped: 0, all: 2 };
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/status.json') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(mockRun) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: emailItems, counts }) });
    });

    const onEmailsUpdate = vi.fn();
    render(
      <SendingProgress
        run={mockRun}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={vi.fn()}
        onEmailsUpdate={onEmailsUpdate}
      />
    );

    await waitFor(() => {
      expect(onEmailsUpdate).toHaveBeenCalledWith(emailItems, counts);
    }, { timeout: 5000 });
  }, 10000);

  it('calls onComplete after grace period when status transitions from sending', async () => {
    const completedStatus = { ...mockRun, status: 'sent', sent_count: 5 };
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/status.json') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(completedStatus) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    const onComplete = vi.fn();
    render(
      <SendingProgress
        run={mockRun}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={onComplete}
      />
    );

    // Grace period requires 3 consecutive non-sending polls (3 × 2s = 6s)
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent', sent_count: 5 }));
    }, { timeout: 10000 });
  }, 15000);

  it('shows skipped and failed counts in breakdown', () => {
    const runWithFailures = { ...mockRun, sent_count: 2, skipped_count: 1, failed_count: 1 };
    apiFetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve(runWithFailures) });

    render(
      <SendingProgress
        run={runWithFailures}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={vi.fn()}
      />
    );

    expect(screen.getByText(/4 \/ 5/)).toBeInTheDocument();
    expect(screen.getByText(/2 sent/)).toBeInTheDocument();
    expect(screen.getByText(/1 skipped/)).toBeInTheDocument();
    expect(screen.getByText(/1 failed/)).toBeInTheDocument();
  });

  it('handles status poll errors gracefully', async () => {
    apiFetchMock.mockRejectedValue(new Error('Network error'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <SendingProgress
        run={mockRun}
        statusUrl="/status.json"
        listUrl="/emails.json"
        csrfToken="token"
        onComplete={vi.fn()}
      />
    );

    // Wait long enough for a poll attempt
    await new Promise(r => setTimeout(r, 2500));

    // Should not crash — component still renders
    expect(screen.getByText('Sending emails...')).toBeInTheDocument();
    consoleSpy.mockRestore();
  }, 10000);
});
