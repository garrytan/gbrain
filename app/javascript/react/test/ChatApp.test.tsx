import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

// ─── restyleBlocksOnAnswerStart Tests ──────────────────────────

describe('restyleBlocksOnAnswerStart', () => {
  let restyleBlocksOnAnswerStart: typeof import('../ChatApp').restyleBlocksOnAnswerStart;
  type StreamingBlock = import('../ChatApp').StreamingBlock;

  beforeEach(async () => {
    const mod = await import('../ChatApp');
    restyleBlocksOnAnswerStart = mod.restyleBlocksOnAnswerStart;
  });

  it('converts single thinking block to answer', () => {
    const blocks: StreamingBlock[] = [{ type: 'thinking', content: 'Let me think...' }];
    const result = restyleBlocksOnAnswerStart(blocks);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('answer');
    expect((result[0] as { content: string }).content).toBe('Let me think...');
  });

  it('only converts last thinking block after last tool', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'First thought' },
      { type: 'tool', tool: { name: 'search', displayName: 'Searching', status: 'done' } },
      { type: 'thinking', content: 'Based on results...' },
    ];
    const result = restyleBlocksOnAnswerStart(blocks);
    expect(result[0].type).toBe('thinking');
    expect(result[1].type).toBe('tool');
    expect(result[2].type).toBe('answer');
    expect((result[2] as { content: string }).content).toBe('Based on results...');
  });

  it('returns blocks unchanged when no thinking blocks exist', () => {
    const blocks: StreamingBlock[] = [
      { type: 'tool', tool: { name: 'search', displayName: 'Searching', status: 'done' } },
    ];
    const result = restyleBlocksOnAnswerStart(blocks);
    expect(result).toEqual(blocks);
  });

  it('returns empty array unchanged', () => {
    const result = restyleBlocksOnAnswerStart([]);
    expect(result).toEqual([]);
  });

  it('does not restyle thinking before a tool (last block is tool)', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'Reasoning...' },
      { type: 'tool', tool: { name: 'search', displayName: 'Searching', status: 'running' } },
    ];
    const result = restyleBlocksOnAnswerStart(blocks);
    expect(result[0].type).toBe('thinking');
    expect(result[1].type).toBe('tool');
  });
});

// ─── Streaming Reducer Tests ─────────────────────────────────

