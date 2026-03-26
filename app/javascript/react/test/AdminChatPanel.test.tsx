import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

// ─── Helpers ──────────────────────────────────────────────────

function mockFetch(responses: Array<{ ok: boolean; json?: () => Promise<unknown>; body?: ReadableStream | null }>) {
  let callIndex = 0;
  return vi.fn(() => {
    const response = responses[callIndex] || responses[responses.length - 1];
    callIndex++;
    return Promise.resolve({
      ok: response.ok,
      json: response.json || (() => Promise.resolve({})),
      body: response.body || null,
    });
  });
}

function makeSSEStream(events: string[]): ReadableStream {
  return new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const event of events) {
        controller.enqueue(encoder.encode(event));
      }
      controller.close();
    },
  });
}

// ─── jsdom polyfills ──────────────────────────────────────────

// scrollIntoView is not implemented in jsdom
Element.prototype.scrollIntoView = vi.fn();

// ─── localStorage mock ────────────────────────────────────────

const localStorageStore: Record<string, string> = {};
const localStorageMock = {
  getItem: vi.fn((key: string) => localStorageStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { localStorageStore[key] = value; }),
  removeItem: vi.fn((key: string) => { delete localStorageStore[key]; }),
  clear: vi.fn(() => { Object.keys(localStorageStore).forEach((k) => delete localStorageStore[k]); }),
  get length() { return Object.keys(localStorageStore).length; },
  key: vi.fn((i: number) => Object.keys(localStorageStore)[i] ?? null),
};

// ─── Setup ────────────────────────────────────────────────────

let AdminChatPanel: React.ComponentType<{ csrfToken: string; userInitial: string; userId: string }>;

beforeEach(async () => {
  // Install localStorage mock
  Object.defineProperty(window, 'localStorage', { value: localStorageMock, writable: true, configurable: true });
  localStorageMock.clear();
  vi.clearAllMocks();

  // Reset DOM state
  document.body.classList.remove('admin-chat-open');
  document.querySelectorAll('#adminChatPanel').forEach((el) => el.remove());

  // Create the panel container div that the component expects
  const panelDiv = document.createElement('div');
  panelDiv.id = 'adminChatPanel';
  document.body.appendChild(panelDiv);

  // Import the module fresh
  vi.resetModules();
  const mod = await import('../AdminChatPanel');
  AdminChatPanel = mod.AdminChatPanel;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll('#adminChatPanel').forEach((el) => el.remove());
});

// ─── Mount: No localStorage → no eager creation ────────────

