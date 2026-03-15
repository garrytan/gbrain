import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

// Mock twitter-text — parseTweet returns weighted length info
vi.mock('twitter-text', () => ({
  default: {
    parseTweet: (text: string) => {
      // Simplified: 1 char = 1 weight, URLs = 23 (crude but tests the hook)
      const urlPattern = /https?:\/\/\S+/g;
      const urls = text.match(urlPattern) || [];
      const urlChars = urls.reduce((sum, url) => sum + url.length, 0);
      const weightedLength = text.length - urlChars + urls.length * 23;
      return { weightedLength, valid: weightedLength <= 280 };
    },
  },
}));

const mockCsrfToken = 'test-csrf-token';

const createMockThread = (overrides = {}) => ({
  id: 1,
  post_id: 10,
  post_title: 'SF Housing Bill Passes Committee',
  post_url: '/admin/posts/10',
  tweets: [
    {
      position: 0,
      text: 'This is a banger opener 🧵',
      media_content_media_ids: [],
      media: [],
      quote_tweet_url: null,
      card_url: null,
      x_tweet_id: null,
      posted_at: null,
    },
    {
      position: 1,
      text: 'The second tweet develops the argument.',
      media_content_media_ids: [],
      media: [],
      quote_tweet_url: null,
      card_url: null,
      x_tweet_id: null,
      posted_at: null,
    },
    {
      position: 2,
      text: 'Read the full story: https://garryslist.org/posts/test',
      media_content_media_ids: [],
      media: [],
      quote_tweet_url: null,
      card_url: null,
      x_tweet_id: null,
      posted_at: null,
    },
  ],
  status: 'draft',
  direction: null,
  target_account: 'personal',
  scheduled_at: null,
  posted_at: null,
  generation_status: 'generated',
  generation_response: null,
  generation_prompt: null,
  tool_call_log: null,
  generated_at: '2026-02-22T00:00:00Z',
  root_tweet_id: null,
  thread_url: null,
  last_error: null,
  error_count: 0,
  atoms: [],
  avatar_url: null,
  alt_tweets: null,
  post_to_org: false,
  org_status: null,
  org_thread_url: null,
  org_last_error: null,
  stale: false,
  posting_mode: 'auto',
  max_tweet_chars: null,
  target_tweet_count: null,
  created_at: '2026-02-22T00:00:00Z',
  updated_at: '2026-02-22T00:00:00Z',
  ...overrides,
});

// Mock thread list response for by_post endpoint
const createMockThreadList = (thread: ReturnType<typeof createMockThread>) => ([{
  id: thread.id,
  target_account: thread.target_account,
  status: thread.status,
  generation_status: thread.generation_status,
  posting_mode: thread.posting_mode,
  tweet_count: thread.tweets.length,
  first_tweet_preview: thread.tweets[0]?.text?.slice(0, 80) || null,
  thread_url: thread.thread_url,
  posted_at: thread.posted_at,
  created_at: thread.created_at,
}]);

const mockXConnectionConnected = {
  connected: true,
  has_valid_token: true,
  avatar_url: 'https://pbs.twimg.com/test_avatar.jpg',
  username: 'garrytan',
  display_name: 'Garry Tan',
  char_limit: 280,
  account_url: '/account',
};

const mockXConnectionDisconnected = {
  connected: false,
  has_valid_token: false,
  avatar_url: null,
  username: null,
  display_name: null,
  char_limit: 280,
  account_url: '/account',
};

function mockFetchResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => data,
  };
}

// ─── matchMedia mock (jsdom doesn't implement it) ───────────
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

function mockMatchMediaMobile() {
  // For mobile: (max-width: 767px) matches, (min-width: 768px)... doesn't
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: query === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
}

function mockMatchMediaDesktop() {
  // For desktop: neither mobile nor tablet matches
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
}

