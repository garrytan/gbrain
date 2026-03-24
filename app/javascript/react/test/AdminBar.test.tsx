import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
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
    x_threads: [],
    has_org_thread: false,
    can_design_thread: false,
    ...overrides,
  });

  const mockLocalStorage = (() => {
    let store: Record<string, string> = {};
    return {
      getItem: vi.fn((key: string) => store[key] ?? null),
      setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
      removeItem: vi.fn((key: string) => { delete store[key]; }),
      clear: vi.fn(() => { store = {}; }),
      get length() { return Object.keys(store).length; },
      key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
      _setStore: (s: Record<string, string>) => { store = s; },
    };
  })();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetch).mockReset();
    // Default to expanded so existing tests pass (AdminBar is collapsed by default)
    mockLocalStorage._setStore({ 'adminbar-expanded': '1' });
    mockLocalStorage.getItem.mockImplementation((key: string) => {
      if (key === 'adminbar-expanded') return '1';
      return null;
    });
    Object.defineProperty(window, 'localStorage', { value: mockLocalStorage, writable: true });

    // Mock ResizeObserver — fires callback immediately with full-mode width (1200px)
    global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
      observe: vi.fn((el: Element) => {
        cb(
          [{ contentRect: { width: 1200, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 1200, toJSON: () => {} } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      }),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as any;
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
    const openDebugTools = async () => {
      const toggle = await screen.findByTestId('debug-tools-toggle');
      fireEvent.click(toggle);
    };

    it('shows Regenerate button but hides Reingest behind Debug tools toggle', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.queryByText('Reingest')).not.toBeInTheDocument();
      });

      // Click Debug tools toggle to reveal Reingest
      await openDebugTools();
      expect(screen.getByText('Reingest')).toBeInTheDocument();
    });

    it('clicking Regenerate shows step progress', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Revise section and click Regenerate
      await waitFor(() => screen.getByText('Regenerate'));
      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        expect(screen.getByTestId('step-progress')).toBeInTheDocument();
      });
    });

    it('clicking Reingest shows step progress indicator', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'reingesting', status: 'draft' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Debug tools and click Reingest
      await openDebugTools();
      fireEvent.click(screen.getByText('Reingest'));

      await waitFor(() => {
        expect(screen.getByTestId('step-progress')).toBeInTheDocument();
      });
    });

    it('does not show regenerate buttons for manual posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: false, generation_status: 'manual' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);



      await waitFor(() => {
        expect(screen.getByText('Manual post — regeneration not available')).toBeInTheDocument();
        expect(screen.queryByText('Regenerate')).not.toBeInTheDocument();
      });
    });

    it('tier dropdown defaults to lfg_mega and sends tier in Regenerate fetch body', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Revise section
      await waitFor(() => screen.getByText('Regenerate'));

      // Tier dropdown should default to lfg_mega when no generation_tier set
      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      expect(select.value).toBe('lfg_mega');

      // Click Regenerate with default tier
      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const regenCall = calls.find(c => (c[0] as string).includes('/regenerate'));
        expect(regenCall).toBeDefined();
        const body = JSON.parse(regenCall![1]!.body as string);
        expect(body.tier).toBe('lfg_mega');
      });
    });

    it('tier dropdown defaults to mega when versions exist', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_count: 2 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByText('Regenerate'));

      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      expect(select.value).toBe('mega');
    });

    it('tier dropdown sends lfg tier in Regenerate fetch body', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open Revise section
      await waitFor(() => screen.getByText('Regenerate'));

      // Change tier to LFG
      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      fireEvent.change(select, { target: { value: 'lfg' } });
      expect(select.value).toBe('lfg');

      // Click Regenerate
      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const regenCall = calls.find(c => (c[0] as string).includes('/regenerate'));
        expect(regenCall).toBeDefined();
        const body = JSON.parse(regenCall![1]!.body as string);
        expect(body.tier).toBe('lfg');
      });
    });

    it('tier dropdown sends tier in Reingest fetch body', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'reingesting' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Wait for tier select and change tier to LFG
      await waitFor(() => screen.getByTestId('tier-select'));
      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      fireEvent.change(select, { target: { value: 'lfg' } });
      expect(select.value).toBe('lfg');

      // Open Debug tools and click Reingest
      await openDebugTools();
      fireEvent.click(screen.getByText('Reingest'));

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const reingestCall = calls.find(c => (c[0] as string).includes('/reingest'));
        expect(reingestCall).toBeDefined();
        const body = JSON.parse(reingestCall![1]!.body as string);
        expect(body.tier).toBe('lfg');
      });
    });

    it('MEGA ULTRA LFG option is disabled when versions_count < 1', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_count: 0 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('tier-select'));

      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      const megaOption = select.querySelector('option[value="mega"]') as HTMLOptionElement;
      expect(megaOption.disabled).toBe(true);
    });

    it('MEGA ULTRA LFG option is enabled when versions_count >= 1', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_count: 2 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('tier-select'));

      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      const megaOption = select.querySelector('option[value="mega"]') as HTMLOptionElement;
      expect(megaOption.disabled).toBe(false);
    });

    it('LFG→MEGA option is disabled when versions_count >= 1', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_count: 2 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('tier-select'));

      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      const lfgMegaOption = select.querySelector('option[value="lfg_mega"]') as HTMLOptionElement;
      expect(lfgMegaOption.disabled).toBe(true);
    });

    it('LFG→MEGA option is enabled when versions_count < 1', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_count: 0 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('tier-select'));

      const select = screen.getByTestId('tier-select') as HTMLSelectElement;
      const lfgMegaOption = select.querySelector('option[value="lfg_mega"]') as HTMLOptionElement;
      expect(lfgMegaOption.disabled).toBe(false);
    });

    it('shows regenerate buttons when can_regenerate is true', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: true, generation_status: 'generated' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.getByTestId('debug-tools-toggle')).toBeInTheDocument();
        expect(screen.queryByText('Manual post — regeneration not available')).not.toBeInTheDocument();
      });

      // Reingest available behind debug toggle
      await openDebugTools();
      expect(screen.getByText('Reingest')).toBeInTheDocument();
    });

    it('auto-collapses debug tools when generation starts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'reingesting' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open debug tools and verify Reingest is visible
      await openDebugTools();
      expect(screen.getByText('Reingest')).toBeInTheDocument();

      // Click Reingest to start generation
      fireEvent.click(screen.getByText('Reingest'));

      // Debug tools section should auto-collapse
      await waitFor(() => {
        expect(screen.queryByTestId('debug-tools-section')).not.toBeInTheDocument();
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
      expect(screen.getByText('HIGH')).toBeInTheDocument();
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



      await waitFor(() => {
        expect(screen.getByText('Design X Thread')).toBeInTheDocument();
      });
    });

    it('hides Design X Thread button when can_design_thread is false', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: false });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);



      await waitFor(() => {
        expect(screen.getByText('Regenerate')).toBeInTheDocument();
        expect(screen.queryByText('Design X Thread')).not.toBeInTheDocument();
      });
    });

    it('shows Open Thread link using designer_url when available', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_design_thread: true,
        designer_url: '/admin/x_threads/designer?post_id=1',
        x_threads: [{ id: 42, url: '/admin/x_threads/42', status: 'draft' }],
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => {
        const link = screen.getByText('Open Thread');
        expect(link).toBeInTheDocument();
        expect(link.closest('a')).toHaveAttribute('href', '/admin/x_threads/designer?post_id=1');
      });
    });

    it('navigates to designer URL when clicking Design X Thread', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: true, designer_url: '/admin/x_threads/designer?post_id=1' });

      // Mock window.location.href setter for navigation
      const originalLocation = window.location;
      delete (window as any).location;
      let navigatedTo = '';
      window.location = {
        ...originalLocation,
        get href() { return ''; },
        set href(url: string) { navigatedTo = url; },
      } as any;

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByText('Design X Thread'));

      // Click Design X Thread — should navigate to designer, not POST
      fireEvent.click(screen.getByText('Design X Thread'));

      expect(navigatedTo).toBe('/admin/x_threads/designer?post_id=1');

      // Restore window.location
      window.location = originalLocation;
    });
  });

  describe('Step progress indicator', () => {
    it('shows progress bar with step info during reingest', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'step_2_discovery' });

      // Mock the polling response with step info
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          status: 'step_2_discovery',
          step: { number: 2, total: 6, label: 'Discovering content' },
        }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Should show the step progress component
      const progress = screen.getByTestId('step-progress');
      expect(progress).toBeInTheDocument();

      // Should show progress segments (default 3 before poll returns)
      const segments = screen.getByTestId('progress-segments');
      expect(segments).toBeInTheDocument();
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

    it('shows step progress for simple generating status too', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'generating' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'generating' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // All generating flows now show step progress (unified)
      expect(screen.getByTestId('step-progress')).toBeInTheDocument();
    });
  });

  describe('SourceFinder', () => {
    const createSourceFinderPost = (overrides = {}) => createMockPost({
      search_sources_url: '/admin/posts/1/search_sources',
      search_sources_status_url: '/admin/posts/1/search_sources_status',
      ...overrides,
    });

    const mockCompleteResponse = {
      clusters: [
        {
          headline: 'Housing Reform Impact',
          angle: 'policy analysis',
          why_interesting: 'New data on permit reform outcomes',
          worthiness_score: 85,
          evidence_preview: [
            { title: 'SF Zoning Reform', url: 'https://sfchronicle.com/zoning', date: '2026-02-20' },
            { title: 'Permit Data', url: 'https://sfgov.org/permits', date: '2026-02-19' },
          ],
          editorial_brief: 'Add permit data to support the thesis.',
        },
        {
          headline: 'Community Response',
          worthiness_score: 55,
          evidence_preview: [
            { title: 'Neighbors React', url: 'https://missionlocal.org/react', date: '2026-02-21' },
          ],
        },
      ],
      query: 'housing reform',
      article_count: 12,
    };

    it('renders search button in Revise section when search_sources_url present', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        const btn = screen.getByTestId('source-finder-search-btn');
        expect(btn).toBeInTheDocument();
        expect(btn).toHaveTextContent('Search');
      });
    });

    it('renders search query as a textarea (not input)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        const el = screen.getByTestId('source-finder-query');
        expect(el.tagName).toBe('TEXTAREA');
        expect(el.className).toContain('overflow-hidden');
        expect(el.className).toContain('resize-none');
      });
    });

    it('pre-fills query with post title when no suggested_searches', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({ title: 'My Custom Title' });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        const textarea = screen.getByTestId('source-finder-query') as HTMLTextAreaElement;
        expect(textarea.value).toBe('My Custom Title');
      });
    });

    it('pre-fills query with first suggested_search when available', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({
        title: 'Original Title',
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
          suggested_searches: ['SF building permits 2024', 'SB 423 opposition'],
        },
      });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        const textarea = screen.getByTestId('source-finder-query') as HTMLTextAreaElement;
        expect(textarea.value).toBe('SF building permits 2024');
      });
    });

    it('renders suggestion chips when suggested_searches present', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
          suggested_searches: ['SF permits 2024', 'YIMBY SB 423'],
        },
      });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByTestId('source-finder-chips')).toBeInTheDocument();
        const chips = screen.getAllByTestId('source-finder-chip');
        expect(chips).toHaveLength(2);
        expect(chips[0].textContent).toBe('SF permits 2024');
        expect(chips[1].textContent).toBe('YIMBY SB 423');
      });
    });

    it('does not render chips when no suggested_searches', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => screen.getByTestId('source-finder'));
      expect(screen.queryByTestId('source-finder-chips')).not.toBeInTheDocument();
    });

    it('chip click appends text to textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
          suggested_searches: ['SF permits 2024', 'YIMBY SB 423'],
        },
      });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => screen.getByTestId('source-finder-chips'));

      // Textarea should start with the first suggestion
      const textarea = screen.getByTestId('source-finder-query') as HTMLTextAreaElement;
      expect(textarea.value).toBe('SF permits 2024');

      // Click the second chip — should append
      const chips = screen.getAllByTestId('source-finder-chip');
      fireEvent.click(chips[1]);

      expect(textarea.value).toBe('SF permits 2024\nYIMBY SB 423');
    });

    it('multiple chip clicks accumulate in textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
          suggested_searches: ['query 1', 'query 2', 'query 3'],
        },
      });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => screen.getByTestId('source-finder-chips'));

      const chips = screen.getAllByTestId('source-finder-chip');
      fireEvent.click(chips[1]);
      fireEvent.click(chips[2]);

      const textarea = screen.getByTestId('source-finder-query') as HTMLTextAreaElement;
      expect(textarea.value).toBe('query 1\nquery 2\nquery 3');
    });

    it('allows editing search query', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => screen.getByTestId('source-finder-query'));

      const input = screen.getByTestId('source-finder-query') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'new query' } });
      expect(input.value).toBe('new query');
    });

    it('Search button fires POST to search_sources_url', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ search_id: 'uuid-123', status: 'searching' }),
      } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          '/admin/posts/1/search_sources',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ query: 'Test Post' }),
          })
        );
      });
    });

    it('shows spinner during searching state', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ search_id: 'uuid-123', status: 'searching' }),
      } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        expect(screen.getByText('Searching 3 providers...')).toBeInTheDocument();
      });
    });

    // Helper: trigger search and wait for complete results via real-timer polling
    const searchAndWaitForResults = async (post: ReturnType<typeof createSourceFinderPost>, result: typeof mockCompleteResponse) => {
      // Mock: 1st call = POST search_sources, 2nd call = GET status (complete)
      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ search_id: 'uuid-test', status: 'searching' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'complete', result }),
        } as Response);

      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      // Wait for polling to complete (2s interval, real timers)
      await waitFor(() => {
        expect(screen.getByTestId('source-finder-results')).toBeInTheDocument();
      }, { timeout: 5000 });
    };

    it('polls search_sources_status_url with search_id', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ search_id: 'uuid-456', status: 'searching' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'complete', result: mockCompleteResponse }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/admin/posts/1/search_sources_status?search_id=uuid-456'),
          expect.any(Object)
        );
      }, { timeout: 5000 });
    });

    it('renders cluster cards on complete status', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ search_id: 'uuid-789', status: 'searching' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'complete', result: mockCompleteResponse }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        const cards = screen.getAllByTestId('cluster-card');
        expect(cards).toHaveLength(2);
        expect(screen.getByText('Housing Reform Impact')).toBeInTheDocument();
        expect(screen.getByText('Community Response')).toBeInTheDocument();
      }, { timeout: 5000 });
    });

    it('shows error message on failed status', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ search_id: 'uuid-fail', status: 'searching' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'failed', error: 'ExaService::Error: rate limited' }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('source-finder-error')).toBeInTheDocument();
        expect(screen.getByText(/rate limited/)).toBeInTheDocument();
      }, { timeout: 5000 });
    });

    it('cluster [+] button appends headline + URLs to revision textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      await searchAndWaitForResults(post, mockCompleteResponse);

      // Click the first cluster [+] button
      const clusterBtns = screen.getAllByTestId('add-cluster-btn');
      fireEvent.click(clusterBtns[0]);

      // Verify revision textarea (not the search input) has the cluster URLs
      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('# Housing Reform Impact');
      expect(textarea.value).toContain('https://sfchronicle.com/zoning');
      expect(textarea.value).toContain('https://sfgov.org/permits');
    });

    it('evidence [+] button appends single URL to revision textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      await searchAndWaitForResults(post, mockCompleteResponse);

      // Click the first evidence [+] button
      const urlBtns = screen.getAllByTestId('add-url-btn');
      fireEvent.click(urlBtns[0]);

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('https://sfchronicle.com/zoning');
    });

    it('does not render SourceFinder for manual posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost({ can_regenerate: false, generation_status: 'manual' });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Manual post — regeneration not available')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('source-finder')).not.toBeInTheDocument();
    });

    it('score badge shows correct color for high score', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      await searchAndWaitForResults(post, mockCompleteResponse);

      const badges = screen.getAllByTestId('score-badge');
      // First cluster: 85 -> green
      expect(badges[0].className).toContain('bg-green-600');
      // Second cluster: 55 -> yellow
      expect(badges[1].className).toContain('bg-yellow-600');
    });

    it('new search resets previous results', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));

      // First search with results
      await searchAndWaitForResults(post, mockCompleteResponse);
      expect(screen.getByText('Housing Reform Impact')).toBeInTheDocument();

      // Second search — mock the POST (polling mocks already consumed)
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ search_id: 'uuid-second', status: 'searching' }),
      } as Response);

      fireEvent.click(screen.getByTestId('source-finder-search-btn'));

      await waitFor(() => {
        expect(screen.queryByText('Housing Reform Impact')).not.toBeInTheDocument();
        expect(screen.getByText('Searching 3 providers...')).toBeInTheDocument();
      });
    });

    it('cluster card renders evidence items with domain or newspaper badge', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createSourceFinderPost();

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('source-finder-search-btn'));
      await searchAndWaitForResults(post, mockCompleteResponse);

      // sfchronicle.com shows newspaper badge instead of plain domain
      expect(screen.getByText('SF Chron')).toBeInTheDocument();
      // sfgov.org is not a newspaper — shows plain domain
      expect(screen.getByText('sfgov.org')).toBeInTheDocument();
    });
  });

  describe('Quality column', () => {
    it('shows confidence reason and quality items in QualityColumn', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Strong sources available',
          missing_info: ['author background', 'timeline details'],
          confusion: ['conflicting dates'],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => {
        expect(screen.getByText('Strong sources available')).toBeInTheDocument();

        // Missing items rendered as clickable buttons
        const missingItems = screen.getAllByTestId('quality-missing-item');
        expect(missingItems).toHaveLength(2);
        expect(missingItems[0].textContent).toContain('author background');
        expect(missingItems[1].textContent).toContain('timeline details');

        // Unclear items rendered as clickable buttons
        const unclearItems = screen.getAllByTestId('quality-unclear-item');
        expect(unclearItems).toHaveLength(1);
        expect(unclearItems[0].textContent).toContain('conflicting dates');
      });
    });

    it('shows confidence color bar', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const bar = screen.getByTestId('confidence-bar');
      expect(bar).toBeInTheDocument();
      expect(bar.className).toContain('bg-green-500');
    });

    it('shows yellow confidence bar for medium confidence', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'medium' as const,
          confidence_reason: 'Some gaps',
          missing_info: [],
          confusion: [],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const bar = screen.getByTestId('confidence-bar');
      expect(bar.className).toContain('bg-yellow-500');
    });

    it('shows linked bundles in quality column', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        linked_bundles: [{ id: 1, post_title: 'Linked Post', post_edit_url: '/admin/posts/1/edit' }],
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Linked Post')).toBeInTheDocument();
    });

    it('A2: renders without crash when missing_info is a string instead of array', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: 'some string value' as any,
          confusion: [],
        },
      });

      // Should render without throwing — the string is silently skipped
      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Good')).toBeInTheDocument();
      expect(screen.queryAllByTestId('quality-missing-item')).toHaveLength(0);
    });

    it('A5: renders without crash when confusion is a string instead of array', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'medium' as const,
          confidence_reason: 'Gaps exist',
          missing_info: [],
          confusion: 'conflicting information found' as any,
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Gaps exist')).toBeInTheDocument();
      expect(screen.queryAllByTestId('quality-unclear-item')).toHaveLength(0);
    });

    it('A7: renders without crash when suggested_searches is a string instead of array', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_regenerate: true,
        search_sources_url: '/admin/posts/1/search_sources',
        search_sources_status_url: '/admin/posts/1/search_sources/status',
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: [],
          suggested_searches: 'a search query' as any,
        },
      });

      // Should render without throwing — suggested_searches falls back to []
      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // The SourceFinder should render with empty suggestions (no crash)
      expect(screen.getByText('Good')).toBeInTheDocument();
    });
  });

  describe('Elapsed time', () => {
    it('computes elapsed time from server-provided generation_started_at', async () => {
      const { AdminBar } = await import('../AdminBar');
      // 30 seconds ago
      const startedAt = new Date(Date.now() - 30000).toISOString();
      const post = createMockPost({
        generation_status: 'generating',
        generation_started_at: startedAt,
      });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'generating' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Wait for the timer to tick — should show ~30s
      await waitFor(() => {
        const text = document.body.textContent || '';
        expect(text).toMatch(/3[0-3]s/);
      }, { timeout: 3000 });
    });

    it('falls back to now when generation_started_at is absent', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_status: 'generating',
        // No generation_started_at
      });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'generating' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Wait for the timer to tick — should show a small number (0-3s)
      await waitFor(() => {
        const text = document.body.textContent || '';
        expect(text).toMatch(/[0-3]s/);
      }, { timeout: 3000 });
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

  describe('Fact Check', () => {
    it('shows Generate Factcheck button when no fact-check data', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ fact_check_summary: null });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Generate Factcheck')).toBeInTheDocument();
      });
    });

    it('shows Apply Factcheck button with count when pending review', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        fact_check_summary: {
          status: 'pending_review',
          actionable: 3,
          advisory: 2,
          red: 1,
          yellow: 4,
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Apply Factcheck (5)')).toBeInTheDocument();
        // Regenerate appears for both main regen and fact-check regen
        expect(screen.getAllByText('Regenerate').length).toBeGreaterThanOrEqual(2);
      });
    });

    it('shows Factcheck Applied when reviewed', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        fact_check_summary: {
          status: 'reviewed',
          actionable: 0,
          advisory: 0,
          red: 0,
          yellow: 0,
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Factcheck Applied')).toBeInTheDocument();
        expect(screen.getAllByText('Regenerate').length).toBeGreaterThanOrEqual(2);
      });
    });

    it('fact_checking status shows spinner (included in PROCESSING_STATUSES)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generation_status: 'fact_checking' });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ status: 'fact_checking' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('step-progress')).toBeInTheDocument();
    });

    it('approve with pending fact-check shows confirm dialog', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        status: 'draft',
        fact_check_summary: {
          status: 'pending_review',
          actionable: 2,
          advisory: 1,
          red: 1,
          yellow: 2,
        },
      });

      vi.mocked(confirm).mockReturnValueOnce(false);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Approve'));

      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining('3 unreviewed fact-check issue(s)')
      );
      // Should NOT have called fetch since confirm returned false
      expect(fetch).not.toHaveBeenCalled();
    });

    it('approve without fact-check proceeds directly', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', fact_check_summary: null });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Approve'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/approve'),
          expect.any(Object)
        );
      });
      // confirm should NOT have been called
      expect(confirm).not.toHaveBeenCalled();
    });

    it('approve with reviewed fact-check proceeds directly (no confirm)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        status: 'draft',
        fact_check_summary: {
          status: 'reviewed',
          actionable: 0,
          advisory: 0,
          red: 0,
          yellow: 0,
        },
      });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByText('Approve'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/approve'),
          expect.any(Object)
        );
      });
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe('Fact Check Nav Link', () => {
    it('shows Fact Check nav link when fact_check_summary present', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        fact_check_summary: {
          status: 'pending_review',
          actionable: 1,
          advisory: 1,
          red: 1,
          yellow: 1,
        },
        fact_check_url: '/admin/posts/1/fact_check',
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const link = screen.getByRole('link', { name: /Fact Check/i });
      expect(link).toBeInTheDocument();
      expect(link).toHaveAttribute('href', '/admin/posts/1/fact_check');
    });

    it('hides Fact Check nav link when no fact_check_summary', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        fact_check_summary: null,
        fact_check_url: '/admin/posts/1/fact_check',
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.queryByRole('link', { name: /Fact Check/i })).not.toBeInTheDocument();
    });

    it('shows red/yellow count badge in Fact Check nav link', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        fact_check_summary: {
          status: 'pending_review',
          actionable: 3,
          advisory: 2,
          red: 2,
          yellow: 3,
        },
        fact_check_url: '/admin/posts/1/fact_check',
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const link = screen.getByRole('link', { name: /Fact Check/i });
      expect(link).toHaveTextContent('2R');
      expect(link).toHaveTextContent('3Y');
    });
  });

  // ─── Overwrite Warning (Sanjana Mode) ────────────────────────────

  describe('Overwrite warning', () => {
    it('shows OVERWRITE message when body has content', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: true, generation_status: 'generated' });

      // Create a textarea that mimics the body field
      const textarea = document.createElement('textarea');
      textarea.setAttribute('name', 'post[structured_content][body]');
      textarea.value = 'Some existing body content that the user wrote';
      document.body.appendChild(textarea);

      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const regenerateBtn = screen.getByRole('button', { name: /Regenerate/i });
      await act(async () => {
        regenerateBtn.click();
      });

      expect(confirmSpy).toHaveBeenCalledWith(
        expect.stringContaining('OVERWRITE')
      );

      confirmSpy.mockRestore();
      textarea.remove();
    });

    it('shows default message when body is empty', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: true, generation_status: 'generated' });

      // Create an empty textarea
      const textarea = document.createElement('textarea');
      textarea.setAttribute('name', 'post[structured_content][body]');
      textarea.value = '';
      document.body.appendChild(textarea);

      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const regenerateBtn = screen.getByRole('button', { name: /Regenerate/i });
      await act(async () => {
        regenerateBtn.click();
      });

      expect(confirmSpy).toHaveBeenCalledWith(
        expect.stringContaining('URLs preserved')
      );

      confirmSpy.mockRestore();
      textarea.remove();
    });
  });

  // ─── Outline-Only Polling ────────────────────────────────────────

  describe('Outline-only polling', () => {
    it('reloads page instead of redirecting for outline_only posts', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_status: 'generating',
        outline_only: true,
        generation_started_at: new Date().toISOString()
      });

      const reloadMock = vi.fn();

      // Mock window.location using same pattern as other polling tests
      const originalLocation = window.location;
      delete (window as any).location;
      window.location = { ...originalLocation, reload: reloadMock } as any;

      // Mock fetch to return generated status (matches generation_status endpoint shape)
      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generating' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: 'generated' }),
        } as Response);

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      // Wait for polling to trigger reload (not redirect, because outline_only)
      await waitFor(() => {
        expect(reloadMock).toHaveBeenCalled();
      }, { timeout: 5000 });

      // Restore window.location
      window.location = originalLocation;
    });
  });

  describe('Post to X', () => {
    it('shows Post to X button when can_design_thread and quick_compose_url are set', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_design_thread: true,
        quick_compose_url: '/admin/x_threads/quick_compose',
        article_url: 'https://garryslist.org/posts/test',
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Post to X')).toBeInTheDocument();
      });
    });

    it('hides Post to X button when quick_compose_url is not set', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: true });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);


      await waitFor(() => {
        expect(screen.getByText('Design X Thread')).toBeInTheDocument();
        expect(screen.queryByText('Post to X')).not.toBeInTheDocument();
      });
    });

    it('opens modal after successful quick_compose', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_design_thread: true,
        quick_compose_url: '/admin/x_threads/quick_compose',
        article_url: 'https://garryslist.org/posts/test',
      });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          thread: {
            id: 99,
            tweets: [{ position: 0, text: 'Great tweet here\n\nhttps://garryslist.org/posts/test' }],
            generation_status: 'generated',
          },
          x_connection: {},
        }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByText('Post to X'));

      fireEvent.click(screen.getByText('Post to X'));

      await waitFor(() => {
        // Modal should be open with single dynamic button (defaults to Post Now when no time set)
        expect(screen.getByText('Post Now')).toBeInTheDocument();
      });
    });

    it('shows error when quick_compose fails', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        can_design_thread: true,
        quick_compose_url: '/admin/x_threads/quick_compose',
        article_url: 'https://garryslist.org/posts/test',
      });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: 'Could not generate tweet' }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByText('Post to X'));

      fireEvent.click(screen.getByText('Post to X'));

      await waitFor(() => {
        expect(screen.getByText('Could not generate tweet')).toBeInTheDocument();
      });
    });
  });

  describe('Collapse/expand flyout', () => {
    it('renders collapsed by default when localStorage empty', async () => {
      mockLocalStorage.getItem.mockReturnValue(null);
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Header bar is always visible (bookmark icon + status badge)
      expect(screen.getByText('Draft')).toBeInTheDocument();
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      // Action buttons are visible in collapsed mode (compact form)
      expect(screen.getByText('Approve')).toBeInTheDocument();
      expect(screen.getByText('Reject')).toBeInTheDocument();
    });

    it('expands when expand button clicked', async () => {
      mockLocalStorage.getItem.mockReturnValue(null);
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      fireEvent.click(screen.getByTestId('adminbar-toggle'));

      expect(screen.getByText('Approve')).toBeInTheDocument();
      expect(screen.getByText('Reject')).toBeInTheDocument();
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Collapse');
      expect(mockLocalStorage.setItem).toHaveBeenCalledWith('adminbar-expanded', '1');
    });

    it('collapses when collapse button clicked', async () => {
      // Start expanded (default in beforeEach)
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Verify expanded
      expect(screen.getByText('Approve')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('adminbar-toggle'));

      // Action buttons remain visible in collapsed mode (compact form)
      expect(screen.getByText('Approve')).toBeInTheDocument();
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');
      expect(mockLocalStorage.setItem).toHaveBeenCalledWith('adminbar-expanded', '0');
    });

    it('expands when clicking anywhere on collapsed bar', async () => {
      mockLocalStorage.getItem.mockReturnValue(null);
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Click the header bar itself (not the button)
      fireEvent.click(screen.getByTestId('adminbar-header'));

      expect(screen.getByText('Approve')).toBeInTheDocument();
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Collapse');
    });

    it('shows bundle info in collapsed state', async () => {
      mockLocalStorage.getItem.mockReturnValue(null);
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        content_bundle: { id: 999, item_count: 5 },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText(/Bundle #999/)).toBeInTheDocument();
      expect(screen.getByText(/5 items/)).toBeInTheDocument();
    });
  });

  describe('Collapsed bar action buttons', () => {
    // All tests in this block render collapsed (localStorage empty)
    beforeEach(() => {
      mockLocalStorage.getItem.mockReturnValue(null);
    });

    it('shows View Post link in collapsed edit context', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const link = screen.getByText('View Post');
      expect(link).toBeInTheDocument();
      expect(link.closest('a')).toHaveAttribute('href', post.view_url);
    });

    it('shows View Draft link for draft posts in collapsed edit context', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const link = screen.getByText('View Draft');
      expect(link).toBeInTheDocument();
      expect(link.closest('a')).toHaveAttribute('href', post.view_url);
    });

    it('shows Edit link in collapsed show context', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const link = screen.getByText('Edit');
      expect(link).toBeInTheDocument();
      expect(link.closest('a')).toHaveAttribute('href', post.edit_url);
    });

    it('shows Versions link in collapsed state', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', versions_url: '/admin/posts/1/versions', versions_count: 3 });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const link = screen.getByText('Versions (3)');
      expect(link).toBeInTheDocument();
      expect(link.closest('a')).toHaveAttribute('href', '/admin/posts/1/versions');
    });

    it('collapsed Approve button calls approve action (draft post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Verify collapsed state
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Approve'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/approve'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Published')).toBeInTheDocument();
      });
    });

    it('collapsed Reject button calls reject action with confirm (draft post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'rejected' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Reject'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/reject'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Rejected')).toBeInTheDocument();
      });
    });

    it('collapsed Hide button calls hide action (published post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'hidden' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Hide'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/hide'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Hidden')).toBeInTheDocument();
      });
    });

    it('collapsed Archive button calls archive action with confirm (published post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'archived' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValueOnce(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Archive'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/archive'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Archived')).toBeInTheDocument();
      });
    });

    it('collapsed Unhide button calls unhide action (hidden post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'hidden' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'published' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Unhide'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/unhide'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Published')).toBeInTheDocument();
      });
    });

    it('collapsed Unreject button calls unreject action (rejected post)', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'rejected' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'draft' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Unreject'));

      await waitFor(() => {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/unreject'),
          expect.objectContaining({ method: 'PATCH' })
        );
        expect(screen.getByText('Draft')).toBeInTheDocument();
      });
    });

    it('collapsed action buttons do not expand the bar when clicked', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published' });

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ post: { ...post, status: 'hidden' } }),
      } as Response);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Hide'));

      await waitFor(() => {
        expect(screen.getByText('Hidden')).toBeInTheDocument();
      });

      // Bar should still be collapsed after action
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');
    });

    it('status badges render as plain text in collapsed state', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'published', generation_status: 'generated', generation_tier: 'quick' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Status should be plain text (no bg-* class), just text-* colored
      const published = screen.getByText('Published');
      expect(published.className).toContain('text-green-400');
      expect(published.className).not.toContain('bg-');

      const generated = screen.getByText('Generated');
      expect(generated.className).not.toContain('bg-');

      const quick = screen.getByText('Quick');
      expect(quick.className).toContain('text-sky-400');
      expect(quick.className).not.toContain('bg-');
    });

    it('hides collapsed action buttons during generation', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        status: 'draft',
        generation_status: 'generating',
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // During generation, collapsed action buttons are hidden via !isGenerating guard.
      // The expanded bar may still show Approve/Versions, but the collapsed
      // pipe divider is unique to the collapsed block.
      expect(screen.queryByText('|')).not.toBeInTheDocument();
    });

    it('does not render Versions link when versions_url is absent', async () => {
      const { AdminBar } = await import('../AdminBar');
      // createMockPost omits versions_url by default
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');
      expect(screen.queryByText(/Versions/)).not.toBeInTheDocument();
    });

    it('collapsed action buttons show descriptive loading text', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      // Never resolve so the button stays in loading state
      vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      fireEvent.click(screen.getByText('Approve'));

      await waitFor(() => {
        expect(screen.getByText('Publishing...')).toBeInTheDocument();
      });
    });
  });

  describe('Multi-column layout', () => {
    it('shows Actions, Post Quality, Revise section headers when expanded', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Section headers exist in full mode (no mobile tab buttons)
      expect(screen.getAllByText('Actions').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Post Quality').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Revise').length).toBeGreaterThanOrEqual(1);
    });

    it('full mode (>= 900px): shows 3-column grid, no tab bar', async () => {
      // Default mock fires with width 1200 (full mode)
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      const { container } = render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // No mobile tab bar in full mode
      expect(screen.queryByTestId('mobile-tab-bar')).not.toBeInTheDocument();
      // 3-column grid classes present
      const grid = container.querySelector('.grid-cols-\\[1fr_1fr_2fr\\]');
      expect(grid).toBeInTheDocument();
      // data-layout-mode attribute
      expect(container.querySelector('[data-layout-mode="full"]')).toBeInTheDocument();
    });

    it('compact mode (500-899px): shows 2-column grid with Quality merged into Actions', async () => {
      // Mock ResizeObserver with compact-mode width
      global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
        observe: vi.fn((el: Element) => {
          cb(
            [{ contentRect: { width: 700, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 700, toJSON: () => {} } } as ResizeObserverEntry],
            {} as ResizeObserver
          );
        }),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      })) as any;

      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      const { container } = render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // No mobile tab bar in compact mode
      expect(screen.queryByTestId('mobile-tab-bar')).not.toBeInTheDocument();
      // 2-column grid
      const grid = container.querySelector('.grid-cols-2');
      expect(grid).toBeInTheDocument();
      // Quality column is merged into Actions (no standalone quality column)
      expect(container.querySelector('[data-layout-mode="compact"]')).toBeInTheDocument();
      // Quality data still visible (merged into actions)
      expect(screen.getByText('HIGH')).toBeInTheDocument();
    });

    it('mobile mode (< 500px): shows tab bar, only active tab visible', async () => {
      // Mock ResizeObserver with mobile-mode width
      global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
        observe: vi.fn((el: Element) => {
          cb(
            [{ contentRect: { width: 400, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 400, toJSON: () => {} } } as ResizeObserverEntry],
            {} as ResizeObserver
          );
        }),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      })) as any;

      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost();

      const { container } = render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Mobile tab bar present with 3 tabs
      const tabBar = screen.getByTestId('mobile-tab-bar');
      expect(tabBar).toBeInTheDocument();
      expect(tabBar.querySelectorAll('button')).toHaveLength(3);
      // data-layout-mode attribute
      expect(container.querySelector('[data-layout-mode="mobile"]')).toBeInTheDocument();
    });

    it('shows social section with Design X Thread when can_design_thread', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_design_thread: true });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Design X Thread')).toBeInTheDocument();
      expect(screen.getByText('Social')).toBeInTheDocument();
    });

    it('shows fact check section in actions column', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ fact_check_summary: null });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      expect(screen.getByText('Generate Factcheck')).toBeInTheDocument();
    });
  });

  describe('Click-to-revise quality items', () => {
    it('clicking missing info item adds to revision textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: ['author name'],
          confusion: [],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const missingItem = screen.getByTestId('quality-missing-item');
      fireEvent.click(missingItem);

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('Address missing info: author name');
    });

    it('clicking unclear item adds to revision textarea', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: [],
          confusion: ['conflicting timeline'],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const unclearItem = screen.getByTestId('quality-unclear-item');
      fireEvent.click(unclearItem);

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('Clarify: conflicting timeline');
    });

    it('duplicate click on same item does not re-append', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: ['author name'],
          confusion: [],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      const missingItem = screen.getByTestId('quality-missing-item');
      fireEvent.click(missingItem);
      fireEvent.click(missingItem);

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      // Should appear only once
      const matches = textarea.value.match(/Address missing info: author name/g);
      expect(matches).toHaveLength(1);
    });

    it('substring match does not block different instruction', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        generation_meta: {
          confidence: 'high' as const,
          confidence_reason: 'Good',
          missing_info: ['conflicting dates'],
          confusion: ['dates'],
        },
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Click missing info first (adds "Address missing info: conflicting dates")
      fireEvent.click(screen.getByTestId('quality-missing-item'));
      // Click unclear item (adds "Clarify: dates") — should NOT be blocked by substring match
      fireEvent.click(screen.getByTestId('quality-unclear-item'));

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('Address missing info: conflicting dates');
      expect(textarea.value).toContain('Clarify: dates');
    });
  });

  describe('Revision textarea overflow prevention', () => {
    it('has word-wrap style to prevent long URL horizontal overflow', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ can_regenerate: true });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const textarea = screen.getByPlaceholderText(/Add instructions or URLs/) as HTMLTextAreaElement;
      expect(textarea.style.overflowWrap).toBe('break-word');

      // Parent Revise column should have min-width: 0 to constrain grid item
      const reviseColumn = textarea.closest('[class*="min-w-0"]');
      expect(reviseColumn).not.toBeNull();
    });
  });

  describe('SourceFinder polling error handling', () => {
    it('stops polling after 5 consecutive errors', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        search_sources_url: '/admin/posts/1/search_sources',
        search_sources_status_url: '/admin/posts/1/search_sources_status',
      });

      // Use mockImplementation to track ALL fetch calls and control responses
      let fetchCallCount = 0;
      vi.mocked(fetch).mockImplementation(async (url) => {
        fetchCallCount++;
        if (fetchCallCount === 1) {
          // Initial POST to search_sources
          return { ok: true, json: async () => ({ search_id: 'test-123' }) } as Response;
        }
        // All subsequent calls (polling) fail
        throw new Error('Network error');
      });

      render(<AdminBar post={post} context="edit" csrfToken={mockCsrfToken} />);

      const searchBtn = await screen.findByTestId('source-finder-search-btn');
      const textarea = screen.getByTestId('source-finder-query') as HTMLTextAreaElement;

      await act(async () => {
        fireEvent.change(textarea, { target: { value: 'test query' } });
      });

      expect(searchBtn).not.toBeDisabled();

      await act(async () => {
        fireEvent.click(searchBtn);
      });

      // Verify POST was made
      expect(fetchCallCount).toBeGreaterThanOrEqual(1);

      // 5 polls * 2s interval = ~10s with real timers
      // Component renders: "Search failed: {errorMsg}"
      await waitFor(() => {
        expect(screen.getByTestId('source-finder-error')).toBeInTheDocument();
      }, { timeout: 15000 });

      expect(screen.getByTestId('source-finder-error').textContent).toContain('Connection lost');
      // Verify at least 6 fetch calls (1 POST + 5 polling failures)
      expect(fetchCallCount).toBeGreaterThanOrEqual(6);
    }, 20000);
  });

  describe('Voice and Context dropdowns', () => {
    const voicesAndContexts = {
      available_voices: [
        { id: 1, name: "Garry's Voice", owner_name: 'Garry Tan', owner_id: 10, is_primary: true },
        { id: 2, name: 'Casual Voice', owner_name: 'Garry Tan', owner_id: 10, is_primary: false },
        { id: 3, name: 'Admin Voice', owner_name: 'Admin User', owner_id: 20, is_primary: true },
      ],
      available_contexts: [
        { id: 100, name: 'Policy Argument', slug: 'policy_argument', is_global: true, owner_id: null },
        { id: 101, name: 'Community Defense', slug: 'community_defense', is_global: true, owner_id: null },
        { id: 102, name: 'My Custom', slug: 'custom', is_global: false, owner_id: 10 },
      ],
      author_id: 10,
    };

    it('renders voice dropdown with grouped options', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', ...voicesAndContexts });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('voice-select'));
      const select = screen.getByTestId('voice-select') as HTMLSelectElement;
      expect(select).toBeInTheDocument();
      // Default option
      expect(select.options[0].text).toBe('Default voice');
      // Author's voices should be first optgroup
      expect(select.querySelector('optgroup[label="Garry Tan"]')).toBeInTheDocument();
    });

    it('renders context dropdown with options', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', ...voicesAndContexts });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('context-select'));
      const select = screen.getByTestId('context-select') as HTMLSelectElement;
      expect(select).toBeInTheDocument();
      expect(select.options[0].text).toBe('Auto (from discovery)');
      expect(select.querySelector('optgroup[label="Global"]')).toBeInTheDocument();
    });

    it('sends voice_id and context_id in regenerate request body', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', ...voicesAndContexts });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('voice-select'));

      // Select a specific voice
      fireEvent.change(screen.getByTestId('voice-select'), { target: { value: '2' } });
      // Select a specific context
      fireEvent.change(screen.getByTestId('context-select'), { target: { value: '101' } });

      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const regenCall = calls.find(c => (c[0] as string).includes('/regenerate'));
        expect(regenCall).toBeDefined();
        const body = JSON.parse(regenCall![1]!.body as string);
        expect(body.voice_id).toBe(2);
        expect(body.context_id).toBe(101);
      });
    });

    it('sends null voice_id when Default voice is selected', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', writing_voice_id: 1, ...voicesAndContexts });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'generating' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('voice-select'));

      // Change to default (empty string → null)
      fireEvent.change(screen.getByTestId('voice-select'), { target: { value: '' } });

      fireEvent.click(screen.getByText('Regenerate'));

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const regenCall = calls.find(c => (c[0] as string).includes('/regenerate'));
        expect(regenCall).toBeDefined();
        const body = JSON.parse(regenCall![1]!.body as string);
        expect(body.voice_id).toBeNull();
      });
    });

    it('sends voice_id and context_id in reingest request body', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft', ...voicesAndContexts });

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ post: { ...post, generation_status: 'reingesting' } }),
      } as Response);
      vi.mocked(confirm).mockReturnValue(true);

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByTestId('voice-select'));

      fireEvent.change(screen.getByTestId('voice-select'), { target: { value: '3' } });
      fireEvent.change(screen.getByTestId('context-select'), { target: { value: '100' } });

      // Open debug tools to find Reingest button
      const debugToggle = screen.getByTestId('debug-tools-toggle');
      fireEvent.click(debugToggle);

      await waitFor(() => {
        const debugSection = screen.getByTestId('debug-tools-section');
        expect(debugSection).toBeInTheDocument();
      });
      const debugSection = screen.getByTestId('debug-tools-section');
      const reingestBtn = debugSection.querySelector('button');
      expect(reingestBtn).toBeTruthy();
      fireEvent.click(reingestBtn!);

      await waitFor(() => {
        const calls = vi.mocked(fetch).mock.calls;
        const reingestCall = calls.find(c => (c[0] as string).includes('/reingest'));
        expect(reingestCall).toBeDefined();
        const body = JSON.parse(reingestCall![1]!.body as string);
        expect(body.voice_id).toBe(3);
        expect(body.context_id).toBe(100);
      });
    });

    it('does not render dropdowns when no voices/contexts available', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ status: 'draft' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      await waitFor(() => screen.getByText('Regenerate'));
      expect(screen.queryByTestId('voice-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('context-select')).not.toBeInTheDocument();
    });
  });
});

