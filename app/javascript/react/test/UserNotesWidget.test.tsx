import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

vi.mock('../shared/helpers', async () => {
  const actual = await vi.importActual<typeof import('../shared/helpers')>('../shared/helpers');
  return { ...actual, apiFetch: apiFetchMock };
});

import { UserNotesWidget } from '../shared/UserNotesWidget';

const mockNotes = [
  {
    id: 1,
    body: 'Strong applicant, followed up on housing advocacy work.',
    rating: null,
    author_name: 'Admin User',
    author_id: 10,
    created_at: new Date(Date.now() - 2 * 86400000).toISOString(),
    can_delete: true,
  },
  {
    id: 2,
    body: 'Met at the SF town hall event. Very engaged.',
    rating: 5,
    author_name: 'Garry Tan',
    author_id: 20,
    created_at: new Date(Date.now() - 86400000).toISOString(),
    can_delete: false,
  },
];

function mockFetchSuccess(notes = mockNotes) {
  apiFetchMock.mockImplementation((url: string, _csrf: string, opts?: RequestInit) => {
    if (opts?.method === 'POST') {
      const parsed = JSON.parse(opts.body as string);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          id: 99,
          body: parsed.body,
          rating: parsed.rating ?? null,
          author_name: 'You',
          author_id: 10,
          created_at: new Date().toISOString(),
          can_delete: true,
        }),
      });
    }
    if (opts?.method === 'DELETE') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: 'deleted' }) });
    }
    // GET
    return Promise.resolve({ ok: true, json: () => Promise.resolve(notes) });
  });
}

function mockFetchError() {
  apiFetchMock.mockImplementation(() =>
    Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
  );
}

const defaultProps = { userId: 42, csrfToken: 'test-token' };

