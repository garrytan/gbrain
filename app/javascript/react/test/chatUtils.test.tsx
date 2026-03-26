import { describe, it, expect, vi } from 'vitest';
import { handleSSEEvent, streamingReducer, INITIAL_STREAMING_STATE, parseSSEChunk } from '../shared/chatUtils';
import type { StreamingAction, StreamingState } from '../shared/chatUtils';

// ─── handleSSEEvent ──────────────────────────────────────────

describe('handleSSEEvent', () => {
  function collectDispatches(event: string, data: Record<string, unknown>, callbacks = {}) {
    const actions: StreamingAction[] = [];
    const dispatch = (action: StreamingAction) => actions.push(action);
    handleSSEEvent(event, data, dispatch, callbacks);
    return actions;
  }

  it('dispatches CONNECTED for connected event', () => {
    const actions = collectDispatches('connected', {});
    expect(actions).toEqual([{ type: 'CONNECTED' }]);
  });

  it('dispatches CHUNK for chunk event', () => {
    const actions = collectDispatches('chunk', { content: 'hello' });
    expect(actions).toEqual([{ type: 'CHUNK', content: 'hello' }]);
  });

  it('dispatches THINKING_START for thinking_start', () => {
    const actions = collectDispatches('thinking_start', {});
    expect(actions).toEqual([{ type: 'THINKING_START' }]);
  });

  it('dispatches THINKING_CHUNK with content', () => {
    const actions = collectDispatches('thinking_chunk', { content: 'reasoning...' });
    expect(actions).toEqual([{ type: 'THINKING_CHUNK', content: 'reasoning...' }]);
  });

  it('dispatches THINKING_BLOCK_END', () => {
    const actions = collectDispatches('thinking_block_end', {});
    expect(actions).toEqual([{ type: 'THINKING_BLOCK_END' }]);
  });

  it('dispatches REASONING_END', () => {
    const actions = collectDispatches('reasoning_end', {});
    expect(actions).toEqual([{ type: 'REASONING_END' }]);
  });

  it('dispatches ANSWER_START', () => {
    const actions = collectDispatches('answer_start', {});
    expect(actions).toEqual([{ type: 'ANSWER_START' }]);
  });

  it('dispatches TOOL_START with name and displayName', () => {
    const actions = collectDispatches('tool_start', { name: 'search', display_name: 'Searching...' });
    expect(actions).toEqual([{
      type: 'TOOL_START',
      name: 'search',
      displayName: 'Searching...',
      query: undefined,
    }]);
  });

  it('dispatches TOOL_START falling back to name when no display_name', () => {
    const actions = collectDispatches('tool_start', { name: 'search' });
    expect(actions[0]).toMatchObject({ displayName: 'search' });
  });

  it('dispatches TOOL_QUERY', () => {
    const actions = collectDispatches('tool_query', { name: 'search', query: 'housing policy' });
    expect(actions).toEqual([{ type: 'TOOL_QUERY', name: 'search', query: 'housing policy' }]);
  });

  it('dispatches TOOL_PROGRESS', () => {
    const actions = collectDispatches('tool_progress', { name: 'fact_check', message: 'Checking claim 2/5' });
    expect(actions).toEqual([{ type: 'TOOL_PROGRESS', name: 'fact_check', message: 'Checking claim 2/5' }]);
  });

  it('dispatches TOOL_RESULT with summary and durationMs', () => {
    const actions = collectDispatches('tool_result', { name: 'search', summary: 'Found 3 sources', duration_ms: 250 });
    expect(actions).toEqual([{
      type: 'TOOL_RESULT',
      name: 'search',
      summary: 'Found 3 sources',
      durationMs: 250,
    }]);
  });

  it('fires onEditPlan callback for create_edit_plan tool_result', () => {
    const onEditPlan = vi.fn();
    collectDispatches('tool_result', { name: 'create_edit_plan', summary: 'Plan created' }, { onEditPlan });
    expect(onEditPlan).toHaveBeenCalledTimes(1);
  });

  it('fires onEditPlan callback for mcp__writer__create_edit_plan', () => {
    const onEditPlan = vi.fn();
    collectDispatches('tool_result', { name: 'mcp__writer__create_edit_plan' }, { onEditPlan });
    expect(onEditPlan).toHaveBeenCalledTimes(1);
  });

  it('does NOT fire onEditPlan for other tools', () => {
    const onEditPlan = vi.fn();
    collectDispatches('tool_result', { name: 'search_knowledge' }, { onEditPlan });
    expect(onEditPlan).not.toHaveBeenCalled();
  });

  it('dispatches DONE and fires onDone callback', () => {
    const onDone = vi.fn();
    const actions = collectDispatches('done', { id: 99 }, { onDone });
    expect(actions).toEqual([{ type: 'DONE' }]);
    expect(onDone).toHaveBeenCalledWith({ id: 99 });
  });

  it('dispatches HTML_READY and fires onHtmlReady callback', () => {
    const onHtmlReady = vi.fn();
    const data = { id: 99, html: '<p>Hello</p>', title: 'Test', token_usage: { input_tokens: 100 } };
    const actions = collectDispatches('html_ready', data, { onHtmlReady });
    expect(actions).toEqual([{
      type: 'HTML_READY',
      html: '<p>Hello</p>',
      error: undefined,
    }]);
    expect(onHtmlReady).toHaveBeenCalledWith(data);
  });

  it('dispatches HTML_READY with error flag', () => {
    const onHtmlReady = vi.fn();
    const actions = collectDispatches('html_ready', { id: 99, error: true }, { onHtmlReady });
    expect(actions[0]).toMatchObject({ type: 'HTML_READY', error: true });
  });

  it('dispatches ERROR for error event', () => {
    const actions = collectDispatches('error', { message: 'Something broke' });
    expect(actions).toEqual([{ type: 'ERROR', message: 'Something broke' }]);
  });

  it('ignores legacy token_usage events (no dispatch)', () => {
    const actions = collectDispatches('token_usage', { input_tokens: 100 });
    expect(actions).toEqual([]);
  });

  it('ignores user_message events (no dispatch)', () => {
    const actions = collectDispatches('user_message', { id: 1, content: 'hi' });
    expect(actions).toEqual([]);
  });

  it('ignores unknown events (no dispatch)', () => {
    const actions = collectDispatches('some_future_event', { data: 'whatever' });
    expect(actions).toEqual([]);
  });

  it('works with no callbacks provided', () => {
    // Should not throw even when callbacks are undefined
    const actions = collectDispatches('done', { id: 1 });
    expect(actions).toEqual([{ type: 'DONE' }]);
  });
});