describe('weightedCharCount', () => {
  let weightedCharCount: (text: string) => number;

  beforeAll(async () => {
    const mod = await import('../AdminBar');
    weightedCharCount = mod.weightedCharCount;
  });

  it('counts ASCII characters as 1 each', () => {
    expect(weightedCharCount('hello')).toBe(5);
  });

  it('counts empty string as 0', () => {
    expect(weightedCharCount('')).toBe(0);
  });

  it('replaces URLs with 23-char placeholder', () => {
    expect(weightedCharCount('https://example.com')).toBe(23);
    expect(weightedCharCount('see https://example.com here')).toBe(4 + 23 + 5);
  });

  it('counts basic emoji as 2', () => {
    expect(weightedCharCount('😀')).toBe(2);
    expect(weightedCharCount('hi 😀')).toBe(5);
  });

  it('counts flag sequences per code point (2 regional indicators × 2 each)', () => {
    // 🇺🇸 = U+1F1FA + U+1F1F8, both Emoji_Presentation → 2+2=4
    expect(weightedCharCount('🇺🇸')).toBe(4);
  });

  it('counts skin tone modified emoji per code point', () => {
    // 👍🏽 = U+1F44D + U+1F3FD, both Emoji_Presentation → 2+2=4
    expect(weightedCharCount('👍🏽')).toBe(4);
  });

  it('counts text-style emoji with VS16', () => {
    // ☀️ = U+2600 + U+FE0F — neither is Emoji_Presentation → 1+1=2
    expect(weightedCharCount('☀️')).toBe(2);
  });

  it('counts keycap sequences per code point', () => {
    // 1️⃣ = U+0031 + U+FE0F + U+20E3 — none are Emoji_Presentation → 1+1+1=3
    expect(weightedCharCount('1️⃣')).toBe(3);
  });

  it('handles mixed content', () => {
    const text = 'Hello 😀 https://example.com';
    // "Hello " = 6, 😀 = 2, " " = 1, URL = 23
    expect(weightedCharCount(text)).toBe(6 + 2 + 1 + 23);
  });
});