describe('streamingReducer', () => {
  let streamingReducer: typeof import('../ChatApp').streamingReducer;
  let INITIAL_STREAMING_STATE: typeof import('../ChatApp').INITIAL_STREAMING_STATE;
  type StreamingState = import('../ChatApp').StreamingState;
  type StreamingAction = import('../ChatApp').StreamingAction;

  beforeEach(async () => {
    const mod = await import('../ChatApp');
    streamingReducer = mod.streamingReducer;
    INITIAL_STREAMING_STATE = mod.INITIAL_STREAMING_STATE;
  });

  it('STREAM_START resets state and sets isStreaming', () => {
    const dirty: StreamingState = {
      isStreaming: false,
      blocks: [{ type: 'thinking', content: 'old' }],
      mode: 'answer',
      doneHtml: '<p>old</p>',
      error: 'old error',
    };
    const result = streamingReducer(dirty, { type: 'STREAM_START' });
    expect(result.isStreaming).toBe(true);
    expect(result.blocks).toEqual([]);
    expect(result.mode).toBe('thinking');
    expect(result.doneHtml).toBeNull();
    expect(result.error).toBeNull();
  });

  it('CHUNK appends to last block of same mode', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'thinking', content: 'Hello' }],
    };
    const result = streamingReducer(state, { type: 'CHUNK', content: ' world' });
    expect(result.blocks).toHaveLength(1);
    expect((result.blocks[0] as { content: string }).content).toBe('Hello world');
  });

  it('CHUNK creates new block when no matching block exists', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'CHUNK', content: 'First' });
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].type).toBe('thinking');
    expect((result.blocks[0] as { content: string }).content).toBe('First');
  });

  it('consecutive CHUNKs accumulate into one block', () => {
    let state: StreamingState = streamingReducer(INITIAL_STREAMING_STATE, { type: 'STREAM_START' });
    state = streamingReducer(state, { type: 'CHUNK', content: 'a' });
    state = streamingReducer(state, { type: 'CHUNK', content: 'b' });
    state = streamingReducer(state, { type: 'CHUNK', content: 'c' });
    expect(state.blocks).toHaveLength(1);
    expect((state.blocks[0] as { content: string }).content).toBe('abc');
  });

  it('CHUNK after ANSWER_START creates answer-type block', () => {
    let state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'thinking', content: 'Reasoning...' }],
    };
    state = streamingReducer(state, { type: 'ANSWER_START' });
    state = streamingReducer(state, { type: 'CHUNK', content: 'The answer is' });
    // answer_start restyles last thinking → answer, then CHUNK appends to it
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0].type).toBe('answer');
    expect((state.blocks[0] as { content: string }).content).toBe('Reasoning...The answer is');
  });

  it('ANSWER_START restyles blocks and sets mode to answer', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'thinking', content: 'Let me think...' }],
    };
    const result = streamingReducer(state, { type: 'ANSWER_START' });
    expect(result.mode).toBe('answer');
    expect(result.blocks[0].type).toBe('answer');
    expect((result.blocks[0] as { content: string }).content).toBe('Let me think...');
  });

  it('THINKING_START adds model_thinking block', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'THINKING_START' });
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].type).toBe('model_thinking');
    expect((result.blocks[0] as { content: string }).content).toBe('');
  });

  it('THINKING_CHUNK appends to last model_thinking block', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'model_thinking', content: 'First ' }],
    };
    const result = streamingReducer(state, { type: 'THINKING_CHUNK', content: 'part' });
    expect(result.blocks).toHaveLength(1);
    expect((result.blocks[0] as { content: string }).content).toBe('First part');
  });

  it('THINKING_CHUNK creates new block when last block is not model_thinking', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'thinking', content: 'reasoning text' }],
    };
    const result = streamingReducer(state, { type: 'THINKING_CHUNK', content: 'deep thought' });
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks[1].type).toBe('model_thinking');
    expect((result.blocks[1] as { content: string }).content).toBe('deep thought');
  });

  it('THINKING_BLOCK_END returns state unchanged', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'THINKING_BLOCK_END' });
    expect(result).toBe(state);
  });

  it('REASONING_END returns state unchanged', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'REASONING_END' });
    expect(result).toBe(state);
  });

  it('TOOL_START adds running tool block', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'TOOL_START', name: 'search', displayName: 'Searching' });
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].type).toBe('tool');
    const tool = (result.blocks[0] as { tool: { name: string; status: string } }).tool;
    expect(tool.name).toBe('search');
    expect(tool.status).toBe('running');
  });

  it('TOOL_RESULT marks matching tool as done', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'tool', tool: { name: 'search', displayName: 'Searching', status: 'running' } }],
    };
    const result = streamingReducer(state, { type: 'TOOL_RESULT', name: 'search', summary: 'Found 5', durationMs: 120 });
    const tool = (result.blocks[0] as { tool: { status: string; summary: string; durationMs: number } }).tool;
    expect(tool.status).toBe('done');
    expect(tool.summary).toBe('Found 5');
    expect(tool.durationMs).toBe(120);
  });

  it('TOOL_RESULT with no matching tool returns blocks unchanged', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [{ type: 'thinking', content: 'hello' }],
    };
    const result = streamingReducer(state, { type: 'TOOL_RESULT', name: 'unknown' });
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].type).toBe('thinking');
  });

  it('TOOL_PROGRESS updates running tool query with progress message', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [
        { type: 'tool', tool: { name: 'run_fact_check', displayName: 'Run fact check', status: 'running' } },
      ],
    };
    const result = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Extracting claims...' });
    expect(result.blocks).toHaveLength(1);
    const tool = (result.blocks[0] as { type: 'tool'; tool: { query?: string } }).tool;
    expect(tool.query).toBe('Extracting claims...');
  });

  it('TOOL_PROGRESS updates message on subsequent calls', () => {
    let state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [
        { type: 'tool', tool: { name: 'run_fact_check', displayName: 'Run fact check', status: 'running' } },
      ],
    };
    state = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Extracting claims...' });
    state = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Found 11 claims' });
    state = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Searching evidence...' });
    const tool = (state.blocks[0] as { type: 'tool'; tool: { query?: string } }).tool;
    expect(tool.query).toBe('Searching evidence...');
  });

  it('TOOL_PROGRESS ignores non-matching tool name', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [
        { type: 'tool', tool: { name: 'search_knowledge', displayName: 'Search', status: 'running' } },
      ],
    };
    const result = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Extracting...' });
    const tool = (result.blocks[0] as { type: 'tool'; tool: { query?: string } }).tool;
    expect(tool.query).toBeUndefined();
  });

  it('TOOL_PROGRESS ignores already-done tools', () => {
    const state: StreamingState = {
      ...INITIAL_STREAMING_STATE,
      isStreaming: true,
      blocks: [
        { type: 'tool', tool: { name: 'run_fact_check', displayName: 'Run fact check', status: 'done', summary: 'Complete' } },
      ],
    };
    const result = streamingReducer(state, { type: 'TOOL_PROGRESS', name: 'run_fact_check', message: 'Late progress' });
    const tool = (result.blocks[0] as { type: 'tool'; tool: { query?: string; summary?: string } }).tool;
    expect(tool.summary).toBe('Complete');
    expect(tool.query).toBeUndefined();
  });

  it('DONE stores html', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'DONE', html: '<p>Response</p>' });
    expect(result.doneHtml).toBe('<p>Response</p>');
  });

  it('DONE with no html sets doneHtml to null', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'DONE' });
    expect(result.doneHtml).toBeNull();
  });

  it('DONE_FETCHED clears doneHtml', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, doneHtml: '<p>html</p>' };
    const result = streamingReducer(state, { type: 'DONE_FETCHED' });
    expect(result.doneHtml).toBeNull();
  });

  it('ERROR sets error message', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'ERROR', message: 'Something broke' });
    expect(result.error).toBe('Something broke');
  });

  it('STREAM_END sets isStreaming false', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'STREAM_END' });
    expect(result.isStreaming).toBe(false);
  });

  it('RESET returns initial state', () => {
    const dirty: StreamingState = {
      isStreaming: true,
      blocks: [{ type: 'answer', content: 'stuff' }],
      mode: 'answer',
      doneHtml: '<p>done</p>',
      error: 'err',
    };
    const result = streamingReducer(dirty, { type: 'RESET' });
    expect(result).toEqual(INITIAL_STREAMING_STATE);
  });

  it('full SSE sequence produces correct final state', () => {
    let s: StreamingState = streamingReducer(INITIAL_STREAMING_STATE, { type: 'STREAM_START' });
    expect(s.isStreaming).toBe(true);

    // Model thinking phase (real Claude thinking tokens)
    s = streamingReducer(s, { type: 'THINKING_START' });
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0].type).toBe('model_thinking');

    s = streamingReducer(s, { type: 'THINKING_CHUNK', content: 'Deep reasoning...' });
    expect((s.blocks[0] as { content: string }).content).toBe('Deep reasoning...');

    s = streamingReducer(s, { type: 'THINKING_BLOCK_END' });

    // Reasoning phase (pre-tool text from assistant)
    s = streamingReducer(s, { type: 'CHUNK', content: 'Let me search' });
    expect(s.blocks).toHaveLength(2);
    expect(s.blocks[1].type).toBe('thinking');

    s = streamingReducer(s, { type: 'REASONING_END' });

    // Tool use
    s = streamingReducer(s, { type: 'TOOL_START', name: 'search', displayName: 'Searching' });
    expect(s.blocks).toHaveLength(3);

    s = streamingReducer(s, { type: 'TOOL_RESULT', name: 'search', summary: 'Done', durationMs: 50 });
    const tool = (s.blocks[2] as { tool: { status: string } }).tool;
    expect(tool.status).toBe('done');

    // Answer phase
    s = streamingReducer(s, { type: 'ANSWER_START' });
    expect(s.mode).toBe('answer');

    s = streamingReducer(s, { type: 'CHUNK', content: 'The answer' });
    // model_thinking + tool + new answer block (thinking block got restyled to answer, then new chunk)
    const answerBlocks = s.blocks.filter(b => b.type === 'answer');
    expect(answerBlocks.length).toBeGreaterThanOrEqual(1);

    // Done
    s = streamingReducer(s, { type: 'DONE', html: '<p>rendered</p>' });
    expect(s.doneHtml).toBe('<p>rendered</p>');

    s = streamingReducer(s, { type: 'DONE_FETCHED' });
    expect(s.doneHtml).toBeNull();

    s = streamingReducer(s, { type: 'STREAM_END' });
    expect(s.isStreaming).toBe(false);
  });
});

