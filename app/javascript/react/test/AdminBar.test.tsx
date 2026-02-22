import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

describe('AdminBar', () => {
  const mockCsrfToken = 'test-csrf-token';

  const createMockPost = (overrides = {}) => ({
    id: 1,
    title: 'Test Post',
    status: 'draft' as const,
    generation_status: 'generated' as const,
    can_regenerate: true,
    user_prompt: '',
    content_bundle: {
      id: 130,
      item_count: 7,
    },
    generation_meta: {
      confidence: 'high' as const,
      confidence_reason: 'All sources corroborate',
      missing_info: [],
      confusion: [],
    },
    linked_bundles: [],
    edit_url: '/admin/posts/1/edit',
    view_url: '/posts/test-post',
    latest_x_thread: null,
    can_design_thread: false,
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetch).mockReset();
  });

  describe('Status badges', () => {
    it('shows Draft badge for draft posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Draft')).toBeInTheDocument();
    });

    it('shows Published badge for published posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Published')).toBeInTheDocument();
    });

    it('shows Hidden badge for hidden posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'hidden' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Hidden')).toBeInTheDocument();
    });

    it('shows Rejected badge for rejected posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'rejected' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Rejected')).toBeInTheDocument();
    });

    it('shows generation status badge', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'generated' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Generated')).toBeInTheDocument();
    });
  });

  describe('Action buttons for draft posts', () => {
    it('shows Approve and Reject buttons', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Approve')).toBeInTheDocument();
      expect(screen.getByText('Reject')).toBeInTheDocument();
    });

    it('clicking Approve transitions to Published', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Approve'));

      await waitFor(() => {
        expect(screen.getByText('Published')).toBeInTheDocument();
        expect(screen.getByText('Hide')).toBeInTheDocument();
      });
    });

    it('clicking Reject transitions to Rejected', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'rejected' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Reject'));

      await waitFor(() => {
        expect(screen.getByText('Rejected')).toBeInTheDocument();
        expect(screen.getByText('Unreject')).toBeInTheDocument();
      });
    });
  });

  describe('Action buttons for published posts', () => {
    it('shows Hide and Archive buttons', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Hide')).toBeInTheDocument();
      expect(screen.getByText('Archive')).toBeInTheDocument();
    });

    it('clicking Hide transitions to Hidden', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'hidden' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Hide'));

      await waitFor(() => {
        expect(screen.getByText('Hidden')).toBeInTheDocument();
        expect(screen.getByText('Unhide')).toBeInTheDocument();
      });
    });
  });

  describe('Action buttons for hidden posts', () => {
    it('shows Unhide and Archive buttons', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'hidden' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Unhide')).toBeInTheDocument();
      expect(screen.getByText('Archive')).toBeInTheDocument();
    });

    it('clicking Unhide transitions to Published', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'hidden' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Unhide'));

      await waitFor(() => {
        expect(screen.getByText('Published')).toBeInTheDocument();
        expect(screen.getByText('Hide')).toBeInTheDocument();
      });
    });
  });

  describe('Action buttons for rejected posts', () => {
    it('shows Unreject button', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'rejected' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Unreject')).toBeInTheDocument();
    });

    it('clicking Unreject transitions to Draft', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'rejected' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'draft' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Unreject'));

      await waitFor(() => {
        expect(screen.getByText('Draft')).toBeInTheDocument();
        expect(screen.getByText('Approve')).toBeInTheDocument();
      });
    });
  });

  describe('Regenerate/Reingest', () => {
    it('shows Regenerate and Reingest buttons in Revise section', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.getByText('Reingest')).toBeInTheDocument();
      });
    });

    it('clicking Regenerate shows generating state', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Revise section and click Regenerate
      fireEvent.click(screen.getByText('Revise Post'));
      await waitFor(() => screen.getByText('Regenerate'));
      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        expect(screen.getByText('Generating...')).toBeInTheDocument();
      });
    });

    it('clicking Reingest shows reingest progress indicator', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'reingesting', status: 'draft' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Revise section and click Reingest
      fireEvent.click(screen.getByText('Revise Post'));
      await waitFor(() => screen.getByText('Reingest'));
      fireEvent.click(screen.getByText('Reingest'));

      await waitFor(() => {
        expect(screen.getByTestId('reingest-progress')).toBeInTheDocument();
      });
    });

    it('does not show regenerate buttons for manual posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: false, generation_status: 'manual' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        expect(screen.getByText('Manual post - regeneration not available')).toBeInTheDocument();
        expect(screen.queryByText('Regenerate')).not.toBeInTheDocument();
      });
    });

    it('shows regenerate buttons when can_regenerate is true', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: true, generation_status: 'generated' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.getByText('Reingest')).toBeInTheDocument();
        expect(screen.queryByText('Manual post - regeneration not available')).not.toBeInTheDocument();
      });
    });
  });

  describe('Bundle info', () => {
    it('shows bundle info when present', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText(/Bundle #130/)).toBeInTheDocument();
      expect(screen.getByText(/7 items/)).toBeInTheDocument();
      expect(screen.getByText(/HIGH confidence/)).toBeInTheDocument();
    });
  });

  describe('Loading states', () => {
    it('shows spinner and loading text during action', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      let resolvePromise: (value: Response) => void;
      const pendingPromise = new Promise<Response>((resolve) => {
        resolvePromise = resolve;
      });

      vi.mocked(fetch).mockReturnValueOnce(pendingPromise);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Hide'));

      await waitFor(() => {
        expect(screen.getByText('Hiding...')).toBeInTheDocument();
      });

      // Resolve the promise
      resolvePromise!({
        ok: true,
        json: async () => ({ post: { ...post, status: 'hidden' } }),
      } as Response);

      await waitFor(() => {
        expect(screen.getByText('Unhide')).toBeInTheDocument();
      });
    });
  });

  describe('Full state flow: Draft -> Published -> Hidden -> Published', () => {
    it('completes the full cycle', async () => {
      const { AdminBar } = await import('../AdminBar');
      let post = createMockPost({ status: 'draft' });

      vi.mocked(fetch)
        // Approve
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ post: { ...post, status: 'published' } }),
        } as Response)
        // Hide
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ post: { ...post, status: 'hidden' } }),
        } as Response)
        // Unhide
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ post: { ...post, status: 'published' } }),
        } as Response);

      const { rerender } = render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Step 1: Draft -> Published
      expect(screen.getByText('Draft')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Approve'));
      await waitFor(() => expect(screen.getByText('Published')).toBeInTheDocument());

      // Step 2: Published -> Hidden
      fireEvent.click(screen.getByText('Hide'));
      await waitFor(() => expect(screen.getByText('Hidden')).toBeInTheDocument());

      // Step 3: Hidden -> Published
      fireEvent.click(screen.getByText('Unhide'));
      await waitFor(() => expect(screen.getByText('Published')).toBeInTheDocument());
    });
  });

  describe('Full state flow: Draft -> Rejected -> Draft', () => {
    it('completes the rejection cycle', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(confirm).mockReturnValue(true);

      vi.mocked(fetch)
        // Reject
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ post: { ...post, status: 'rejected' } }),
        } as Response)
        // Unreject
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ post: { ...post, status: 'draft' } }),
        } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Step 1: Draft -> Rejected
      expect(screen.getByText('Draft')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Reject'));
      await waitFor(() => expect(screen.getByText('Rejected')).toBeInTheDocument());

      // Step 2: Rejected -> Draft
      fireEvent.click(screen.getByText('Unreject'));
      await waitFor(() => {
        expect(screen.getByText('Draft')).toBeInTheDocument();
        expect(screen.getByText('Approve')).toBeInTheDocument();
      });
    });
  });

  describe('Design X Thread', () => {
    it('shows Design X Thread button when can_design_thread is true', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: true });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        expect(screen.getByText('Design X Thread')).toBeInTheDocument();
      });
    });

    it('hides Design X Thread button when can_design_thread is false', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: false });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.queryByText('Design X Thread')).not.toBeInTheDocument();
      });
    });

    it('shows Open Thread link when latest_x_thread exists', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_design_thread: true,
        latest_x_thread: { id: 42, url: '/admin/x_threads/42', status: 'draft' },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));

      await waitFor(() => {
        const link = screen.getByText('Open Thread');
        expect(link).toBeInTheDocument();
        expect(link.closest('a')).toHaveAttribute('href', '/admin/x_threads/42');
      });
    });

    it('POSTs to /admin/x_threads with direction when clicking Design X Thread', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: true });

      // Mock window.location.href setter for redirect
      const originalLocation = window.location;
      delete (window as any).location;
      let redirectedTo = '';
      window.location = {
        ...originalLocation,
        get href() { return ''; },
        set href(url: string) { redirectedTo = url; },
      } as any;

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ thread: { id: 99 } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open the Revise Post section
      fireEvent.click(screen.getByText('Revise Post'));
      await waitFor(() => screen.getByText('Design X Thread'));

      // Type direction into the textarea
      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/);
      fireEvent.change(textarea, { target: { value: 'focus on housing data' } });

      // Click Design X Thread
      fireEvent.click(screen.getByText('Design X Thread'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith('/admin/x_threads', expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ post_id: 1, direction: 'focus on housing data' }),
        }));
        expect(redirectedTo).toBe('/admin/x_threads/99');
      });

      // Restore window.location
      window.location = originalLocation;
    });
  });

  describe('Reingest progress indicator', () => {
    it('shows progress bar with step info during reingest', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'step_2_discovery' });

      // Mock the polling response with step info
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          status: 'step_2_discovery',
          step: { number: 2, total: 4, label: 'Discovering content' },
        }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Should show the reingest progress component
      const progress = screen.getByTestId('reingest-progress');
      expect(progress).toBeInTheDocument();

      // Should show progress segments
      const segments = screen.getByTestId('progress-segments');
      expect(segments).toBeInTheDocument();
      expect(segments.children).toHaveLength(4);
    });

    it('shows step label from polling response', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'step_3_parallel_io' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          status: 'step_3_parallel_io',
          step: { number: 3, total: 4, label: 'Fetching content' },
        }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Wait for polling to update step info
      await waitFor(() => {
        const label = screen.getByTestId('step-label');
        expect(label.textContent).toContain('Step 3/4');
        expect(label.textContent).toContain('Fetching content');
      }, { timeout: 5000 });
    });

    it('does not show reingest progress for simple generating status', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'generating' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'generating' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Should NOT show reingest progress
      expect(screen.queryByTestId('reingest-progress')).not.toBeInTheDocument();
      // Should show regular generating indicator
      expect(screen.getByText('Generating...')).toBeInTheDocument();
    });
  });

  describe('Page redirect/reload on generation completion', () => {
    it('reloads page when generation completes on show page', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'generating' });
      const reloadMock = vi.fn();

      // Mock window.location.reload
      const originalLocation = window.location;
      delete (window as any).location;
      window.location = { ...originalLocation, reload: reloadMock } as any;

      vi.mocked(fetch)
        // First poll - still generating
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generating' }),
        } as Response)
        // Second poll - completed
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generated' }),
        } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Wait for polling to detect completion and trigger reload
      await waitFor(() => {
        expect(reloadMock).toHaveBeenCalled();
      }, { timeout: 5000 });

      // Restore window.location
      window.location = originalLocation;
    });

    it('redirects to view_url when generation completes on edit page', async () => {
      const { AdminBar } = await import('../AdminBar');
      const viewUrl = '/posts/test-post';
      const post = createMockPost({ generation_status: 'generating', view_url: viewUrl });

      // Mock window.location.href setter
      const originalLocation = window.location;
      delete (window as any).location;
      let redirectedTo = '';
      window.location = {
        ...originalLocation,
        get href() { return ''; },
        set href(url: string) { redirectedTo = url; },
      } as any;

      vi.mocked(fetch)
        // First poll - still generating
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generating' }),
        } as Response)
        // Second poll - completed
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generated' }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      // Wait for polling to detect completion and trigger redirect
      await waitFor(() => {
        expect(redirectedTo).toBe(viewUrl);
      }, { timeout: 5000 });

      // Restore window.location
      window.location = originalLocation;
    });

    it('redirects to view_url when reingest completes on edit page', async () => {
      const { AdminBar } = await import('../AdminBar');
      const viewUrl = '/posts/test-post';
      const post = createMockPost({ generation_status: 'reingesting', view_url: viewUrl });

      // Mock window.location.href setter
      const originalLocation = window.location;
      delete (window as any).location;
      let redirectedTo = '';
      window.location = {
        ...originalLocation,
        get href() { return ''; },
        set href(url: string) { redirectedTo = url; },
      } as any;

      vi.mocked(fetch)
        // First poll - still reingesting
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'reingesting' }),
        } as Response)
        // Second poll - completed
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generated' }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      // Wait for polling to detect completion and trigger redirect
      await waitFor(() => {
        expect(redirectedTo).toBe(viewUrl);
      }, { timeout: 5000 });

      // Restore window.location
      window.location = originalLocation;
    });
  });
});