describe('formatLocalDatetime', () => {
  let formatLocalDatetime: (date: Date) => string;

  beforeAll(async () => {
    const mod = await import('../AdminBar');
    formatLocalDatetime = mod.formatLocalDatetime;
  });

  it('formats a date as YYYY-MM-DDTHH:MM in local time', () => {
    // Use a date where local components are known
    const date = new Date(2026, 2, 3, 21, 45); // Mar 3 2026, 9:45 PM local
    expect(formatLocalDatetime(date)).toBe('2026-03-03T21:45');
  });

  it('zero-pads single-digit months, days, hours, minutes', () => {
    const date = new Date(2026, 0, 5, 8, 3); // Jan 5 2026, 8:03 AM local
    expect(formatLocalDatetime(date)).toBe('2026-01-05T08:03');
  });

  it('handles midnight correctly', () => {
    const date = new Date(2026, 11, 31, 0, 0); // Dec 31 2026, midnight
    expect(formatLocalDatetime(date)).toBe('2026-12-31T00:00');
  });
});

describe('PostToXModal scheduling', () => {
  const mockCsrfToken = 'test-csrf-token';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetch).mockReset();
    // AdminBar is collapsed by default — must mock localStorage to expand it
    const store: Record<string, string> = { 'adminbar-expanded': '1' };
    const mockLS = {
      getItem: vi.fn((key: string) => store[key] ?? null),
      setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
      removeItem: vi.fn((key: string) => { delete store[key]; }),
      clear: vi.fn(() => { Object.keys(store).forEach(k => delete store[k]); }),
      get length() { return Object.keys(store).length; },
      key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
    };
    Object.defineProperty(window, 'localStorage', { value: mockLS, writable: true });
    // Mock ResizeObserver for AdminBar component
    global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
      observe: () => cb(
        [{ contentRect: { width: 1200, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 1200, toJSON: () => {} } } as ResizeObserverEntry],
        {} as ResizeObserver
      ),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as unknown as typeof ResizeObserver;
  });

  it('sends scheduled_at as ISO8601 UTC string (Z suffix) not naive local string', async () => {
    const { AdminBar } = await import('../AdminBar');
    const post = {
      id: 1,
      title: 'Test Post',
      status: 'draft' as const,
      generation_status: 'generated' as const,
      can_regenerate: true,
      user_prompt: '',
      content_bundle: { id: 130, item_count: 7 },
      generation_meta: { confidence: 'high' as const, confidence_reason: '', missing_info: [], confusion: [] },
      linked_bundles: [],
      edit_url: '/admin/posts/1/edit',
      view_url: '/posts/test-post',
      x_threads: [],
      has_org_thread: false,
      can_design_thread: true,
      quick_compose_url: '/admin/x_threads/quick_compose',
      article_url: 'https://garryslist.org/posts/test',
    };

    // Mock quick_compose response to open the modal
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        thread: { id: 99, tweets: [{ position: 0, text: 'Hello world' }], generation_status: 'generated' },
        x_connection: {},
      }),
    } as Response);

    render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

    // Click "Post to X"
    await waitFor(() => screen.getByText('Post to X'));
    fireEvent.click(screen.getByText('Post to X'));

    await waitFor(() => {
      expect(screen.getByText('Post Now')).toBeInTheDocument();
    });

    // Click "In 1hr" quick button to set a scheduledAt value — button becomes "Schedule for ..."
    fireEvent.click(screen.getByText('In 1hr'));

    // Mock the PATCH (save tweet text) and POST (schedule) responses
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({}) } as Response);

    // Find the dynamic button (now shows "Schedule for <time>") — use role to avoid matching <label>
    const scheduleBtn = screen.getAllByRole('button').find(el => el.textContent?.startsWith('Schedule for '));
    expect(scheduleBtn).toBeTruthy();
    fireEvent.click(scheduleBtn!);

    await waitFor(() => {
      // Find the schedule POST call (second fetch after the PATCH)
      const calls = vi.mocked(fetch).mock.calls;
      const scheduleCall = calls.find(c => String(c[0]).includes('/schedule'));
      expect(scheduleCall).toBeTruthy();
      const body = JSON.parse((scheduleCall![1] as any).body);
      // Must end with Z (UTC ISO8601), not be a naive local string
      expect(body.scheduled_at).toMatch(/Z$/);
      expect(body.scheduled_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    });
  });

  it('quick-schedule buttons set correct datetime values', async () => {
    const { formatLocalDatetime } = await import('../AdminBar');

    // Fix Date.now to a known time: Mar 3 2026, 9:00 PM local
    const fixedNow = new Date(2026, 2, 3, 21, 0, 0).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    // In 1hr → Mar 3 2026, 10:00 PM
    const in1hr = new Date(fixedNow + 1 * 60 * 60 * 1000);
    expect(formatLocalDatetime(in1hr)).toBe('2026-03-03T22:00');

    // In 3hrs → Mar 4 2026, 12:00 AM
    const in3hrs = new Date(fixedNow + 3 * 60 * 60 * 1000);
    expect(formatLocalDatetime(in3hrs)).toBe('2026-03-04T00:00');

    // Tomorrow 9 AM
    const tom9 = new Date(fixedNow);
    tom9.setDate(tom9.getDate() + 1);
    tom9.setHours(9, 0, 0, 0);
    expect(formatLocalDatetime(tom9)).toBe('2026-03-04T09:00');

    // Tomorrow 6 PM
    const tom6 = new Date(fixedNow);
    tom6.setDate(tom6.getDate() + 1);
    tom6.setHours(18, 0, 0, 0);
    expect(formatLocalDatetime(tom6)).toBe('2026-03-04T18:00');

    vi.restoreAllMocks();
  });

  it('shows Post Now when no schedule set, dynamic Schedule label when set', async () => {
    const { AdminBar } = await import('../AdminBar');
    const post = {
      id: 1,
      title: 'Test Post',
      status: 'draft' as const,
      generation_status: 'generated' as const,
      can_regenerate: true,
      user_prompt: '',
      content_bundle: { id: 130, item_count: 7 },
      generation_meta: { confidence: 'high' as const, confidence_reason: '', missing_info: [], confusion: [] },
      linked_bundles: [],
      edit_url: '/admin/posts/1/edit',
      view_url: '/posts/test-post',
      x_threads: [],
      has_org_thread: false,
      can_design_thread: true,
      quick_compose_url: '/admin/x_threads/quick_compose',
      article_url: 'https://garryslist.org/posts/test',
    };

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        thread: { id: 99, tweets: [{ position: 0, text: 'Hello world' }], generation_status: 'generated' },
        x_connection: {},
      }),
    } as Response);

    render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

    // Open the PostToXModal
    await waitFor(() => screen.getByText('Post to X'));
    fireEvent.click(screen.getByText('Post to X'));

    // Initially: no schedule set → button says "Post Now"
    await waitFor(() => {
      expect(screen.getByText('Post Now')).toBeInTheDocument();
    });
    // No "Schedule for" button should exist yet
    const scheduleButtons = screen.getAllByRole('button').filter(el => el.textContent?.startsWith('Schedule for '));
    expect(scheduleButtons).toHaveLength(0);

    // Set a schedule via "In 1hr" quick button
    fireEvent.click(screen.getByText('In 1hr'));

    // Now the button should say "Schedule for ..."
    const dynamicBtn = screen.getAllByRole('button').find(el => el.textContent?.startsWith('Schedule for '));
    expect(dynamicBtn).toBeTruthy();

    // "Post Now" as a standalone action button should be gone
    const postNowButtons = screen.getAllByRole('button').filter(el => el.textContent === 'Post Now');
    expect(postNowButtons).toHaveLength(0);
  });
});