describe('AdminChatPanel mount', () => {
  it('does not eagerly create a conversation when localStorage is empty', async () => {
    const fetchMock = mockFetch([]);
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    // Should render without making any fetch calls
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Ask anything...')).toBeTruthy();
    });

    // No conversation creation on mount
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates a conversation lazily on first message send', async () => {
    const sseStream = makeSSEStream([
      'event: chunk\ndata: {"content":"Hi"}\n\n',
      'event: done\ndata: {"id":42}\n\n',
      'event: html_ready\ndata: {"id":42,"html":"<p>Hi</p>"}\n\n',
    ]);

    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        // Lazy creation: POST /chat/conversations.json
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ conversation: { id: 42 } }),
          body: null,
        });
      }
      if (callCount === 2) {
        // POST message/stream
        return Promise.resolve({ ok: true, body: sseStream });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ messages: [] }),
        body: null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    // Type and send a message
    const textarea = screen.getByPlaceholderText('Ask anything...');
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    // Should create conversation then stream
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations.json', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-CSRF-Token': 'test-token' }),
      }));
    });

    await waitFor(() => {
      expect(localStorage.getItem('admin-chat-panel-conversation-id-7')).toBe('42');
    });
  });

  it('fetches existing conversation from localStorage', async () => {
    localStorage.setItem('admin-chat-panel-conversation-id-7', '99');

    const fetchMock = mockFetch([
      // GET /chat/conversations/99.json → existing conversation with messages
      {
        ok: true,
        json: () => Promise.resolve({
          messages: [
            { id: 1, role: 'user', content: 'Hello', created_at: '2025-01-01T00:00:00Z' },
            { id: 2, role: 'assistant', content: '<p>Hi there!</p>', created_at: '2025-01-01T00:00:01Z' },
          ],
        }),
      },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations/99.json', expect.objectContaining({
        headers: { Accept: 'application/json' },
      }));
    });
  });

  it('handles stale conversation ID (404) by clearing localStorage', async () => {
    localStorage.setItem('admin-chat-panel-conversation-id-7', '999');

    const fetchMock = mockFetch([
      // GET /chat/conversations/999.json → 404
      { ok: false },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    // Tries to fetch the stale conversation
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations/999.json', expect.anything());
    });

    // localStorage cleared (stale ID removed)
    await waitFor(() => {
      expect(localStorage.getItem('admin-chat-panel-conversation-id-7')).toBeNull();
    });

    // No eager creation — only 1 fetch call (the GET)
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ─── New Chat button ────────────────────────────────────────

describe('New Chat button', () => {
  it('creates a new conversation and clears messages', async () => {
    // Pre-seed a conversation so the panel loads with one
    localStorage.setItem('admin-chat-panel-conversation-id-7', '10');

    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        // Initial: GET /chat/conversations/10.json
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            messages: [{ id: 1, role: 'user', content: 'old msg', created_at: '2025-01-01T00:00:00Z' }],
          }),
          body: null,
        });
      }
      // New Chat: POST /chat/conversations.json
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ conversation: { id: 20 } }),
        body: null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    // Wait for initial load
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations/10.json', expect.anything());
    });

    // Click "New" button
    const newBtn = screen.getByTitle('New Chat');
    await act(async () => {
      fireEvent.click(newBtn);
    });

    // Should create a new conversation
    await waitFor(() => {
      expect(localStorage.getItem('admin-chat-panel-conversation-id-7')).toBe('20');
    });
  });
});

// ─── Send message ───────────────────────────────────────────

describe('Send message', () => {
  it('sends message and handles SSE stream', async () => {
    // Pre-seed a conversation
    localStorage.setItem('admin-chat-panel-conversation-id-7', '5');

    const sseStream = makeSSEStream([
      'event: chunk\ndata: {"content":"Hello "}\n\n',
      'event: chunk\ndata: {"content":"world!"}\n\n',
      'event: done\ndata: {"id":2}\n\n',
      'event: html_ready\ndata: {"id":2,"html":"<p>Hello world!</p>"}\n\n',
    ]);

    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        // GET /chat/conversations/5.json
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ messages: [] }),
          body: null,
        });
      }
      if (callCount === 2) {
        // POST message/stream
        return Promise.resolve({
          ok: true,
          body: sseStream,
        });
      }
      // GET conversation (after done event)
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          messages: [
            { id: 1, role: 'user', content: 'test', created_at: '2025-01-01T00:00:00Z' },
            { id: 2, role: 'assistant', content: '<p>Hello world!</p>', created_at: '2025-01-01T00:00:01Z' },
          ],
        }),
        body: null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    // Wait for initial load
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations/5.json', expect.anything());
    });

    // Type and send a message
    const textarea = screen.getByPlaceholderText('Ask anything...');
    fireEvent.change(textarea, { target: { value: 'test' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    // Verify the stream request was made
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/chat/conversations/5/messages/stream',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });
});

// ─── Error handling ─────────────────────────────────────────

describe('Error handling', () => {
  it('shows error when SSE stream fails', async () => {
    // Pre-seed a conversation
    localStorage.setItem('admin-chat-panel-conversation-id-7', '5');

    const failingStream = new ReadableStream({
      start(controller) {
        controller.error(new Error('Network error'));
      },
    });

    let callCount = 0;
    const fetchMock = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        // GET /chat/conversations/5.json
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ messages: [] }),
          body: null,
        });
      }
      return Promise.resolve({
        ok: true,
        body: failingStream,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<AdminChatPanel csrfToken="test-token" userInitial="G" userId="7" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/chat/conversations/5.json', expect.anything());
    });

    const textarea = screen.getByPlaceholderText('Ask anything...');
    fireEvent.change(textarea, { target: { value: 'test' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    // Should show error message
    await waitFor(() => {
      expect(screen.getByText('Connection lost. Response may be incomplete.')).toBeTruthy();
    });
  });
});