// ─── SSE Parser Tests ─────────────────────────────────────────

describe('parseSSEChunk', () => {
  let parseSSEChunk: typeof import('../ChatApp').parseSSEChunkExported;

  beforeEach(async () => {
    const mod = await import('../ChatApp');
    parseSSEChunk = mod.parseSSEChunkExported;
  });

  it('parses a complete event', () => {
    const input = 'event: chunk\ndata: {"content":"hello"}\n\n';
    const result = parseSSEChunk(input);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toEqual({ event: 'chunk', data: { content: 'hello' } });
    expect(result.buffer).toBe('');
  });

  it('handles multiple events in one chunk', () => {
    const input = 'event: chunk\ndata: {"content":"a"}\n\nevent: chunk\ndata: {"content":"b"}\n\n';
    const result = parseSSEChunk(input);
    expect(result.events).toHaveLength(2);
    expect(result.events[0].data).toEqual({ content: 'a' });
    expect(result.events[1].data).toEqual({ content: 'b' });
  });

  it('handles partial chunks across calls', () => {
    const r1 = parseSSEChunk('event: chu');
    expect(r1.events).toHaveLength(0);
    expect(r1.buffer).toBe('event: chu');

    const r2 = parseSSEChunk('nk\ndata: {"content":"x"}\n\n', r1.buffer, r1.eventType);
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0]).toEqual({ event: 'chunk', data: { content: 'x' } });
  });

  it('skips malformed JSON', () => {
    const input = 'event: chunk\ndata: {bad json}\n\n';
    const result = parseSSEChunk(input);
    expect(result.events).toHaveLength(0);
  });

  it('handles different event types', () => {
    const input = [
      'event: tool_start\ndata: {"name":"search_knowledge","display_name":"Searching"}\n\n',
      'event: tool_result\ndata: {"name":"search_knowledge","summary":"Found 3 sources","duration_ms":150}\n\n',
      'event: done\ndata: {"id":42,"html":"<div>final</div>"}\n\n',
    ].join('');
    const result = parseSSEChunk(input);
    expect(result.events).toHaveLength(3);
    expect(result.events[0].event).toBe('tool_start');
    expect(result.events[1].event).toBe('tool_result');
    expect(result.events[2].event).toBe('done');
  });

  it('handles error event', () => {
    const input = 'event: error\ndata: {"message":"Something went wrong"}\n\n';
    const result = parseSSEChunk(input);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toEqual({ event: 'error', data: { message: 'Something went wrong' } });
  });
});