describe('Bookmark folder dropdown in AdminBar', () => {
  const mockCsrfToken = 'test-csrf-token';

  const createMockPost = (overrides = {}) => ({
    id: 1,
    title: 'Test Post',
    status: 'draft' as const,
    generation_status: 'generated' as const,
    can_regenerate: true,
    user_prompt: '',
    content_bundle: { id: 130, item_count: 7 },
    generation_meta: {
      confidence: 'high' as const,
      confidence_reason: 'All sources corroborate',
      missing_info: [],
      confusion: [],
    },
    linked_bundles: [],
    edit_url: '/admin/posts/1/edit',
    view_url: '/posts/test-post',
    x_threads: [],
    has_org_thread: false,
    can_design_thread: false,
    ...overrides,
  });

  const mockLocalStorage = (() => {
    let store: Record<string, string> = {};
    return {
      getItem: vi.fn((key: string) => store[key] ?? null),
      setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
      removeItem: vi.fn((key: string) => { delete store[key]; }),
      clear: vi.fn(() => { store = {}; }),
      get length() { return Object.keys(store).length; },
      key: vi.fn((i: number) => Object.keys(store)[i] ?? null),
      _setStore: (s: Record<string, string>) => { store = s; },
    };
  })();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetch).mockReset();
    mockLocalStorage._setStore({ 'adminbar-expanded': '1' });
    mockLocalStorage.getItem.mockImplementation((key: string) => {
      if (key === 'adminbar-expanded') return '1';
      return null;
    });
    Object.defineProperty(window, 'localStorage', { value: mockLocalStorage, writable: true });
    global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
      observe: vi.fn((el: Element) => {
        cb(
          [{ contentRect: { width: 1200, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 1200, toJSON: () => {} } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
      }),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as any;
  });

  describe('folder creation', () => {
    const bookmarkFolders = [
      { id: 1, name: 'Ready for Editor Review' },
      { id: 2, name: 'Revisit Later' },
    ];

    const adminUsers = [
      { id: 10, name: 'Admin User' },
      { id: 20, name: 'Garry Tan' },
    ];

    it('shows folder select with + New Folder option when bookmarked', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        my_bookmark: true,
        bookmark: { id: 1, body: '', priority: null, bookmark_folder_id: null },
        bookmark_folders: bookmarkFolders,
        admin_users: adminUsers,
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Click the bookmark icon to open the note panel
      const bookmarkBtns = screen.getAllByRole('button').filter(el => el.getAttribute('title')?.includes('note'));
      if (bookmarkBtns.length > 0) {
        fireEvent.click(bookmarkBtns[0]);
      }

      await waitFor(() => {
        // The folder select should have the + New Folder option
        const options = screen.getAllByRole('option');
        const newFolderOption = options.find(o => o.textContent === '+ New Folder');
        expect(newFolderOption).toBeTruthy();
      });
    });

    it('shows new folder form when + New Folder is selected', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        my_bookmark: true,
        bookmark: { id: 1, body: '', priority: null, bookmark_folder_id: null },
        bookmark_folders: bookmarkFolders,
        admin_users: adminUsers,
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open bookmark note panel
      const bookmarkBtns = screen.getAllByRole('button').filter(el => el.getAttribute('title')?.includes('note'));
      if (bookmarkBtns.length > 0) {
        fireEvent.click(bookmarkBtns[0]);
      }

      await waitFor(() => {
        const selectEl = screen.getAllByRole('combobox').find(el => {
          const options = el.querySelectorAll('option');
          return Array.from(options).some(o => o.textContent === '+ New Folder');
        });
        expect(selectEl).toBeTruthy();
        if (selectEl) {
          fireEvent.change(selectEl, { target: { value: '__new__' } });
        }
      });

      await waitFor(() => {
        expect(screen.getByPlaceholderText('Folder name')).toBeInTheDocument();
        expect(screen.getByText('Notify people')).toBeInTheDocument();
      });
    });

    it('shows admin users when notify checkbox is checked in AdminBar form', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        my_bookmark: true,
        bookmark: { id: 1, body: '', priority: null, bookmark_folder_id: null },
        bookmark_folders: bookmarkFolders,
        admin_users: adminUsers,
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open bookmark note panel
      const bookmarkBtns = screen.getAllByRole('button').filter(el => el.getAttribute('title')?.includes('note'));
      if (bookmarkBtns.length > 0) {
        fireEvent.click(bookmarkBtns[0]);
      }

      await waitFor(() => {
        const selectEl = screen.getAllByRole('combobox').find(el => {
          const options = el.querySelectorAll('option');
          return Array.from(options).some(o => o.textContent === '+ New Folder');
        });
        if (selectEl) fireEvent.change(selectEl, { target: { value: '__new__' } });
      });

      await waitFor(() => expect(screen.getByText('Notify people')).toBeInTheDocument());

      const notifyCheckbox = screen.getByText('Notify people').closest('label')!.querySelector('input')!;
      fireEvent.click(notifyCheckbox);

      await waitFor(() => {
        expect(screen.getByText('Admin User')).toBeInTheDocument();
        expect(screen.getByText('Garry Tan')).toBeInTheDocument();
      });
    });

    it('cancel closes the form in AdminBar', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({
        my_bookmark: true,
        bookmark: { id: 1, body: '', priority: null, bookmark_folder_id: null },
        bookmark_folders: bookmarkFolders,
        admin_users: adminUsers,
      });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} />);

      // Open bookmark note panel
      const bookmarkBtns = screen.getAllByRole('button').filter(el => el.getAttribute('title')?.includes('note'));
      if (bookmarkBtns.length > 0) {
        fireEvent.click(bookmarkBtns[0]);
      }

      await waitFor(() => {
        const selectEl = screen.getAllByRole('combobox').find(el => {
          const options = el.querySelectorAll('option');
          return Array.from(options).some(o => o.textContent === '+ New Folder');
        });
        if (selectEl) fireEvent.change(selectEl, { target: { value: '__new__' } });
      });

      await waitFor(() => expect(screen.getByText('Cancel')).toBeInTheDocument());
      fireEvent.click(screen.getByText('Cancel'));

      await waitFor(() => {
        expect(screen.queryByPlaceholderText('Folder name')).not.toBeInTheDocument();
      });
    });
  });

  describe('writerChatMode feature flag', () => {
    it('hides Revise tab when writerChatMode is true (mobile layout)', async () => {
      // Use mobile width to see tab bar
      global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
        observe: vi.fn((el: Element) => {
          cb(
            [{ contentRect: { width: 400, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 400, toJSON: () => {} } } as ResizeObserverEntry],
            {} as ResizeObserver
          );
        }),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      })) as any;

      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generated_at: '2026-03-01T00:00:00Z' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} writerChatMode={true} />);

      // Should show Actions and Quality tabs but not Revise
      expect(screen.getByTestId('tab-actions')).toBeInTheDocument();
      expect(screen.getByTestId('tab-quality')).toBeInTheDocument();
      expect(screen.queryByTestId('tab-revise')).not.toBeInTheDocument();
    });

    it('shows Revise tab when writerChatMode is false (mobile layout)', async () => {
      global.ResizeObserver = vi.fn((cb: ResizeObserverCallback) => ({
        observe: vi.fn((el: Element) => {
          cb(
            [{ contentRect: { width: 400, height: 600, x: 0, y: 0, top: 0, left: 0, bottom: 600, right: 400, toJSON: () => {} } } as ResizeObserverEntry],
            {} as ResizeObserver
          );
        }),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      })) as any;

      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generated_at: '2026-03-01T00:00:00Z' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} writerChatMode={false} />);

      expect(screen.getByTestId('tab-revise')).toBeInTheDocument();
    });

    it('shows promoted Writer Chat link when writerChatMode is true', async () => {
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generated_at: '2026-03-01T00:00:00Z' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} writerChatMode={true} />);

      // Should have a prominent Writer Chat link in the Actions section
      const writerChatLinks = screen.getAllByText('Writer Chat');
      // At least one should be styled as primary (bridge bg)
      const primaryLink = writerChatLinks.find(el => el.closest('a')?.className.includes('bg-bridge'));
      expect(primaryLink).toBeTruthy();
    });

    it('shows Writer Chat link in collapsed bar when writerChatMode is true', async () => {
      mockLocalStorage.getItem.mockReturnValue(null); // collapsed state
      const { AdminBar } = await import('../AdminBar');
      const post = createMockPost({ generated_at: '2026-03-01T00:00:00Z' });

      render(<AdminBar post={post} context="show" csrfToken={mockCsrfToken} writerChatMode={true} />);

      // Should be collapsed
      expect(screen.getByTestId('adminbar-toggle')).toHaveTextContent('Expand');

      // Writer Chat link should be visible in collapsed bar
      const writerChatLink = screen.getByText('Writer Chat');
      expect(writerChatLink.closest('a')).toHaveAttribute('href', `/admin/posts/${post.id}/writer_chat`);
    });
  });
});