// ─── streamingReducer — new action types ─────────────────────

describe('streamingReducer — CONNECTED', () => {
  it('is a no-op (state unchanged)', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'CONNECTED' });
    expect(result).toEqual(state);
  });
});

describe('streamingReducer — HTML_READY', () => {
  it('sets doneHtml from html_ready data', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'HTML_READY', html: '<p>Done</p>' });
    expect(result.doneHtml).toBe('<p>Done</p>');
  });

  it('does not update state when error flag is set', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true, doneHtml: null };
    const result = streamingReducer(state, { type: 'HTML_READY', error: true });
    expect(result.doneHtml).toBeNull();
  });
});

describe('streamingReducer — DONE (updated)', () => {
  it('sets doneHtml to null when no html provided', () => {
    const state: StreamingState = { ...INITIAL_STREAMING_STATE, isStreaming: true };
    const result = streamingReducer(state, { type: 'DONE' });
    expect(result.doneHtml).toBeNull();
  });
});

// ─── parseSSEChunk ───────────────────────────────────────────

describe('parseSSEChunk', () => {
  it('parses a complete SSE event', () => {
    const result = parseSSEChunk('event: chunk\ndata: {"content":"hello"}\n\n');
    expect(result.events).toEqual([{ event: 'chunk', data: { content: 'hello' } }]);
    expect(result.buffer).toBe('');
    expect(result.eventType).toBeNull();
  });

  it('handles multiple events in one chunk', () => {
    const result = parseSSEChunk(
      'event: done\ndata: {"id":1}\n\nevent: html_ready\ndata: {"id":1,"html":"<p>ok</p>"}\n\n'
    );
    expect(result.events).toHaveLength(2);
    expect(result.events[0].event).toBe('done');
    expect(result.events[1].event).toBe('html_ready');
  });

  it('buffers incomplete events', () => {
    const result = parseSSEChunk('event: chunk\ndata: {"con');
    expect(result.events).toHaveLength(0);
    expect(result.buffer).toBe('data: {"con');
    expect(result.eventType).toBe('chunk');
  });

  it('continues from previous buffer', () => {
    const r1 = parseSSEChunk('event: chunk\ndata: {"con');
    const r2 = parseSSEChunk('tent":"hi"}\n\n', r1.buffer, r1.eventType);
    expect(r2.events).toEqual([{ event: 'chunk', data: { content: 'hi' } }]);
  });
});