// ─── ChatApp Component Tests ──────────────────────────────────

describe('ChatApp', () => {
  const defaultProps = {
    conversations: [
      { id: 1, title: 'First chat', updated_at: '2026-01-01T00:00:00Z', message_count: 2 },
      { id: 2, title: 'Second chat', updated_at: '2026-01-02T00:00:00Z', message_count: 0 },
    ],
    currentConversationId: 1,
    messages: [
      { id: 10, role: 'user' as const, content: 'Hello', created_at: '2026-01-01T00:00:00Z' },
      { id: 11, role: 'assistant' as const, content: 'Hi there!', created_at: '2026-01-01T00:00:01Z' },
    ],
    csrfToken: 'test-token',
    userInitial: 'G',
    isAdmin: false,
    needsGreeting: false,
  };

  beforeEach(() => {
    vi.mocked(fetch).mockReset();
    // Mock window.history.pushState
    vi.spyOn(window.history, 'pushState').mockImplementation(() => {});
    // Mock scrollIntoView
    Element.prototype.scrollIntoView = vi.fn();
  });

  describe('Message rendering', () => {
    it('renders user messages', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      expect(screen.getByText('Hello')).toBeInTheDocument();
    });

    it('renders assistant messages', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      expect(screen.getByText('Hi there!')).toBeInTheDocument();
    });

    it('renders conversation title in header', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      // "First chat" appears in both header and sidebar
      expect(screen.getAllByText('First chat').length).toBeGreaterThanOrEqual(1);
    });

    it('renders sidebar conversations', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      // First chat appears twice (header + sidebar), second chat appears once
      expect(screen.getAllByText('First chat').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Second chat')).toBeInTheDocument();
    });
  });

  describe('Message input', () => {
    it('renders input with placeholder', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      expect(screen.getByPlaceholderText('Ask anything...')).toBeInTheDocument();
    });

    it('renders send button', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      expect(screen.getByTitle('Send')).toBeInTheDocument();
    });

    it('disables send button when input is empty', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      const button = screen.getByTitle('Send');
      expect(button).toBeDisabled();
    });
  });

  describe('Sending a message', () => {
    it('shows user message optimistically on send', async () => {
      // Mock the SSE stream response
      const mockReader = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(
              'event: chunk\ndata: {"content":"Response"}\n\nevent: done\ndata: {"id":99}\n\nevent: html_ready\ndata: {"id":99,"html":"<div>Response</div>"}\n\n'
            ),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        body: { getReader: () => mockReader },
      } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test message' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // User message should appear immediately
      expect(screen.getByText('Test message')).toBeInTheDocument();
    });

    it('disables input while streaming', async () => {
      // Create a reader that takes time
      let resolveRead: ((value: { done: boolean; value?: Uint8Array }) => void) | null = null;
      const mockReader = {
        read: vi.fn().mockReturnValue(
          new Promise((resolve) => { resolveRead = resolve; })
        ),
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        body: { getReader: () => mockReader },
      } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Input should be disabled during streaming
      expect(input).toBeDisabled();

      // Complete the stream
      await act(async () => {
        resolveRead?.({ done: true, value: undefined });
      });
    });
  });

  describe('Conversation switching', () => {
    it('fetches messages when switching conversations', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          conversation: { id: 2, title: 'Second chat', message_count: 1 },
          messages: [
            { id: 20, role: 'user', content: 'Other convo', created_at: '2026-01-02T00:00:00Z' },
          ],
          needs_greeting: false,
        }),
      } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // Click second conversation
      await act(async () => {
        fireEvent.click(screen.getByText('Second chat'));
      });

      // Should have fetched the conversation data
      expect(fetch).toHaveBeenCalledWith(
        '/chat/conversations/2.json',
        expect.objectContaining({ headers: { 'Accept': 'application/json' } })
      );
    });
  });

  describe('New conversation', () => {
    it('creates a new conversation via API', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          conversation: { id: 3, title: 'New conversation', updated_at: new Date().toISOString(), message_count: 0 },
          messages: [],
          needs_greeting: false,
        }),
      } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // Click "New chat" button in header (the pen icon)
      const newChatButtons = screen.getAllByTitle('New chat');
      await act(async () => {
        fireEvent.click(newChatButtons[0]);
      });

      expect(fetch).toHaveBeenCalledWith(
        '/chat/conversations',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-CSRF-Token': 'test-token' }),
        })
      );
    });
  });

  describe('Error handling', () => {
    it('shows error message on stream failure', async () => {
      vi.mocked(fetch).mockRejectedValueOnce(new Error('Network error'));

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      await waitFor(() => {
        expect(screen.getByText('Connection lost. Response may be incomplete.')).toBeInTheDocument();
      });
    });

    it('shows SSE error event message', async () => {
      const mockReader = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(
              'event: error\ndata: {"message":"Server error occurred"}\n\n'
            ),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        body: { getReader: () => mockReader },
      } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      await waitFor(() => {
        expect(screen.getByText('Server error occurred')).toBeInTheDocument();
      });
    });
  });

  describe('Streaming with tool calls', () => {
    it('renders tool cards during streaming', async () => {
      const sseEvents = [
        'event: chunk\ndata: {"content":"Let me search..."}\n\n',
        'event: tool_start\ndata: {"name":"search_knowledge","display_name":"Searching knowledge base"}\n\n',
        'event: tool_result\ndata: {"name":"search_knowledge","summary":"Found 3 sources","duration_ms":250}\n\n',
        'event: chunk\ndata: {"content":" Here is what I found."}\n\n',
        'event: done\ndata: {"id":99}\n\n',
        'event: html_ready\ndata: {"id":99,"html":"<div class=\\"chat-message\\">Let me search... Here is what I found.</div>"}\n\n',
      ].join('');

      const mockReader = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(sseEvents),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      // First call is the stream, second is conversation refresh (must include the assistant message)
      const refreshedMessages = [
        ...defaultProps.messages,
        { id: 50, role: 'user', content: 'Search for stuff', created_at: '2026-01-01T00:01:00Z' },
        { id: 99, role: 'assistant', content: 'Let me search... Here is what I found.', created_at: '2026-01-01T00:01:01Z', html: '<div class="chat-message">Let me search... Here is what I found.</div>' },
      ];

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          body: { getReader: () => mockReader },
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({
            conversation: { id: 1, title: 'First chat', message_count: 4 },
            messages: refreshedMessages,
          }),
        } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Search for stuff' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Wait for stream to complete — messages refreshed from server with html
      await waitFor(() => {
        expect(screen.getByText('Let me search... Here is what I found.')).toBeInTheDocument();
      });
    });
  });

  describe('Stream done persists assistant message', () => {
    it('previous response survives when sending a second message', async () => {
      // First stream: user asks, assistant responds
      const sseEvents1 = [
        'event: chunk\ndata: {"content":"First response"}\n\n',
        'event: done\ndata: {"id":99}\n\n',
        'event: html_ready\ndata: {"id":99,"html":"<div class=\\"chat-message\\">First response</div>"}\n\n',
      ].join('');

      const mockReader1 = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(sseEvents1),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      const messagesAfterFirst = [
        ...defaultProps.messages,
        { id: 50, role: 'user', content: 'Q1', created_at: '2026-01-01T00:01:00Z' },
        { id: 99, role: 'assistant', content: 'First response', created_at: '2026-01-01T00:01:01Z', html: '<div class="chat-message">First response</div>' },
      ];

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          body: { getReader: () => mockReader1 },
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({
            conversation: { id: 1, title: 'First chat', message_count: 4 },
            messages: messagesAfterFirst,
          }),
        } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // Send first message
      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Q1' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Wait for stream to complete
      await waitFor(() => {
        expect(screen.getByPlaceholderText('Ask anything...')).not.toBeDisabled();
      });

      // First response should be visible
      expect(screen.getByText('First response')).toBeInTheDocument();

      // Now send second message — set up second stream mock
      const sseEvents2 = [
        'event: chunk\ndata: {"content":"Second response"}\n\n',
        'event: done\ndata: {"id":101}\n\n',
        'event: html_ready\ndata: {"id":101,"html":"<div class=\\"chat-message\\">Second response</div>"}\n\n',
      ].join('');

      const mockReader2 = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(sseEvents2),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      const messagesAfterSecond = [
        ...messagesAfterFirst,
        { id: 100, role: 'user', content: 'Q2', created_at: '2026-01-01T00:02:00Z' },
        { id: 101, role: 'assistant', content: 'Second response', created_at: '2026-01-01T00:02:01Z', html: '<div class="chat-message">Second response</div>' },
      ];

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          body: { getReader: () => mockReader2 },
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({
            conversation: { id: 1, title: 'First chat', message_count: 6 },
            messages: messagesAfterSecond,
          }),
        } as unknown as Response);

      await act(async () => {
        fireEvent.change(input, { target: { value: 'Q2' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Wait for second stream to complete
      await waitFor(() => {
        expect(screen.getByPlaceholderText('Ask anything...')).not.toBeDisabled();
      });

      // CRITICAL: First response must still be visible after second message
      expect(screen.getByText('First response')).toBeInTheDocument();
      expect(screen.getByText('Second response')).toBeInTheDocument();
    });
  });

  describe('Greeting on initial load', () => {
    it('fetches and displays greeting for non-admin member with empty conversation', async () => {
      const greetingMessage = {
        id: 100,
        role: 'assistant' as const,
        content: 'Welcome to Garry\'s List! What\'s your address?',
        created_at: '2026-01-01T00:00:01Z',
        html: '<div class="chat-message">Welcome to Garry\'s List! What\'s your address?</div>',
      };

      // First call: POST greeting → 201 Created
      // Second call: GET conversation.json → returns greeting message
      vi.mocked(fetch)
        .mockResolvedValueOnce({ ok: true, status: 201 } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({
            conversation: { id: 1, title: 'New conversation', message_count: 1 },
            messages: [greetingMessage],
          }),
        } as unknown as Response);

      const { ChatApp } = await import('../ChatApp');
      render(
        <ChatApp
          {...defaultProps}
          messages={[]}
          needsGreeting={true}
          isAdmin={false}
        />
      );

      // Greeting should appear after fetch completes
      await waitFor(() => {
        expect(screen.getByText(/Welcome to Garry's List/)).toBeInTheDocument();
      });

      // Verify the correct endpoints were called
      expect(fetch).toHaveBeenCalledWith(
        '/chat/conversations/1/messages/greeting',
        expect.objectContaining({ method: 'POST' })
      );
      expect(fetch).toHaveBeenCalledWith(
        '/chat/conversations/1.json',
        expect.objectContaining({ headers: { 'Accept': 'application/json' } })
      );
    });

    it('does not fetch greeting for admin users', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(
        <ChatApp
          {...defaultProps}
          messages={[]}
          needsGreeting={false}
          isAdmin={true}
        />
      );

      // No fetch should be made for greeting
      expect(fetch).not.toHaveBeenCalled();
    });

    it('does not fetch greeting when conversation already has messages', async () => {
      const { ChatApp } = await import('../ChatApp');
      render(
        <ChatApp
          {...defaultProps}
          needsGreeting={false}
        />
      );

      // No fetch should be made — messages already exist
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('XSS sanitization', () => {
    it('strips script tags from markdown content', async () => {
      const xssMessage = {
        id: 11,
        role: 'assistant' as const,
        content: 'Hello <script>alert("xss")</script> world',
        created_at: '2026-01-01T00:00:01Z',
        // No html property — forces client-side markdown rendering
      };

      const { ChatApp } = await import('../ChatApp');
      const { container } = render(
        <ChatApp {...defaultProps} messages={[xssMessage]} />
      );

      // Content should be rendered but script tag must be stripped
      expect(screen.getByText(/Hello/)).toBeInTheDocument();
      expect(container.querySelector('script')).toBeNull();
    });
  });

  describe('Streaming embed processing', () => {
    it('converts {{tweet:URL}} to twitter blockquote during streaming', async () => {
      const msgWithEmbed = {
        id: 11,
        role: 'assistant' as const,
        content: 'Check this out: {{tweet:https://x.com/user/status/123456}}',
        created_at: '2026-01-01T00:00:01Z',
      };

      const { ChatApp } = await import('../ChatApp');
      const { container } = render(
        <ChatApp {...defaultProps} messages={[msgWithEmbed]} />
      );

      // Should render a twitter blockquote, not raw {{tweet:...}} text
      expect(container.querySelector('blockquote.twitter-tweet')).not.toBeNull();
      expect(container.textContent).not.toContain('{{tweet:');
    });

    it('converts {{card:URL}} to link during streaming', async () => {
      const msgWithCard = {
        id: 11,
        role: 'assistant' as const,
        content: 'Read this: {{card:https://example.com/article}}',
        created_at: '2026-01-01T00:00:01Z',
      };

      const { ChatApp } = await import('../ChatApp');
      const { container } = render(
        <ChatApp {...defaultProps} messages={[msgWithCard]} />
      );

      expect(container.textContent).not.toContain('{{card:');
      const link = container.querySelector('a[href="https://example.com/article"]');
      expect(link).not.toBeNull();
    });

    it('converts {{card:URL|Title}} to titled link during streaming', async () => {
      const msgWithCard = {
        id: 12,
        role: 'assistant' as const,
        content: 'Read this: {{card:https://nytimes.com/article|Real Article Title}}',
        created_at: '2026-01-01T00:00:01Z',
      };

      const { ChatApp } = await import('../ChatApp');
      const { container } = render(
        <ChatApp {...defaultProps} messages={[msgWithCard]} />
      );

      expect(container.textContent).not.toContain('{{card:');
      expect(container.textContent).toContain('Real Article Title');
      const link = container.querySelector('a[href="https://nytimes.com/article"]');
      expect(link).not.toBeNull();
    });
  });

  describe('Delete conversation', () => {
    it('calls delete API and switches to next conversation', async () => {
      vi.mocked(fetch)
        // Delete call
        .mockResolvedValueOnce({ ok: true } as Response)
        // Load next conversation
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({
            conversation: { id: 2, title: 'Second chat', message_count: 0 },
            messages: [],
            needs_greeting: false,
          }),
        } as unknown as Response);

      // Mock confirm
      vi.spyOn(window, 'confirm').mockReturnValue(true);

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // Click delete button in header
      const deleteButtons = screen.getAllByTitle('Delete conversation');
      await act(async () => {
        fireEvent.click(deleteButtons[0]);
      });

      expect(fetch).toHaveBeenCalledWith(
        '/chat/conversations/1',
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  describe('Scroll behavior', () => {
    it('scrolls to bottom on initial mount', async () => {
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // scrollIntoView should be called on mount (messages effect)
      expect(scrollSpy).toHaveBeenCalled();
    });

    it('does NOT scroll on every streaming chunk', async () => {
      // Set up a slow reader that sends chunks one at a time
      let chunkIndex = 0;
      const chunks = [
        'event: chunk\ndata: {"content":"First "}\n\n',
        'event: chunk\ndata: {"content":"second "}\n\n',
        'event: chunk\ndata: {"content":"third "}\n\n',
        'event: chunk\ndata: {"content":"fourth "}\n\n',
        'event: chunk\ndata: {"content":"fifth"}\n\n',
      ];

      const mockReader = {
        read: vi.fn().mockImplementation(() => {
          if (chunkIndex < chunks.length) {
            const value = new TextEncoder().encode(chunks[chunkIndex++]);
            return Promise.resolve({ done: false, value });
          }
          return Promise.resolve({ done: true, value: undefined });
        }),
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        body: { getReader: () => mockReader },
      } as unknown as Response);

      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);

      // Clear initial mount scroll calls
      scrollSpy.mockClear();

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Wait for stream to complete
      await waitFor(() => {
        expect(screen.getByPlaceholderText('Ask anything...')).not.toBeDisabled();
      });

      // Should NOT have scrolled once per chunk (5 chunks).
      // Should scroll at most a few times: once for optimistic user message (messages change),
      // once for stream completion (isStreaming true→false).
      // The key assertion: fewer calls than chunks sent.
      expect(scrollSpy.mock.calls.length).toBeLessThan(chunks.length);
    });

    it('scrolls once when streaming ends (isStreaming true→false)', async () => {
      const sseData = [
        'event: chunk\ndata: {"content":"Response"}\n\n',
        'event: done\ndata: {"id":99}\n\n',
        'event: html_ready\ndata: {"id":99,"html":"<div>Response</div>"}\n\n',
      ].join('');

      const mockReader = {
        read: vi.fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(sseData),
          })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        body: { getReader: () => mockReader },
      } as unknown as Response);

      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      scrollSpy.mockClear();

      const input = screen.getByPlaceholderText('Ask anything...');
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Test' } });
      });
      await act(async () => {
        fireEvent.click(screen.getByTitle('Send'));
      });

      // Wait for stream to complete
      await waitFor(() => {
        expect(screen.getByPlaceholderText('Ask anything...')).not.toBeDisabled();
      });

      // Should have scrolled (at least once for stream completion)
      expect(scrollSpy).toHaveBeenCalled();
    });

    it('scrolls when messages change via conversation switch', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          conversation: { id: 2, title: 'Second chat', message_count: 1 },
          messages: [
            { id: 20, role: 'user', content: 'Other convo', created_at: '2026-01-02T00:00:00Z' },
          ],
        }),
      } as unknown as Response);

      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;

      const { ChatApp } = await import('../ChatApp');
      render(<ChatApp {...defaultProps} />);
      scrollSpy.mockClear();

      // Switch conversation
      await act(async () => {
        fireEvent.click(screen.getByText('Second chat'));
      });

      await waitFor(() => {
        expect(screen.getByText('Other convo')).toBeInTheDocument();
      });

      // Should scroll after messages load
      expect(scrollSpy).toHaveBeenCalled();
    });
  });
});

