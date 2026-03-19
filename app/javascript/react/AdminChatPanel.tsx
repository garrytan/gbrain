import React, { useState, useEffect, useRef, useCallback, useReducer } from 'react';
import { mountReactComponent, mountedRoots } from './shared/reactMount';
import { ModelSelector, getDefaultSelection } from './ModelSelector';
import type { ModelSelection } from './ModelSelector';
import { TokenDisplay, accumulateUsage } from './TokenDisplay';
import type { TokenUsage } from './TokenDisplay';
import { CopyBar } from './CopyBar';
import DOMPurify from 'dompurify';
import {
  parseSSEChunk,
  streamingReducer,
  INITIAL_STREAMING_STATE,
  LoadingDots,
  UserMessage,
  AssistantMessage,
  StreamingMessage,
  MessageInput,
} from './shared/chatUtils';
import type {
  Message,
  StreamingBlock,
} from './shared/chatUtils';

// ─── Types ──────────────────────────────────────────────────────

interface AdminChatPanelProps {
  csrfToken: string;
  userInitial: string;
  userId: string;
}

function lsConversationKey(userId: string): string {
  return `admin-chat-panel-conversation-id-${userId}`;
}

// ─── Component ───────────────────────────────────────────────────

function AdminChatPanel({ csrfToken, userInitial, userId }: AdminChatPanelProps) {
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [streamState, dispatch] = useReducer(streamingReducer, INITIAL_STREAMING_STATE);
  const [modelSelection, setModelSelection] = useState<ModelSelection>(getDefaultSelection);
  const [tokenUsages, setTokenUsages] = useState<Record<number, TokenUsage>>({});
  const [totalTokenUsage, setTotalTokenUsage] = useState<TokenUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const streamingTokenUsageRef = useRef<TokenUsage | null>(null);
  const isStreaming = streamState.isStreaming;

  // Auto-scroll on new messages / streaming
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamState.blocks]);

  // ── Initialize conversation ────────────────────────────────────

  const createConversation = useCallback(async (): Promise<number | null> => {
    try {
      const res = await fetch('/chat/conversations.json', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const id = data.conversation?.id || data.id;
      if (id) {
        try { localStorage.setItem(lsConversationKey(userId), String(id)); } catch {}
      }
      return id || null;
    } catch {
      return null;
    }
  }, [csrfToken, userId]);

  const fetchConversation = useCallback(async (id: number): Promise<boolean> => {
    try {
      const res = await fetch(`/chat/conversations/${id}.json`, {
        headers: { 'Accept': 'application/json' },
      });
      if (!res.ok) return false;
      const data = await res.json();
      setMessages(data.messages || []);
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      setLoading(true);
      let id: number | null = null;

      // Only restore an existing conversation — don't eagerly create one
      try {
        const stored = localStorage.getItem(lsConversationKey(userId));
        if (stored) id = parseInt(stored, 10);
      } catch {}

      if (id) {
        const ok = await fetchConversation(id);
        if (!ok && !cancelled) {
          try { localStorage.removeItem(lsConversationKey(userId)); } catch {}
          id = null;
        }
      }

      if (!cancelled) {
        setConversationId(id);
        setLoading(false);
      }
    }

    init();
    return () => { cancelled = true; };
  }, [fetchConversation, userId]);

  // ── New chat ───────────────────────────────────────────────────

  const handleNewChat = useCallback(async () => {
    abortRef.current?.abort();
    dispatch({ type: 'RESET' });
    setMessages([]);
    setTokenUsages({});
    setTotalTokenUsage(null);
    setInitError(null);
    setLoading(true);

    const id = await createConversation();
    setConversationId(id);
    setInitError(id ? null : 'Could not start chat. Try refreshing the page.');
    setLoading(false);
  }, [createConversation]);

  // ── Send message (SSE streaming) ───────────────────────────────

  const sendMessage = useCallback(async (content: string) => {
    let activeConversationId = conversationId;

    // Lazy creation: create conversation on first message
    if (!activeConversationId) {
      activeConversationId = await createConversation();
      if (!activeConversationId) {
        setInitError('Could not start chat. Try refreshing the page.');
        return;
      }
      setConversationId(activeConversationId);
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Optimistic UI: add user message
    const tempUserMsg: Message = {
      id: Date.now(),
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUserMsg]);
    streamingTokenUsageRef.current = null;
    dispatch({ type: 'STREAM_START' });

    try {
      const params: Record<string, string> = {
        content,
        model: modelSelection.model,
        thinking_mode: modelSelection.thinkingMode,
      };

      const response = await fetch(`/chat/conversations/${activeConversationId}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrfToken,
        },
        body: new URLSearchParams(params),
        signal: controller.signal,
      });

      if (!response.ok) {
        dispatch({ type: 'ERROR', message: `Request failed (${response.status})` });
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('No stream reader');

      const decoder = new TextDecoder();
      let buffer = '';
      let eventType: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const result = parseSSEChunk(decoder.decode(value, { stream: true }), buffer, eventType);
        buffer = result.buffer;
        eventType = result.eventType;

        for (const { event, data } of result.events) {
          switch (event) {
            case 'chunk':
              dispatch({ type: 'CHUNK', content: (data as { content: string }).content });
              break;

            case 'thinking_start':
              dispatch({ type: 'THINKING_START' });
              break;

            case 'thinking_chunk':
              dispatch({ type: 'THINKING_CHUNK', content: (data as { content: string }).content });
              break;

            case 'thinking_block_end':
              dispatch({ type: 'THINKING_BLOCK_END' });
              break;

            case 'reasoning_end':
              dispatch({ type: 'REASONING_END' });
              break;

            case 'answer_start':
              dispatch({ type: 'ANSWER_START' });
              break;

            case 'tool_start':
              dispatch({
                type: 'TOOL_START',
                name: (data as { name: string }).name,
                displayName: (data as { display_name: string }).display_name || (data as { name: string }).name,
              });
              break;

            case 'tool_query':
              dispatch({
                type: 'TOOL_QUERY',
                name: (data as { name: string }).name,
                query: (data as { query: string }).query,
              });
              break;

            case 'tool_result':
              dispatch({
                type: 'TOOL_RESULT',
                name: (data as { name: string }).name,
                summary: (data as { summary?: string }).summary,
                durationMs: (data as { duration_ms?: number }).duration_ms,
              });
              break;

            case 'done': {
              const html = (data as { html?: string }).html;
              dispatch({ type: 'DONE', html });
              // Fetch persisted messages with server-rendered HTML
              try {
                const convRes = await fetch(`/chat/conversations/${activeConversationId}.json`, {
                  headers: { 'Accept': 'application/json' },
                });
                const convData = await convRes.json();
                if (convData.messages) {
                  setMessages(convData.messages);
                  const lastMsg = convData.messages[convData.messages.length - 1];
                  if (lastMsg && lastMsg.role === 'assistant') {
                    if (streamingTokenUsageRef.current) {
                      setTokenUsages((prev) => ({ ...prev, [lastMsg.id]: streamingTokenUsageRef.current! }));
                    }
                    dispatch({ type: 'DONE_FETCHED' });
                  }
                }
              } catch {
                // Non-critical: doneHtml is still showing as fallback
              }
              break;
            }

            case 'token_usage': {
              const tokenData = data as { input_tokens?: number; output_tokens?: number; model?: string };
              if (tokenData.input_tokens != null || tokenData.output_tokens != null) {
                const usage: TokenUsage = {
                  inputTokens: tokenData.input_tokens || 0,
                  outputTokens: tokenData.output_tokens || 0,
                  model: tokenData.model as string | undefined,
                };
                streamingTokenUsageRef.current = accumulateUsage(streamingTokenUsageRef.current, usage);
                setTotalTokenUsage((prev) => accumulateUsage(prev, usage));
              }
              break;
            }

            case 'error':
              dispatch({ type: 'ERROR', message: (data as { message: string }).message });
              break;
          }
        }
      }

      // Flush remaining buffer
      const final = parseSSEChunk('\n', buffer, eventType);
      for (const { event, data } of final.events) {
        if (event === 'done' && (data as { html?: string }).html) {
          dispatch({ type: 'DONE', html: (data as { html: string }).html });
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        console.error('Stream error:', err);
        dispatch({ type: 'ERROR', message: 'Connection lost. Response may be incomplete.' });
      }
    } finally {
      dispatch({ type: 'STREAM_END' });
    }
  }, [conversationId, csrfToken, modelSelection, createConversation]);

  // ── Render ─────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 text-white flex-shrink-0" style={{ background: 'var(--earth-dark)' }}>
        <button
          onClick={() => document.dispatchEvent(new CustomEvent("admin-chat:toggle"))}
          className="flex items-center gap-1.5 opacity-60 hover:opacity-100 transition-opacity"
          title="Close chat panel"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="1" y="1" width="14" height="14" rx="2"/><line x1="10.5" y1="1" x2="10.5" y2="15"/>
          </svg>
          <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="2,1 6,4 2,7"/>
          </svg>
          <span className="text-sm font-semibold">Admin Chat</span>
        </button>
        <button
          onClick={handleNewChat}
          className="text-xs px-2 py-1 rounded transition-colors"
          style={{ background: 'var(--earth-mid)', color: 'white' }}
          title="New Chat"
        >
          + New
        </button>
      </div>

      {/* Model selector */}
      <div className="px-3 py-1.5 border-b border-fog-dark/30 flex-shrink-0">
        <ModelSelector isAdmin={true} onChange={setModelSelection} />
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {initError && !loading && (
          <div className="text-sm text-red-600 py-4 text-center">{initError}</div>
        )}
        {loading ? (
          <div className="flex justify-center py-8">
            <LoadingDots />
          </div>
        ) : (
          <>
            {messages.map((msg, idx) => {
              if (msg.role === 'user') {
                return <UserMessage key={msg.id} content={msg.content} initial={userInitial} />;
              }
              if (msg.role === 'assistant') {
                const prevMsg = messages[idx - 1];
                const inputContent = prevMsg?.role === 'user' ? prevMsg.content : undefined;
                // Extract reasoning from metadata if present
                const reasoning = typeof msg.metadata?.thinking === 'string' ? msg.metadata.thinking : undefined;
                return (
                  <div key={msg.id} className="group relative">
                    <AssistantMessage message={msg} isAdmin={true} />
                    <CopyBar
                      responseContent={msg.content}
                      inputContent={inputContent}
                      reasoningContent={reasoning}
                    />
                    {tokenUsages[msg.id] && (
                      <TokenDisplay
                        isAdmin={true}
                        usage={tokenUsages[msg.id]}
                        totalUsage={totalTokenUsage}
                      />
                    )}
                  </div>
                );
              }
              return null;
            })}

            {/* Streaming response */}
            {isStreaming && streamState.blocks.length > 0 && (
              <StreamingMessage blocks={streamState.blocks} mode={streamState.mode} />
            )}

            {/* Streaming with no blocks yet */}
            {isStreaming && streamState.blocks.length === 0 && (
              <LoadingDots />
            )}

            {/* Done HTML fallback (before server fetch completes) */}
            {streamState.doneHtml && (
              <div
                className="prose prose-sm max-w-none"
                dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(streamState.doneHtml) }}
              />
            )}

            {/* Error */}
            {streamState.error && (
              <div className="text-sm text-red-600 py-1">{streamState.error}</div>
            )}
          </>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Token usage summary */}
      {totalTokenUsage && (
        <div className="px-3 py-1 border-t border-fog-dark/30 flex-shrink-0">
          <TokenDisplay isAdmin={true} usage={null} totalUsage={totalTokenUsage} />
        </div>
      )}

      {/* Input */}
      <div className="flex-shrink-0">
        <MessageInput
          onSubmit={sendMessage}
          disabled={isStreaming || loading}
          placeholder="Ask anything..."
        />
      </div>
    </div>
  );
}

// ─── Mount ───────────────────────────────────────────────────────

function mountAdminChatPanel() {
  document.querySelectorAll('[data-react-component="AdminChatPanel"]').forEach((el) => {
    if (el.hasAttribute('data-react-mounted')) return;

    const container = el as HTMLElement;

    // Turbo-permanent guard: skip if a live root already exists
    if (mountedRoots.has(container)) return;

    el.setAttribute('data-react-mounted', 'true');

    const props: AdminChatPanelProps = {
      csrfToken: container.dataset.csrfToken || '',
      userInitial: container.dataset.userInitial || 'A',
      userId: container.dataset.userId || '0',
    };

    mountReactComponent(container, <AdminChatPanel {...props} />, 'AdminChatPanel');
  });
}

document.addEventListener('DOMContentLoaded', mountAdminChatPanel);
document.addEventListener('turbo:load', mountAdminChatPanel);
document.addEventListener('turbo:render', mountAdminChatPanel);

export { AdminChatPanel };
export type { AdminChatPanelProps };
