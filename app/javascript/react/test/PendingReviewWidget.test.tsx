import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

// Import the component at module level to avoid issues with fake timers
import { PendingReviewWidget } from '../PendingReviewWidget';

describe('PendingReviewWidget', () => {
  const mockPosts = [
    {
      id: 1,
      title: 'Test Post One',
      view_url: '/posts/test-post-one',
      created_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), // 2 days ago
    },
    {
      id: 2,
      title: 'Test Post Two',
      view_url: '/posts/test-post-two',
      created_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(), // 5 days ago
    },
  ];

  const mockCsrfToken = 'test-csrf-token';
  const mockDraftsUrl = '/posts/drafts';

  beforeEach(() => {
    vi.mocked(fetch).mockReset();
  });

  describe('Rendering', () => {
    it('renders pending posts with titles', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={2}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(screen.getByText('Test Post One')).toBeInTheDocument();
      expect(screen.getByText('Test Post Two')).toBeInTheDocument();
    });

    it('shows the total count badge', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={121}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(screen.getByText('121')).toBeInTheDocument();
      expect(screen.getByText('Pending Review')).toBeInTheDocument();
    });

    it('shows "View all drafts" link when count > 5', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={10}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      // Should have multiple "View all drafts" links (header and footer)
      const links = screen.getAllByText(/View all.*drafts/);
      expect(links.length).toBeGreaterThan(0);
    });

    it('hides "View all drafts" link when count <= 5', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={2}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(screen.queryByText(/View all.*drafts/)).not.toBeInTheDocument();
    });

    it('shows relative time for posts', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={2}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(screen.getByText('2 days ago')).toBeInTheDocument();
      expect(screen.getByText('5 days ago')).toBeInTheDocument();
    });

    it('returns null when no posts', () => {
      const { container } = render(
        <PendingReviewWidget
          initialPosts={[]}
          totalCount={0}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(container.innerHTML).toBe('');
    });
  });

  describe('Approve action', () => {
    it('calls approve API when clicking approve button', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...mockPosts[0], status: 'published' } }),
      } as Response);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const approveButtons = screen.getAllByTitle('Approve');
      fireEvent.click(approveButtons[0]);

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          `/admin/posts/${mockPosts[0].id}/approve`,
          expect.objectContaining({
            method: 'PATCH',
            headers: expect.objectContaining({
              'X-CSRF-Token': mockCsrfToken,
            }),
          })
        );
      });
    });

    it('shows success message after approve', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...mockPosts[0], status: 'published' } }),
      } as Response);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const approveButtons = screen.getAllByTitle('Approve');
      fireEvent.click(approveButtons[0]);

      await waitFor(() => {
        expect(screen.getByText(/"Test Post One" was approved/)).toBeInTheDocument();
      });
    });
  });

  describe('Reject action', () => {
    it('calls reject API when clicking reject button', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...mockPosts[0], status: 'rejected' } }),
      } as Response);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const rejectButtons = screen.getAllByTitle('Reject');
      fireEvent.click(rejectButtons[0]);

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          `/admin/posts/${mockPosts[0].id}/reject`,
          expect.objectContaining({
            method: 'PATCH',
            headers: expect.objectContaining({
              'X-CSRF-Token': mockCsrfToken,
            }),
          })
        );
      });
    });

    it('shows success message after reject', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...mockPosts[0], status: 'rejected' } }),
      } as Response);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const rejectButtons = screen.getAllByTitle('Reject');
      fireEvent.click(rejectButtons[0]);

      await waitFor(() => {
        expect(screen.getByText(/"Test Post One" was rejected/)).toBeInTheDocument();
      });
    });
  });

  describe('Loading state', () => {
    it('shows spinner during approve action', async () => {
      let resolvePromise: (value: Response) => void;
      const pendingPromise = new Promise<Response>((resolve) => {
        resolvePromise = resolve;
      });

      vi.mocked(fetch).mockReturnValueOnce(pendingPromise);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const approveButtons = screen.getAllByTitle('Approve');
      fireEvent.click(approveButtons[0]);

      // Should show spinner (SVG with animate-spin class)
      await waitFor(() => {
        const spinner = document.querySelector('.animate-spin');
        expect(spinner).toBeInTheDocument();
      });

      // Resolve the promise
      await act(async () => {
        resolvePromise!({
          ok: true,
          json: async () => ({ post: { ...mockPosts[0], status: 'published' } }),
        } as Response);
      });

      // Spinner should disappear, success message should show
      await waitFor(() => {
        expect(screen.getByText(/"Test Post One" was approved/)).toBeInTheDocument();
      });
    });

    it('disables both buttons during action', async () => {
      let resolvePromise: (value: Response) => void;
      const pendingPromise = new Promise<Response>((resolve) => {
        resolvePromise = resolve;
      });

      vi.mocked(fetch).mockReturnValueOnce(pendingPromise);

      render(
        <PendingReviewWidget
          initialPosts={[mockPosts[0]]}
          totalCount={1}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      const approveButton = screen.getByTitle('Approve');
      const rejectButton = screen.getByTitle('Reject');

      fireEvent.click(approveButton);

      // Both buttons should be disabled
      await waitFor(() => {
        expect(approveButton).toBeDisabled();
        expect(rejectButton).toBeDisabled();
      });

      // Resolve
      await act(async () => {
        resolvePromise!({
          ok: true,
          json: async () => ({ post: { ...mockPosts[0], status: 'published' } }),
        } as Response);
      });
    });
  });

  describe('Multiple posts', () => {
    it('handles actions on individual posts independently', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...mockPosts[0], status: 'published' } }),
      } as Response);

      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={2}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      // Both posts should be visible
      expect(screen.getByText('Test Post One')).toBeInTheDocument();
      expect(screen.getByText('Test Post Two')).toBeInTheDocument();

      // Approve the first post
      const approveButtons = screen.getAllByTitle('Approve');
      fireEvent.click(approveButtons[0]);

      // First post shows success message
      await waitFor(() => {
        expect(screen.getByText(/"Test Post One" was approved/)).toBeInTheDocument();
      });

      // Second post should still be visible and actionable
      expect(screen.getByText('Test Post Two')).toBeInTheDocument();
    });
  });

  describe('Count management', () => {
    it('shows correct count in badge', () => {
      render(
        <PendingReviewWidget
          initialPosts={mockPosts}
          totalCount={42}
          csrfToken={mockCsrfToken}
          draftsUrl={mockDraftsUrl}
        />
      );

      expect(screen.getByText('42')).toBeInTheDocument();
    });
  });
});