// ─── StreamingMessage Component Tests ────────────────────────────

describe('StreamingMessage', () => {
  let StreamingMessage: typeof import('../ChatApp').StreamingMessage;
  type StreamingBlock = import('../ChatApp').StreamingBlock;

  beforeEach(async () => {
    const mod = await import('../ChatApp');
    StreamingMessage = mod.StreamingMessage;
  });

  it('renders thinking blocks inline with spinner when no answer exists', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'Let me search for that...' },
      { type: 'tool', tool: { name: 'search_knowledge', displayName: 'Searching knowledge base', status: 'done', durationMs: 250 } },
      { type: 'thinking', content: 'Now checking another source...' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="thinking" />);

    // Should show "Thinking..." label with spinner
    expect(screen.getByText('Thinking...')).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    // Should NOT have a <details> toggle
    expect(container.querySelector('details')).toBeNull();

    // Should show thinking text inline
    expect(screen.getByText(/Let me search for that/)).toBeInTheDocument();
    expect(screen.getByText(/Now checking another source/)).toBeInTheDocument();

    // Should show tool card
    expect(screen.getByText('Searching knowledge base')).toBeInTheDocument();
    expect(screen.getByText('250ms')).toBeInTheDocument();
  });

  it('collapses thinking into details toggle when answer exists', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'Let me search for that...' },
      { type: 'tool', tool: { name: 'search_knowledge', displayName: 'Searching knowledge base', status: 'done', durationMs: 321 } },
      { type: 'answer', content: 'Here is what I found about the topic.' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="answer" />);

    // Should NOT show "Thinking..." spinner
    expect(screen.queryByText('Thinking...')).toBeNull();

    // Should have a <details> toggle with "Show reasoning" summary
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(screen.getByText('Show reasoning')).toBeInTheDocument();

    // Thinking text should be inside the toggle
    // (details is collapsed by default, but content is in the DOM)
    expect(details!.textContent).toContain('Let me search for that');
    expect(details!.textContent).toContain('Searching knowledge base');
    expect(details!.textContent).toContain('321ms');

    // Answer should be visible outside the toggle
    expect(screen.getByText(/Here is what I found about the topic/)).toBeInTheDocument();
  });

  it('renders only answer text when there are no thinking blocks', () => {
    const blocks: StreamingBlock[] = [
      { type: 'answer', content: 'Direct answer without reasoning.' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="answer" />);

    // No toggle, no spinner
    expect(container.querySelector('details')).toBeNull();
    expect(screen.queryByText('Thinking...')).toBeNull();
    expect(screen.queryByText('Show reasoning')).toBeNull();

    // Answer should render
    expect(screen.getByText(/Direct answer without reasoning/)).toBeInTheDocument();
  });

  it('renders nothing visible for empty blocks', () => {
    const { container } = render(<StreamingMessage blocks={[]} mode="thinking" />);

    // No text content, no spinner, no toggle
    expect(container.querySelector('details')).toBeNull();
    expect(screen.queryByText('Thinking...')).toBeNull();
    expect(container.textContent?.trim()).toBe('');
  });

  it('renders mixed blocks with multiple thinking and tools inside toggle', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'First reasoning step...' },
      { type: 'tool', tool: { name: 'search_knowledge', displayName: 'Searching knowledge base', status: 'done', durationMs: 100 } },
      { type: 'thinking', content: 'Second reasoning step...' },
      { type: 'tool', tool: { name: 'lookup_candidate', displayName: 'Looking up candidate', status: 'done', durationMs: 200 } },
      { type: 'answer', content: 'The final answer after all research.' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="answer" />);

    // Toggle should exist
    const details = container.querySelector('details');
    expect(details).not.toBeNull();

    // All thinking and tool content inside toggle
    expect(details!.textContent).toContain('First reasoning step');
    expect(details!.textContent).toContain('Searching knowledge base');
    expect(details!.textContent).toContain('100ms');
    expect(details!.textContent).toContain('Second reasoning step');
    expect(details!.textContent).toContain('Looking up candidate');
    expect(details!.textContent).toContain('200ms');

    // Answer outside toggle
    const answerDiv = container.querySelector('.chat-message');
    expect(answerDiv).not.toBeNull();
    expect(answerDiv!.textContent).toContain('The final answer after all research');
  });

  it('matches _message.html.erb toggle class names for visual consistency', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'Some reasoning...' },
      { type: 'answer', content: 'The answer.' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="answer" />);

    // Verify class names match _message.html.erb lines 13-36
    const details = container.querySelector('details');
    expect(details?.className).toContain('mb-2');
    expect(details?.className).toContain('text-xs');
    expect(details?.className).toContain('group');

    const summary = container.querySelector('summary');
    expect(summary?.className).toContain('cursor-pointer');
    expect(summary?.className).toContain('text-hills');
    expect(summary?.className).toContain('select-none');

    const innerDiv = details?.querySelector('div');
    expect(innerDiv?.className).toContain('mt-1.5');
    expect(innerDiv?.className).toContain('pl-3');
    expect(innerDiv?.className).toContain('border-l');
    expect(innerDiv?.className).toContain('border-fog-dark');
    expect(innerDiv?.className).toContain('space-y-1.5');
  });

  it('renders model_thinking blocks with distinct styling', () => {
    const blocks: StreamingBlock[] = [
      { type: 'model_thinking', content: 'Deep reasoning about the query...' },
      { type: 'thinking', content: 'Let me search for that...' },
      { type: 'answer', content: 'Here is the answer.' },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="answer" />);

    // Toggle should show "Show thinking" when model thinking is present
    expect(screen.getByText('Show thinking')).toBeInTheDocument();

    // Both thinking texts should be inside the toggle
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain('Deep reasoning about the query');
    expect(details!.textContent).toContain('Let me search for that');

    // Answer should be visible
    expect(screen.getByText(/Here is the answer/)).toBeInTheDocument();
  });

  it('shows running tool card with spinner during thinking', () => {
    const blocks: StreamingBlock[] = [
      { type: 'thinking', content: 'Searching...' },
      { type: 'tool', tool: { name: 'search_knowledge', displayName: 'Searching knowledge base', status: 'running' } },
    ];

    const { container } = render(<StreamingMessage blocks={blocks} mode="thinking" />);

    // Should show the tool with a spinner (running status)
    expect(screen.getByText('Searching knowledge base')).toBeInTheDocument();
    // Two spinners: one for "Thinking..." and one for the running tool
    const spinners = container.querySelectorAll('.animate-spin');
    expect(spinners.length).toBe(2);
  });
});