describe('XThreadDesigner', () => {
  /*
   * Generation Status Lifecycle (React polling):
   *
   *   create/regenerate ──► generating ──poll──► generated  (toast: "N tweets")
   *                              │                   │
   *                              │              design! rescue
   *                              │                   │
   *                              └──poll──────► failed      (toast: last_error)
   *
   * React polls /generation_status.json every 2s while generating.
   * Stops when generation_status !== 'generating'.
   */

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetch).mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockMatchMediaDesktop();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ─── Helpers ──────────────────────────────────────────────

  function mockApiSuccess(data: unknown) {
    vi.mocked(fetch).mockResolvedValueOnce(mockFetchResponse(data) as Response);
  }

  function mockApiFailure(status = 500, error = 'Server error') {
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ error }, status) as Response
    );
  }

  const mockOrgConnection = {
    connected: false, has_valid_token: false, avatar_url: null,
    username: null, display_name: null, char_limit: 280, account_url: '/account',
  };

  // Helper to render with the initial fetch mocked
  // Mocks two fetches: 1) by_post (thread list), 2) thread show (thread detail)
  async function renderDesigner(threadOverrides = {}, xConnection = mockXConnectionConnected) {
    const thread = createMockThread(threadOverrides);
    const threadList = createMockThreadList(thread);
    // First fetch: by_post endpoint
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadList, x_connection: xConnection, org_connection: mockOrgConnection }) as Response
    );
    // Second fetch: thread show endpoint
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread, x_connection: xConnection, org_connection: mockOrgConnection }) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');

    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />
      );
    });

    return { result: result!, thread };
  }

  // ─── Loading and initial render ─────────────────────────────

  it('shows loading state initially', async () => {
    vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {})); // never resolves

    const { XThreadDesigner } = await import('../XThreadDesigner');
    render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);

    expect(screen.getByText('Loading thread...')).toBeInTheDocument();
  });

  it('renders thread after fetch', async () => {
    await renderDesigner();

    expect(screen.getByText('Thread Designer')).toBeInTheDocument();
    expect(screen.getByText('SF Housing Bill Passes Committee')).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    // "3 tweets" appears in both sidebar list and main header — just verify at least one
    expect(screen.getAllByText('3 tweets').length).toBeGreaterThanOrEqual(1);
  });

  it('shows error state on fetch failure', async () => {
    const thread = createMockThread();
    const threadList = createMockThreadList(thread);
    // by_post succeeds
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadList, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    );
    // thread show fails
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({}, 500) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    expect(screen.getByText('Failed to load thread')).toBeInTheDocument();
  });

  // ─── Tweet editing ──────────────────────────────────────────

  it('renders tweet textareas with content', async () => {
    await renderDesigner();

    const textarea0 = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    expect(textarea0.value).toBe('This is a banger opener 🧵');
  });

  it('updates tweet text on change', async () => {
    await renderDesigner();

    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;

    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'New opener text' } });
    });

    expect(textarea.value).toBe('New opener text');
  });

  // ─── Character counter ──────────────────────────────────────

  it('shows character counter circles for tweets', async () => {
    await renderDesigner();

    // Each tweet has an SVG circle character counter in the toolbar
    const svgCircles = document.querySelectorAll('svg circle');
    // Each CharacterCounter has 2 circles (bg + progress), 3 tweets = 6
    expect(svgCircles.length).toBe(6);
  });

  // ─── Status badges ──────────────────────────────────────────

  it('shows correct status badge for scheduled thread', async () => {
    await renderDesigner({ status: 'scheduled', scheduled_at: '2026-02-23T14:00:00Z' });

    expect(screen.getByText('Scheduled')).toBeInTheDocument();
  });

  it('shows posted badge with View on X link', async () => {
    await renderDesigner({
      status: 'posted',
      thread_url: 'https://x.com/garrytan/status/123',
      root_tweet_id: '123',
    });

    expect(screen.getByText('Posted')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View on X/ })).toBeInTheDocument();
  });

  // ─── Error display ──────────────────────────────────────────

  it('shows error banner for failed threads', async () => {
    await renderDesigner({
      status: 'failed',
      last_error: 'X API rate limit exceeded',
      error_count: 2,
    });

    expect(screen.getByText(/X API rate limit exceeded/)).toBeInTheDocument();
    expect(screen.getByText(/\(2x\)/)).toBeInTheDocument();
  });

  // ─── Posted tweet locking ──────────────────────────────────

  it('locks posted tweets (disabled textarea, no action buttons)', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Posted tweet',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: '12345',
          posted_at: '2026-02-22T00:00:00Z',
        },
        {
          position: 1,
          text: 'Unposted tweet',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    const postedTextarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    expect(postedTextarea.disabled).toBe(true);

    // Posted tweet should show green "Posted" badge
    expect(screen.getByText('Posted')).toBeInTheDocument();

    // Unposted tweet should be editable
    const unpostedTextarea = screen.getByTestId('tweet-textarea-1') as HTMLTextAreaElement;
    expect(unpostedTextarea.disabled).toBe(false);
  });

  // ─── Generation indicator ──────────────────────────────────

  it('shows generation spinner when generating', async () => {
    await renderDesigner({ generation_status: 'generating' });

    expect(screen.getByText(/Designing thread/)).toBeInTheDocument();
  });

  it('disables editing during generation', async () => {
    await renderDesigner({ generation_status: 'generating' });

    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
  });

  // ─── Tweet actions (regenerate, rewrite, split) ─────────────

  it('calls edit_tweet endpoint for rewrite_to_fit', async () => {
    const updatedThread = createMockThread();
    updatedThread.tweets[0].text = 'Shortened tweet';

    await renderDesigner();

    // Mock the edit_tweet API call
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread: updatedThread }) as Response
    );

    // Find and click the Fit button for tweet 0
    const fitButtons = screen.getAllByTitle(/Rewrite to fit/);
    await act(async () => {
      fireEvent.click(fitButtons[0]);
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/edit_tweet.json',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ position: 0, action_type: 'rewrite_to_fit' }),
        })
      );
    });
  });

  it('calls edit_tweet endpoint for split', async () => {
    const updatedThread = createMockThread();

    await renderDesigner();

    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread: updatedThread }) as Response
    );

    const splitButtons = screen.getAllByTitle(/Split this tweet/);
    await act(async () => {
      fireEvent.click(splitButtons[0]);
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/edit_tweet.json',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ position: 0, action_type: 'split' }),
        })
      );
    });
  });

  // ─── Regenerate thread ──────────────────────────────────────

  it('calls regenerate endpoint with direction', async () => {
    const updatedThread = createMockThread({ generation_status: 'generating' });

    await renderDesigner();

    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread: updatedThread }) as Response
    );

    // Type direction
    const directionTextarea = screen.getByPlaceholderText(/direction for regeneration/);
    await act(async () => {
      fireEvent.change(directionTextarea, { target: { value: 'Make it spicier' } });
    });

    // Click regenerate
    const regenButton = screen.getByText('Regenerate');
    await act(async () => {
      fireEvent.click(regenButton);
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/regenerate.json',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ direction: 'Make it spicier' }),
        })
      );
    });
  });

  // ─── Schedule ───────────────────────────────────────────────

  it('calls schedule endpoint', async () => {
    const scheduledThread = createMockThread({ status: 'scheduled', scheduled_at: '2026-02-23T14:00:00Z' });

    await renderDesigner();

    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread: scheduledThread }) as Response
    );

    // Set datetime (find by input type)
    const dateInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(dateInput, { target: { value: '2026-02-23T14:00' } });
    });

    // Click the dynamic button (now shows "Schedule for <time>" after setting datetime)
    const scheduleButton = screen.getByText((content) => content.startsWith('Schedule for '));
    await act(async () => {
      fireEvent.click(scheduleButton);
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/schedule.json',
        expect.objectContaining({
          method: 'POST',
        })
      );
    });
  });

  // ─── Post now ───────────────────────────────────────────────

  it('calls post_now endpoint with confirmation', async () => {
    const postingThread = createMockThread({ status: 'posting' });

    await renderDesigner();

    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ thread: postingThread, x_connection: mockXConnectionConnected }) as Response
    );

    // window.confirm is already mocked to return true in setup.ts
    const postNowButton = screen.getByText('Post Now');
    await act(async () => {
      fireEvent.click(postNowButton);
    });

    await waitFor(() => {
      expect(window.confirm).toHaveBeenCalledWith('Post this thread to X as @garrytan now?');
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/post_now.json',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  // ─── Add/delete tweets ─────────────────────────────────────

  it('adds a tweet when clicking add tweet button', async () => {
    await renderDesigner();

    const addButtons = screen.getAllByTitle('Add tweet after this one');
    await act(async () => {
      fireEvent.click(addButtons[0]);
    });

    // Should now have 4 tweet textareas
    const textareas = screen.getAllByTestId(/^tweet-textarea-/);
    expect(textareas.length).toBe(4);
  });

  it('deletes a tweet when clicking delete button', async () => {
    await renderDesigner();

    const deleteButtons = screen.getAllByTitle('Delete this tweet');
    await act(async () => {
      fireEvent.click(deleteButtons[0]);
    });

    // Should now have 2 tweet textareas
    const textareas = screen.getAllByTestId(/^tweet-textarea-/);
    expect(textareas.length).toBe(2);
  });

  // ─── Navigation ─────────────────────────────────────────────

  it('has link back to threads index', async () => {
    await renderDesigner();

    const backLink = screen.getByText('← Threads');
    expect(backLink.getAttribute('href')).toBe('/admin/x_threads');
  });

  it('has link to the post', async () => {
    await renderDesigner();

    const postLink = screen.getByText('SF Housing Bill Passes Committee');
    expect(postLink.getAttribute('href')).toBe('/admin/posts/10');
  });

  // ─── Empty state ────────────────────────────────────────────

  it('shows empty state when no tweets', async () => {
    await renderDesigner({ tweets: [] });

    // No phase buttons — always shows editor
    expect(screen.queryByText('1. Pick Atoms')).not.toBeInTheDocument();
    expect(screen.queryByText('2. Edit Thread')).not.toBeInTheDocument();

    // Empty state message
    expect(screen.getByText('No tweets yet.')).toBeInTheDocument();

    // No atom selector
    expect(screen.queryByTestId('atom-selector-toggle')).not.toBeInTheDocument();
    expect(screen.queryByText(/select atoms/i)).not.toBeInTheDocument();
  });

  // ═══════════════════════════════════════════════════════════
  // P0: Would have caught the bugs we shipped
  // ═══════════════════════════════════════════════════════════

  it('polls generation_status endpoint when generating', async () => {
    // Mock the poll response to keep returning 'generating'
    vi.mocked(fetch).mockResolvedValue(
      mockFetchResponse({
        generation_status: 'generating',
        thread: createMockThread({ generation_status: 'generating' }),
      }) as Response
    );

    await renderDesigner({ generation_status: 'generating' });

    // Advance past one poll interval (2000ms)
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    // Initial fetch + at least one poll
    const fetchCalls = vi.mocked(fetch).mock.calls;
    const pollCalls = fetchCalls.filter(([url]) =>
      typeof url === 'string' && url.includes('generation_status.json')
    );
    expect(pollCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('stops polling when generation completes and cleans up intervals', async () => {
    await renderDesigner({ generation_status: 'generating' });

    // Mock the poll to return 'generated' (done)
    const completedThread = createMockThread({ generation_status: 'generated' });
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({
        generation_status: 'generated',
        thread: completedThread,
      }) as Response
    );

    // Trigger the poll
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    // Wait for the SET_THREAD dispatch
    await waitFor(() => {
      expect(screen.queryByText(/Designing thread/)).not.toBeInTheDocument();
    });

    // Record fetch count after completion
    const fetchCountAfterComplete = vi.mocked(fetch).mock.calls.length;

    // Advance another 4 seconds — should NOT trigger more polls
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });

    // No additional fetch calls means both intervals cleaned up
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCountAfterComplete);
  });

  it('shows error toast when generation fails', async () => {
    await renderDesigner({ generation_status: 'generating' });

    // Mock poll returning failed
    const failedThread = createMockThread({
      generation_status: 'failed',
      last_error: 'LLM did not call create_thread',
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({
        generation_status: 'failed',
        thread: failedThread,
      }) as Response
    );

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    // Error text appears in both the error banner AND the toast
    await waitFor(() => {
      const matches = screen.getAllByText(/LLM did not call create_thread/);
      expect(matches.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows success toast with tweet count', async () => {
    await renderDesigner({ generation_status: 'generating' });

    const generatedThread = createMockThread({ generation_status: 'generated' });
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({
        generation_status: 'generated',
        thread: generatedThread,
      }) as Response
    );

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    await waitFor(() => {
      expect(screen.getByText(/Thread designed \(3 tweets\)/)).toBeInTheDocument();
    });
  });

  it('shows generation error banner with correct label', async () => {
    await renderDesigner({
      generation_status: 'failed',
      last_error: 'NoMethodError: alt_text',
    });

    // Generation failures show "Generation error:" label
    expect(screen.getByText(/Generation error:/)).toBeInTheDocument();
    expect(screen.getByText(/NoMethodError: alt_text/)).toBeInTheDocument();
  });

  it('shows posting error banner with correct label', async () => {
    await renderDesigner({
      status: 'failed',
      last_error: 'X API rate limit exceeded',
      error_count: 2,
    });

    // Posting failures show "Posting failed" label in sidebar
    expect(screen.getByText('Posting failed')).toBeInTheDocument();
    expect(screen.getByText(/X API rate limit exceeded/)).toBeInTheDocument();
  });

  it('clears generation error on successful regenerate', async () => {
    await renderDesigner({
      generation_status: 'failed',
      last_error: 'Previous error',
    });

    // Verify error is visible
    expect(screen.getByText(/Previous error/)).toBeInTheDocument();

    // Mock regenerate returning generating status
    const regeneratingThread = createMockThread({ generation_status: 'generating', last_error: null });
    mockApiSuccess({ thread: regeneratingThread });

    const regenButton = screen.getByText('Regenerate');
    await act(async () => {
      fireEvent.click(regenButton);
    });

    await waitFor(() => {
      expect(screen.queryByText(/Previous error/)).not.toBeInTheDocument();
    });
  });

  // ═══════════════════════════════════════════════════════════
  // P1: Auto-save
  // ═══════════════════════════════════════════════════════════

  it('auto-saves tweets after text change (debounced)', async () => {
    await renderDesigner();

    // Flush the initial debounce timer from thread load so saveVersionRef increments
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Set up mock BEFORE the change so it's ready when PATCH fires
    mockApiSuccess({ thread: createMockThread() });

    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Edited tweet' } });
    });

    // Advance past debounce (500ms)
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      const patchCalls = vi.mocked(fetch).mock.calls.filter(([, opts]) =>
        opts && typeof opts === 'object' && 'method' in opts && (opts as { method: string }).method === 'PATCH'
      );
      expect(patchCalls.length).toBe(1);
    });
  });

  it('shows saving/saved status indicator', async () => {
    await renderDesigner();

    // Flush the initial debounce timer
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Set up mock for the PATCH
    mockApiSuccess({ thread: createMockThread() });

    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Changed text' } });
    });

    // After change, should show unsaved
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();

    // Advance past debounce
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Should transition through Saving... to Saved
    await waitFor(() => {
      const savedEl = screen.queryByText(/Saved/);
      expect(savedEl).toBeInTheDocument();
    });
  });

  it('shows error status on save failure', async () => {
    await renderDesigner();

    // Flush the initial debounce timer
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    // Mock PATCH failure
    mockApiFailure(500);

    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Changed text' } });
    });

    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    await waitFor(() => {
      expect(screen.getByText('Save failed')).toBeInTheDocument();
    });
  });

  it('skips auto-save on initial load', async () => {
    await renderDesigner();

    // Advance past debounce time
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    // Only the initial GET should have been called — no PATCH
    const patchCalls = vi.mocked(fetch).mock.calls.filter(([, opts]) =>
      opts && typeof opts === 'object' && 'method' in opts && (opts as { method: string }).method === 'PATCH'
    );
    expect(patchCalls.length).toBe(0);
  });

  it('skips auto-save during generation', async () => {
    await renderDesigner({ generation_status: 'generating' });

    // Even if tweets change during generation, no PATCH should fire
    // (We can't easily change text since textareas are disabled,
    // but the guard is `if (isGenerating) return` in the useEffect)
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const patchCalls = vi.mocked(fetch).mock.calls.filter(([, opts]) =>
      opts && typeof opts === 'object' && 'method' in opts && (opts as { method: string }).method === 'PATCH'
    );
    expect(patchCalls.length).toBe(0);
  });

  // ═══════════════════════════════════════════════════════════
  // P2: Error handling for API actions
  // ═══════════════════════════════════════════════════════════

  it('shows error toast when regenerate thread fails', async () => {
    await renderDesigner();

    mockApiFailure(500, 'Internal server error');

    const regenButton = screen.getByText('Regenerate');
    await act(async () => {
      fireEvent.click(regenButton);
    });

    await waitFor(() => {
      // The apiCall throws with error message from response or statusText
      const toastEl = screen.queryByText(/failed|error/i);
      expect(toastEl).toBeInTheDocument();
    });
  });

  it('shows error toast when tweet action fails', async () => {
    await renderDesigner();

    mockApiFailure(500, 'Service unavailable');

    const fitButtons = screen.getAllByTitle(/Rewrite to fit/);
    await act(async () => {
      fireEvent.click(fitButtons[0]);
    });

    await waitFor(() => {
      const toastEl = screen.queryByText(/failed|error|unavailable/i);
      expect(toastEl).toBeInTheDocument();
    });
  });

  it('shows error toast when schedule fails', async () => {
    await renderDesigner();

    mockApiFailure(422, 'Invalid time');

    // Set datetime first
    const dateInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(dateInput, { target: { value: '2026-02-23T14:00' } });
    });

    const scheduleButton = screen.getByText((content) => content.startsWith('Schedule for '));
    await act(async () => {
      fireEvent.click(scheduleButton);
    });

    await waitFor(() => {
      const toastEl = screen.queryByText(/failed|error|Invalid/i);
      expect(toastEl).toBeInTheDocument();
    });
  });

  it('shows error toast when post_now fails', async () => {
    await renderDesigner();

    mockApiFailure(500, 'X API down');

    const postNowButton = screen.getByText('Post Now');
    await act(async () => {
      fireEvent.click(postNowButton);
    });

    await waitFor(() => {
      const toastEl = screen.queryByText(/failed|error|down/i);
      expect(toastEl).toBeInTheDocument();
    });
  });

  it('Post Now button disabled when zero tweets', async () => {
    await renderDesigner({ tweets: [] });

    // Post Now text is in a span inside the button — find the button via closest()
    const postNowSpan = screen.getByText('Post Now');
    const postNowButton = postNowSpan.closest('button')!;
    expect(postNowButton).toBeDisabled();
  });

  it('shows Post Now when no datetime selected, Schedule when datetime set', async () => {
    await renderDesigner();

    // No datetime set — button should say "Post Now"
    expect(screen.getByText('Post Now')).toBeInTheDocument();
    expect(screen.queryByText((content) => content.startsWith('Schedule for '))).not.toBeInTheDocument();

    // Set a datetime — button should switch to "Schedule for ..."
    const dateInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(dateInput, { target: { value: '2026-02-23T14:00' } });
    });
    expect(screen.getByText((content) => content.startsWith('Schedule for '))).toBeInTheDocument();
  });

  // ═══════════════════════════════════════════════════════════
  // P3: Tweet card interactions
  // ═══════════════════════════════════════════════════════════

  it('calls edit_tweet endpoint for regenerate action', async () => {
    const updatedThread = createMockThread();
    updatedThread.tweets[0].text = 'Regenerated tweet';

    await renderDesigner();

    mockApiSuccess({ thread: updatedThread });

    const regenButtons = screen.getAllByTitle(/Regenerate this tweet/);
    await act(async () => {
      fireEvent.click(regenButtons[0]);
    });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        '/admin/x_threads/1/edit_tweet.json',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ position: 0, action_type: 'regenerate' }),
        })
      );
    });
  });

  it('auto-detects tweet URL in text and shows preview', async () => {
    const baseThread = createMockThread({ posting_mode: 'manual' });
    const previewResponse = {
      found: true,
      author_username: 'sfstandard',
      author_name: 'SF Standard',
      author_avatar_url: null,
      text: 'Housing costs hit all-time high',
      media_url: null,
      tweet_url: 'https://x.com/sfstandard/status/123',
    };

    // Mock: 1) by_post, 2) thread load, then use mockImplementation for subsequent calls
    const threadList = createMockThreadList(baseThread);
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadList, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ thread: baseThread, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    // Mock fetch for the preview endpoint
    (global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('quote_tweet_preview')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(previewResponse),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ thread: baseThread }),
      });
    });

    // Type a tweet URL into the textarea — preview should auto-detect
    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Check this out https://x.com/sfstandard/status/123' } });
    });

    // Preview should auto-fetch and show
    await waitFor(() => {
      expect(screen.getByTestId('quote-tweet-preview')).toBeInTheDocument();
    });

    expect(screen.getByText('@sfstandard')).toBeInTheDocument();
    expect(screen.getByText('Housing costs hit all-time high')).toBeInTheDocument();
  });

  it('removes preview when tweet URL is deleted from text', async () => {
    const baseThread = createMockThread({ posting_mode: 'manual' });
    const threadWithUrlInText = createMockThread({
      posting_mode: 'manual',
      tweets: [
        { ...baseThread.tweets[0], text: 'Look at this https://x.com/test/status/555', quote_tweet_url: 'https://x.com/test/status/555' },
        baseThread.tweets[1],
        baseThread.tweets[2],
      ],
    });

    // Mock: 1) by_post, 2) thread load, 3) preview fetch
    const threadListData = createMockThreadList(threadWithUrlInText);
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadListData, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ thread: threadWithUrlInText, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ found: true, author_username: 'test', author_name: 'Test', text: 'Test tweet' }) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    // Preview should be visible
    await waitFor(() => {
      expect(screen.getByTestId('quote-tweet-preview')).toBeInTheDocument();
    });

    // Remove the URL from the text
    const textarea = screen.getByTestId('tweet-textarea-0') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Look at this' } });
    });

    // Preview should disappear
    expect(screen.queryByTestId('quote-tweet-preview')).not.toBeInTheDocument();
  });

  it('shows rich quote preview when tweet has quote_tweet_url', async () => {
    const baseThread = createMockThread({ posting_mode: 'manual' });
    const threadWithQuote = createMockThread({
      posting_mode: 'manual',
      tweets: [
        { ...baseThread.tweets[0], quote_tweet_url: 'https://x.com/sfstandard/status/456' },
        baseThread.tweets[1],
        baseThread.tweets[2],
      ],
    });
    const previewResponse = {
      found: true,
      author_username: 'sfstandard',
      author_name: 'SF Standard',
      author_avatar_url: null,
      text: 'Breaking: housing costs surge',
      media_url: null,
      tweet_url: 'https://x.com/sfstandard/status/456',
    };

    // Set up mocks: 1) by_post, 2) thread load, 3) preview fetch
    const threadListData2 = createMockThreadList(threadWithQuote);
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadListData2, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ thread: threadWithQuote, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse(previewResponse) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    // Preview should auto-fetch and show
    await waitFor(() => {
      expect(screen.getByTestId('quote-tweet-preview')).toBeInTheDocument();
    });

    expect(screen.getByText('SF Standard')).toBeInTheDocument();
    expect(screen.getByText('Breaking: housing costs surge')).toBeInTheDocument();
  });

  it('shows fallback when quote tweet is not found', async () => {
    const baseThread = createMockThread({ posting_mode: 'manual' });
    const threadWithQuote = createMockThread({
      posting_mode: 'manual',
      tweets: [
        { ...baseThread.tweets[0], quote_tweet_url: 'https://x.com/nobody/status/999' },
        baseThread.tweets[1],
        baseThread.tweets[2],
      ],
    });
    const threadList = createMockThreadList(threadWithQuote);

    // Set up mocks: 1) by_post, 2) thread load, 3) preview fetch (not found)
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadList, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ thread: threadWithQuote, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ found: false }) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    await waitFor(() => {
      expect(screen.getByTestId('quote-tweet-fallback')).toBeInTheDocument();
    });

    // Should show the URL as a link
    expect(screen.getByText('https://x.com/nobody/status/999')).toBeInTheDocument();
  });

  it('removes quote tweet when clicking remove button', async () => {
    const baseThread = createMockThread({ posting_mode: 'manual' });
    const threadWithQuote = createMockThread({
      posting_mode: 'manual',
      tweets: [
        { ...baseThread.tweets[0], quote_tweet_url: 'https://x.com/test/status/789' },
        baseThread.tweets[1],
        baseThread.tweets[2],
      ],
    });
    const threadList = createMockThreadList(threadWithQuote);

    // Set up mocks: 1) by_post, 2) thread load, 3) preview fetch
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: threadList, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({ thread: threadWithQuote, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    ).mockResolvedValueOnce(
      mockFetchResponse({
        found: true,
        author_username: 'test',
        author_name: 'Test',
        text: 'Test tweet',
      }) as Response
    );

    const { XThreadDesigner } = await import('../XThreadDesigner');
    await act(async () => {
      render(<XThreadDesigner postId={10} initialThreadId={1} csrfToken={mockCsrfToken} />);
    });

    // Wait for preview to load
    await waitFor(() => {
      expect(screen.getByTestId('quote-tweet-preview')).toBeInTheDocument();
    });

    // Click remove button
    const removeButton = screen.getByTestId('quote-tweet-remove');
    await act(async () => {
      fireEvent.click(removeButton);
    });

    // Preview should be gone
    expect(screen.queryByTestId('quote-tweet-preview')).not.toBeInTheDocument();
  });

  it('removes media when clicking remove button', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Tweet with media',
          media_content_media_ids: [42],
          media: [{ id: 42, url: 'https://cdn.example.com/img.jpg', content_type: 'image/jpeg' }],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    // Media thumbnail should be visible
    const img = document.querySelector('img[src="https://cdn.example.com/img.jpg"]');
    expect(img).toBeInTheDocument();

    // Click the × remove button (by data-testid)
    const removeButton = screen.getByTestId('remove-media-42');
    expect(removeButton).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(removeButton!);
    });

    // Media should be gone
    expect(document.querySelector('img[src="https://cdn.example.com/img.jpg"]')).not.toBeInTheDocument();
  });

  it('posted tweets hide delete/regen/fit/split buttons', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'This is a posted tweet',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: '12345',
          posted_at: '2026-02-22T00:00:00Z',
        },
      ],
    });

    // All action buttons should be absent for posted tweets
    expect(screen.queryByTitle('Regenerate this tweet with AI')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Rewrite to fit under 280 characters')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Split this tweet into multiple tweets')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Delete this tweet')).not.toBeInTheDocument();
    expect(screen.queryByTestId('quote-button-0')).not.toBeInTheDocument();
  });

  it('cannot delete last remaining tweet', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Only tweet',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    const deleteButton = screen.getByTitle('Delete this tweet');
    await act(async () => {
      fireEvent.click(deleteButton);
    });

    // Should still have 1 textarea (reducer returns state when tweets.length <= 1)
    const textareas = screen.getAllByTestId(/^tweet-textarea-/);
    expect(textareas.length).toBe(1);
  });

  it('Unschedule button shown for scheduled thread', async () => {
    await renderDesigner({
      status: 'scheduled',
      scheduled_at: '2026-02-23T14:00:00Z',
    });

    expect(screen.getByText('Unschedule')).toBeInTheDocument();
  });

  it('scheduled thread shows Reschedule when datetime changed', async () => {
    await renderDesigner({
      status: 'scheduled',
      scheduled_at: '2026-02-23T14:00:00Z',
    });

    // Change the datetime to a different value
    const dateInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(dateInput, { target: { value: '2026-02-24T10:00' } });
    });

    // Button should show "Reschedule for ..." since this is an already-scheduled thread
    const rescheduleBtn = screen.getAllByRole('button').find(el => el.textContent?.startsWith('Reschedule for '));
    expect(rescheduleBtn).toBeTruthy();
  });

  it('loads scheduled thread with correct local time in datetime input (not UTC)', async () => {
    // The server returns scheduled_at as UTC ISO string (e.g. "2026-02-23T22:00:00Z").
    // The datetime-local input should show the LOCAL equivalent, not the UTC value.
    // Before the fix, .slice(0, 16) on the UTC string would show UTC time as if it were local.
    const utcScheduledAt = '2026-02-23T22:00:00Z';
    await renderDesigner({
      status: 'scheduled',
      scheduled_at: utcScheduledAt,
    });

    const dateInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    // The input value should be the local time equivalent of the UTC time.
    // formatLocalDatetime(new Date("2026-02-23T22:00:00Z")) produces local time.
    const expectedLocal = new Date(utcScheduledAt);
    const y = expectedLocal.getFullYear();
    const mo = String(expectedLocal.getMonth() + 1).padStart(2, '0');
    const d = String(expectedLocal.getDate()).padStart(2, '0');
    const h = String(expectedLocal.getHours()).padStart(2, '0');
    const mi = String(expectedLocal.getMinutes()).padStart(2, '0');
    const expectedValue = `${y}-${mo}-${d}T${h}:${mi}`;

    expect(dateInput.value).toBe(expectedValue);

    // Critical: must NOT be the naive UTC slice (which would be "2026-02-23T22:00")
    // unless the test machine happens to be in UTC. Verify by checking against the
    // UTC-sliced value — they should differ if the machine is in a non-UTC timezone.
    const naiveUtcSlice = utcScheduledAt.slice(0, 16); // "2026-02-23T22:00"
    const tzOffsetMinutes = new Date(utcScheduledAt).getTimezoneOffset();
    if (tzOffsetMinutes !== 0) {
      expect(dateInput.value).not.toBe(naiveUtcSlice);
    }
  });

  // ═══════════════════════════════════════════════════════════
  // P4: Edge cases
  // ═══════════════════════════════════════════════════════════

  it('shows status badge for failed thread', async () => {
    await renderDesigner({ status: 'failed' });

    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('shows status badge for posting thread', async () => {
    await renderDesigner({ status: 'posting' });

    // StatusBadge appends "..." for posting status
    expect(screen.getByText('Posting...')).toBeInTheDocument();
  });

  it('cancel on Post Now confirmation does nothing', async () => {
    await renderDesigner();

    // Override confirm to return false
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false);

    const postNowButton = screen.getByText('Post Now');
    await act(async () => {
      fireEvent.click(postNowButton);
    });

    // Confirm was called
    expect(window.confirm).toHaveBeenCalledWith('Post this thread to X as @garrytan now?');

    // But no POST to post_now should have been made
    const postNowCalls = vi.mocked(fetch).mock.calls.filter(([url]) =>
      typeof url === 'string' && url.includes('post_now')
    );
    expect(postNowCalls.length).toBe(0);
  });

  it('direction textarea disabled during generation', async () => {
    await renderDesigner({ generation_status: 'generating' });

    const directionTextarea = screen.getByPlaceholderText(/direction for regeneration/);
    expect(directionTextarea).toBeDisabled();
  });

  it('elapsed time displays during generation', async () => {
    await renderDesigner({ generation_status: 'generating' });

    // Mock poll to keep returning generating
    vi.mocked(fetch).mockResolvedValue(
      mockFetchResponse({
        generation_status: 'generating',
        thread: createMockThread({ generation_status: 'generating' }),
      }) as Response
    );

    // Advance 3 seconds
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });

    // Elapsed time appears in generation indicator and possibly the Regenerate button
    await waitFor(() => {
      const matches = screen.getAllByText(/\(3s\)/);
      expect(matches.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ═══════════════════════════════════════════════════════════
  // P5: X.com Composer Structural Elements
  // ═══════════════════════════════════════════════════════════

  it('renders thread connector lines between tweets', async () => {
    await renderDesigner();

    const connectors = document.querySelectorAll('[data-testid="thread-connector"]');
    // 3 tweets, connectors between 1→2 and 2→3 (not after last tweet)
    expect(connectors.length).toBe(2);
  });

  it('renders upload button and hidden file input for each tweet', async () => {
    await renderDesigner();

    // Upload button for each tweet
    const uploadButtons = document.querySelectorAll('[data-testid^="upload-button-"]');
    expect(uploadButtons.length).toBe(3);

    // Hidden file inputs for each tweet
    const fileInputs = document.querySelectorAll('[data-testid^="file-input-"]');
    expect(fileInputs.length).toBe(3);

    // File inputs should be hidden
    fileInputs.forEach(input => {
      expect(input).toHaveClass('hidden');
    });
  });

  it('renders media grid with correct data-media-count', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Tweet with 2 images',
          media_content_media_ids: [1, 2],
          media: [
            { id: 1, url: 'https://cdn.example.com/a.jpg', content_type: 'image/jpeg' },
            { id: 2, url: 'https://cdn.example.com/b.jpg', content_type: 'image/jpeg' },
          ],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    const mediaGrid = screen.getByTestId('media-grid');
    expect(mediaGrid).toBeInTheDocument();
    expect(mediaGrid.getAttribute('data-media-count')).toBe('2');
  });

  it('renders add-tweet button after every tweet including last', async () => {
    await renderDesigner();

    // Add tweet buttons after every tweet (including last)
    const addButtons = document.querySelectorAll('[data-testid^="add-tweet-after-"]');
    expect(addButtons.length).toBe(3); // After tweet 0, 1, and 2
  });

  it('does not render thread connector after last tweet', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Only tweet',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    // Single tweet = no connector
    const connectors = document.querySelectorAll('[data-testid="thread-connector"]');
    expect(connectors.length).toBe(0);
  });

  it('upload button disabled when 4 media attached', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Full media tweet',
          media_content_media_ids: [1, 2, 3, 4],
          media: [
            { id: 1, url: 'https://cdn.example.com/1.jpg', content_type: 'image/jpeg' },
            { id: 2, url: 'https://cdn.example.com/2.jpg', content_type: 'image/jpeg' },
            { id: 3, url: 'https://cdn.example.com/3.jpg', content_type: 'image/jpeg' },
            { id: 4, url: 'https://cdn.example.com/4.jpg', content_type: 'image/jpeg' },
          ],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    const uploadButton = screen.getByTestId('upload-button-0');
    expect(uploadButton).toBeDisabled();
  });

  // ═══════════════════════════════════════════════════════════
  // P6: Debug Panel
  // ═══════════════════════════════════════════════════════════

  it('shows debug toggle when generation_response exists', async () => {
    await renderDesigner({
      generation_response: 'Thread summary here',
    });

    expect(screen.getByTestId('debug-toggle')).toBeInTheDocument();
    expect(screen.getByText(/Debug/)).toBeInTheDocument();
  });

  it('does not show debug toggle when no telemetry data', async () => {
    await renderDesigner({
      generation_response: null,
      generation_prompt: null,
      tool_call_log: null,
    });

    expect(screen.queryByTestId('debug-toggle')).not.toBeInTheDocument();
  });

  it('opens debug panel with tabs on click', async () => {
    await renderDesigner({
      generation_response: 'Thread reasoning text',
      generation_prompt: 'SYSTEM:\nYou are...\n\nUSER:\nDesign a thread...',
      tool_call_log: {
        tool_calls: [
          { name: 'search_knowledge', input: { query: 'housing' }, duration_ms: 450, result_length: 2048, result_count: 5 },
        ],
        messages: [{ role: 'user', content: 'Design a thread' }],
        model: 'claude-opus-4-20250514',
        duration_ms: 12500,
      },
    });

    // Click debug toggle
    await act(async () => {
      fireEvent.click(screen.getByTestId('debug-toggle'));
    });

    // Panel should appear with tabs
    expect(screen.getByTestId('debug-panel')).toBeInTheDocument();
    expect(screen.getByTestId('debug-tab-reasoning')).toBeInTheDocument();
    expect(screen.getByTestId('debug-tab-prompt')).toBeInTheDocument();
    expect(screen.getByTestId('debug-tab-tools')).toBeInTheDocument();
    expect(screen.getByTestId('debug-tab-messages')).toBeInTheDocument();

    // Reasoning tab content visible by default
    expect(screen.getByText('Thread reasoning text')).toBeInTheDocument();
  });

  it('switches between debug tabs', async () => {
    await renderDesigner({
      generation_response: 'Reasoning content',
      generation_prompt: 'SYSTEM:\nPrompt content',
      tool_call_log: {
        tool_calls: [
          { name: 'search_knowledge', input: { query: 'test' }, duration_ms: 100, result_length: 500, result_count: 3 },
        ],
        messages: [],
        model: 'claude-opus-4-20250514',
        duration_ms: 5000,
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('debug-toggle'));
    });

    // Switch to Prompt tab
    await act(async () => {
      fireEvent.click(screen.getByTestId('debug-tab-prompt'));
    });
    expect(screen.getByText(/Prompt content/)).toBeInTheDocument();

    // Switch to Tools tab
    await act(async () => {
      fireEvent.click(screen.getByTestId('debug-tab-tools'));
    });
    expect(screen.getByText('search_knowledge')).toBeInTheDocument();
    expect(screen.getByText(/100ms/)).toBeInTheDocument();
  });

  // ═══════════════════════════════════════════════════════════
  // P7: Link Card Preview
  // ═══════════════════════════════════════════════════════════

  it('renders link card preview when card_url is a non-tweet URL', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Opener 🧵',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
        {
          position: 1,
          text: 'Full breakdown: https://garryslist.org/posts/test',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: 'https://garryslist.org/posts/test',
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    // Should render link card preview for the article URL
    const preview = screen.getByTestId('link-card-preview');
    expect(preview).toBeInTheDocument();
    expect(preview).toHaveTextContent('garryslist.org');
  });

  it('does not render link card preview when card_url is a tweet URL', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Check this out https://x.com/sfstandard/status/123',
          media_content_media_ids: [],
          quote_tweet_url: null,
          card_url: 'https://x.com/sfstandard/status/123',
          x_tweet_id: null,
          posted_at: null,
        },
      ],
    });

    // Should NOT render link card preview (tweet URLs handled by QuoteTweetPreview)
    expect(screen.queryByTestId('link-card-preview')).not.toBeInTheDocument();
  });

  // P8: Atom selector must NOT be shown
  it('does not render atom selector toggle or picker', async () => {
    await renderDesigner();

    // No "Pick Atoms" or "Select atoms" toggle button
    expect(screen.queryByTestId('atom-selector-toggle')).not.toBeInTheDocument();
    expect(screen.queryByText(/pick atoms/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/select atoms/i)).not.toBeInTheDocument();

    // No atom selector component
    expect(screen.queryByText(/content atoms/i)).not.toBeInTheDocument();
  });

  // ─── Drag-to-reorder ──────────────────────────────────────────

  it('renders drag handles for draft tweets', async () => {
    await renderDesigner();

    expect(screen.getByTestId('drag-handle-0')).toBeInTheDocument();
    expect(screen.getByTestId('drag-handle-1')).toBeInTheDocument();
    expect(screen.getByTestId('drag-handle-2')).toBeInTheDocument();
  });

  it('does not render drag handles for posted tweets', async () => {
    await renderDesigner({
      tweets: [
        {
          position: 0,
          text: 'Posted tweet',
          media_content_media_ids: [],
          media: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: '123456',
          posted_at: '2026-02-22T00:00:00Z',
        },
        {
          position: 1,
          text: 'Draft tweet',
          media_content_media_ids: [],
          media: [],
          quote_tweet_url: null,
          card_url: null,
          x_tweet_id: null,
          posted_at: null,
        },
      ],
      status: 'posting',
    });

    // Posted tweet should NOT have a drag handle
    expect(screen.queryByTestId('drag-handle-0')).not.toBeInTheDocument();
    // Draft tweet should have a drag handle
    expect(screen.getByTestId('drag-handle-1')).toBeInTheDocument();
  });

  it('does not render drag handles during generation', async () => {
    await renderDesigner({ generation_status: 'generating' });

    expect(screen.queryByTestId('drag-handle-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('drag-handle-1')).not.toBeInTheDocument();
  });

  // ─── X connection status ───────────────────────────────────────

  it('disables Post Now when X not connected', async () => {
    await renderDesigner({}, mockXConnectionDisconnected);

    const postNowSpan = screen.getByText('Post Now');
    const postNowButton = postNowSpan.closest('button')!;
    expect(postNowButton).toBeDisabled();
  });

  it('shows warning with link to /account when X disconnected', async () => {
    await renderDesigner({}, mockXConnectionDisconnected);

    // ConnectionStatus renders "Connect X" for disconnected personal target
    const link = screen.getByText(/Connect X/);
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/account');
  });

  it('enables Post Now when X connected with valid token', async () => {
    await renderDesigner({}, mockXConnectionConnected);

    const postNowSpan = screen.getByText('Post Now');
    const postNowButton = postNowSpan.closest('button')!;
    expect(postNowButton).not.toBeDisabled();
  });

  it('does not show X connection warning when connected', async () => {
    await renderDesigner({}, mockXConnectionConnected);

    expect(screen.queryByText(/Connect X/)).not.toBeInTheDocument();
  });

  // ─── Avatar rendering ─────────────────────────────────────────

  it('renders avatar image from x_connection when connected', async () => {
    await renderDesigner({ avatar_url: null });

    const avatars = screen.getAllByTestId('tweet-avatar-img');
    expect(avatars.length).toBe(3);
    // Uses xConnection.avatar_url (current user's X avatar)
    expect(avatars[0]).toHaveAttribute('src', 'https://pbs.twimg.com/test_avatar.jpg');
  });

  it('renders avatar from thread.avatar_url when x_connection has no avatar', async () => {
    const noAvatarConnection = { ...mockXConnectionConnected, avatar_url: null };
    await renderDesigner({ avatar_url: 'https://pbs.twimg.com/profile_images/garry.jpg' }, noAvatarConnection);

    const avatars = screen.getAllByTestId('tweet-avatar-img');
    expect(avatars.length).toBe(3);
    // Falls back to thread.avatar_url
    expect(avatars[0]).toHaveAttribute('src', 'https://pbs.twimg.com/profile_images/garry.jpg');
  });

  it('falls back to position number when no avatar available', async () => {
    // Both thread.avatar_url and xConnection.avatar_url are null
    await renderDesigner({ avatar_url: null }, mockXConnectionDisconnected);

    expect(screen.queryByTestId('tweet-avatar-img')).not.toBeInTheDocument();
    // Position numbers should be visible in drag handles (1, 2, 3)
    expect(screen.getByTestId('drag-handle-0')).toHaveTextContent('1');
    expect(screen.getByTestId('drag-handle-1')).toHaveTextContent('2');
    expect(screen.getByTestId('drag-handle-2')).toHaveTextContent('3');
  });

  // ─── X account identity in sidebar ──────────────────────────

  it('shows display name and @username in sidebar when connected', async () => {
    await renderDesigner({}, mockXConnectionConnected);

    // ConnectionStatus shows display_name and @username
    expect(screen.getByText('Garry Tan')).toBeInTheDocument();
    expect(screen.getAllByText('@garrytan').length).toBeGreaterThanOrEqual(1);
  });

  it('falls back to label when display_name is null', async () => {
    const noNameConnection = { ...mockXConnectionConnected, username: null, display_name: null };
    await renderDesigner({}, noNameConnection);

    // ConnectionStatus falls back to generic label when display_name and username are null
    expect(screen.getAllByText('Personal account').length).toBeGreaterThanOrEqual(1);
  });

  // ─── Dynamic character limits ───────────────────────────────

  it('does not show over-limit warning when under premium char_limit', async () => {
    // Create a tweet with 300 chars — over 280 but under 4000
    const longText = 'A'.repeat(300);
    const premiumConnection = { ...mockXConnectionConnected, char_limit: 4000 };
    await renderDesigner({
      tweets: [
        { position: 0, text: longText, media: [], media_content_media_ids: [] },
      ],
    }, premiumConnection);

    expect(screen.queryByText(/exceeds? \d[\d,]* chars/)).not.toBeInTheDocument();
  });

  it('shows over-limit warning with dynamic limit text', async () => {
    // Create a tweet over standard 280 limit
    const longText = 'A'.repeat(300);
    await renderDesigner({
      tweets: [
        { position: 0, text: longText, media: [], media_content_media_ids: [] },
      ],
    }, mockXConnectionConnected);

    expect(screen.getByText('Tweet 1 exceeds 280 chars')).toBeInTheDocument();
  });

  // ─── Responsive layout tests ─────────────────────────────────
  //
  //   Mobile (<768px):     sidebar hidden, bottom action bar + overlay
  //   Tablet (768-1023px): narrower sidebar (200px)
  //   Desktop (≥1024px):   full sidebar (280px)

  it('mobile: hides sidebar and shows action bar', async () => {
    mockMatchMediaMobile();
    await renderDesigner();

    expect(screen.queryByTestId('posting-sidebar')).not.toBeInTheDocument();
    expect(screen.getByTestId('mobile-action-bar')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-sidebar-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-post-now')).toBeInTheDocument();
  });

  it('mobile: settings button opens sidebar overlay', async () => {
    mockMatchMediaMobile();
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    });

    await renderDesigner();

    // Click settings to open overlay
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-sidebar-toggle'));
    });

    // Sidebar content now visible in overlay
    await waitFor(() => {
      expect(screen.getByText('Target Account')).toBeInTheDocument();
    });
  });

  it('mobile: Post button disabled when no X connection', async () => {
    mockMatchMediaMobile();
    await renderDesigner({}, mockXConnectionDisconnected);

    const postButton = screen.getByTestId('mobile-post-now');
    expect(postButton).toBeDisabled();
  });

  it('mobile: shows View on X link when posted', async () => {
    mockMatchMediaMobile();
    await renderDesigner({
      status: 'posted',
      thread_url: 'https://x.com/garrytan/status/123',
      posted_at: '2026-02-22T12:00:00Z',
    });

    expect(screen.getByTestId('mobile-view-on-x')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-view-on-x')).toHaveAttribute('href', 'https://x.com/garrytan/status/123');
    // Post button should not appear in posted state
    expect(screen.queryByTestId('mobile-post-now')).not.toBeInTheDocument();
  });

  it('desktop: shows inline sidebar, no action bar', async () => {
    mockMatchMediaDesktop();
    await renderDesigner();

    expect(screen.getByTestId('posting-sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-action-bar')).not.toBeInTheDocument();
  });

  // ─── Delete thread selects next with loading state ────────

  it('shows loading state after deleting current thread and selecting next', async () => {
    await renderDesigner();

    // Verify initial thread is loaded (text appears in both sidebar and editor)
    expect(screen.getByTestId('tweet-textarea-0')).toHaveValue('This is a banger opener 🧵');

    const nextThread = createMockThread({ id: 2, tweets: [
      { position: 0, text: 'Next thread tweet', media_content_media_ids: [], media: [], quote_tweet_url: null, card_url: null, x_tweet_id: null, posted_at: null },
    ]});
    const nextThreadList = createMockThreadList(nextThread);

    // Mock window.confirm to auto-accept
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    // Mock: 1) DELETE succeeds, 2) fetchThreadList returns next thread, 3) fetchThread never resolves (to catch loading state)
    mockApiSuccess({});
    vi.mocked(fetch).mockResolvedValueOnce(
      mockFetchResponse({ threads: nextThreadList, x_connection: mockXConnectionConnected, org_connection: mockOrgConnection }) as Response
    );
    vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {})); // fetchThread hangs — loading stays true

    // Hover to reveal delete button, then click it
    const sidebarItem = screen.getByTestId('thread-entry-1');
    fireEvent.mouseEnter(sidebarItem);
    const deleteButton = screen.getByTestId('delete-thread-1');
    await act(async () => {
      fireEvent.click(deleteButton);
    });

    // While fetchThread is pending, loading state should be shown
    expect(screen.getByText('Loading thread...')).toBeInTheDocument();
  });

  // ─── Single Post mode (3-mode toggle) ──────────────────────

  it('renders 3-mode toggle with Single Post, Auto Thread, Manual Thread', async () => {
    await renderDesigner();

    expect(screen.getByTestId('mode-single')).toHaveTextContent('Single Post');
    expect(screen.getByTestId('mode-auto')).toHaveTextContent('Auto Thread');
    expect(screen.getByTestId('mode-manual')).toHaveTextContent('Manual Thread');
  });

  it('hides target_tweet_count input in single mode', async () => {
    await renderDesigner({ posting_mode: 'single' });

    expect(screen.getByTestId('max-tweet-chars')).toBeInTheDocument();
    expect(screen.queryByTestId('target-tweet-count')).not.toBeInTheDocument();
  });

  it('shows Post Now for single and auto modes, hides for manual', async () => {
    // Auto mode — Post Now visible
    const { result: result1 } = await renderDesigner({ posting_mode: 'auto' });
    expect(screen.getByText('Post Now')).toBeInTheDocument();
    result1.unmount();

    // Single mode — Post Now visible
    const { result: result2 } = await renderDesigner({ posting_mode: 'single' });
    expect(screen.getByText('Post Now')).toBeInTheDocument();
    result2.unmount();

    // Manual mode — Post Now NOT visible
    await renderDesigner({ posting_mode: 'manual' });
    expect(screen.queryByText('Post Now')).not.toBeInTheDocument();
  });
});