describe('UserNotesWidget', () => {
  beforeEach(() => {
    mockFetchSuccess();
  });

  afterEach(() => {
    apiFetchMock.mockClear();
  });

  // ─── Render fetched notes ───────────────────────────

  it('renders fetched notes with author, timestamp, and body', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    expect(screen.getByText('Garry Tan')).toBeInTheDocument();
    expect(screen.getByText('Strong applicant, followed up on housing advocacy work.')).toBeInTheDocument();
    expect(screen.getByText('Met at the SF town hall event. Very engaged.')).toBeInTheDocument();
  });

  it('shows note count badge', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('2')).toBeInTheDocument();
    });
  });

  it('shows loading state initially', () => {
    // Prevent fetch from resolving immediately
    apiFetchMock.mockImplementation(() => new Promise(() => {}));
    render(<UserNotesWidget {...defaultProps} />);

    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  // ─── Empty state ────────────────────────────────────

  it('shows empty state when no notes exist', async () => {
    mockFetchSuccess([]);
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('No notes yet')).toBeInTheDocument();
    });
  });

  // ─── Fetch error state ──────────────────────────────

  it('shows error message when fetch fails', async () => {
    mockFetchError();
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText(/Failed to load notes/)).toBeInTheDocument();
    });
  });

  it('shows textarea even after fetch error', async () => {
    mockFetchError();
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Add a note...')).toBeInTheDocument();
    });
  });

  // ─── Add note flow ─────────────────────────────────

  it('adds a note optimistically and replaces with server response', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Add a note...');
    fireEvent.change(textarea, { target: { value: 'New CRM note' } });

    const addButton = screen.getByText('Add note');
    fireEvent.click(addButton);

    // Optimistic note appears immediately
    await waitFor(() => {
      expect(screen.getByText('New CRM note')).toBeInTheDocument();
    });

    // POST was called
    const postCalls = apiFetchMock.mock.calls.filter(
      (c: any[]) => c[2]?.method === 'POST'
    );
    expect(postCalls.length).toBe(1);
    expect(postCalls[0][0]).toContain('/admin/users/42/user_notes.json');
  });

  it('clears textarea after submitting', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Add a note...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'New note' } });
    fireEvent.click(screen.getByText('Add note'));

    await waitFor(() => {
      expect(textarea.value).toBe('');
    });
  });

  it('submits on Cmd+Enter', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Add a note...');
    fireEvent.change(textarea, { target: { value: 'Keyboard submit' } });
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      const postCalls = apiFetchMock.mock.calls.filter(
        (c: any[]) => c[2]?.method === 'POST'
      );
      expect(postCalls.length).toBe(1);
    });
  });

  it('disables submit button when textarea is empty', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const addButton = screen.getByText('Add note');
    expect(addButton).toBeDisabled();
  });

  // ─── Delete button visibility ──────────────────────

  it('shows delete button only for own notes (can_delete: true)', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    // The delete button is the × character
    const deleteButtons = screen.getAllByTitle('Delete note');
    // Only 1 delete button (for the can_delete: true note)
    expect(deleteButtons.length).toBe(1);
  });

  // ─── Delete flow ───────────────────────────────────

  it('deletes a note after window.confirm', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));

    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const deleteButton = screen.getByTitle('Delete note');
    fireEvent.click(deleteButton);

    // confirm was called
    expect(window.confirm).toHaveBeenCalledWith('Delete this note?');

    // Note removed from DOM
    await waitFor(() => {
      expect(screen.queryByText('Strong applicant, followed up on housing advocacy work.')).not.toBeInTheDocument();
    });

    // DELETE was called
    const deleteCalls = apiFetchMock.mock.calls.filter(
      (c: any[]) => c[2]?.method === 'DELETE'
    );
    expect(deleteCalls.length).toBe(1);
    expect(deleteCalls[0][0]).toContain('/admin/users/42/user_notes/1.json');

    vi.unstubAllGlobals();
  });

  it('does not delete when confirm is cancelled', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));

    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle('Delete note'));

    // Note still in DOM
    expect(screen.getByText('Strong applicant, followed up on housing advocacy work.')).toBeInTheDocument();

    // No DELETE call
    const deleteCalls = apiFetchMock.mock.calls.filter(
      (c: any[]) => c[2]?.method === 'DELETE'
    );
    expect(deleteCalls.length).toBe(0);

    vi.unstubAllGlobals();
  });

  // ─── Rating input ─────────────────────────────────

  it('renders rating input in compose area', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    expect(screen.getByPlaceholderText('1-5')).toBeInTheDocument();
    expect(screen.getByText('rating')).toBeInTheDocument();
  });

  it('shows rating badge on notes that have a rating', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Garry Tan')).toBeInTheDocument();
    });

    // Note 2 has rating: 5, displayed as ★5
    expect(screen.getByText(/★5/)).toBeInTheDocument();
  });

  it('submits rating along with note body', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Add a note...');
    const ratingInput = screen.getByPlaceholderText('1-5');
    fireEvent.change(textarea, { target: { value: 'Rated note' } });
    fireEvent.change(ratingInput, { target: { value: '3' } });
    fireEvent.click(screen.getByText('Add note'));

    await waitFor(() => {
      const postCalls = apiFetchMock.mock.calls.filter(
        (c: any[]) => c[2]?.method === 'POST'
      );
      expect(postCalls.length).toBe(1);
      const body = JSON.parse(postCalls[0][2].body);
      expect(body.rating).toBe(3);
      expect(body.body).toBe('Rated note');
    });
  });

  it('submits without rating when rating input is empty', async () => {
    render(<UserNotesWidget {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Admin User')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Add a note...');
    fireEvent.change(textarea, { target: { value: 'No rating' } });
    fireEvent.click(screen.getByText('Add note'));

    await waitFor(() => {
      const postCalls = apiFetchMock.mock.calls.filter(
        (c: any[]) => c[2]?.method === 'POST'
      );
      expect(postCalls.length).toBe(1);
      const body = JSON.parse(postCalls[0][2].body);
      expect(body.rating).toBeUndefined();
    });
  });

  // ─── userId change → refetch ───────────────────────

  it('refetches notes when userId changes', async () => {
    const user42Notes = [
      { id: 1, body: 'Note for user 42', rating: null, author_name: 'Admin', author_id: 10, created_at: new Date().toISOString(), can_delete: true },
    ];
    const user99Notes = [
      { id: 2, body: 'Note for user 99', rating: null, author_name: 'Admin', author_id: 10, created_at: new Date().toISOString(), can_delete: true },
    ];

    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/users/42/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(user42Notes) });
      }
      if (url.includes('/users/99/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(user99Notes) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });

    const { rerender } = render(<UserNotesWidget userId={42} csrfToken="tok" />);

    await waitFor(() => {
      expect(screen.getByText('Note for user 42')).toBeInTheDocument();
    });

    // Switch to a different user
    rerender(<UserNotesWidget userId={99} csrfToken="tok" />);

    await waitFor(() => {
      expect(screen.getByText('Note for user 99')).toBeInTheDocument();
    });

    // Old notes gone
    expect(screen.queryByText('Note for user 42')).not.toBeInTheDocument();
  });
});
