/**
 * Shared chat utilities used by both ChatApp and AdminChatPanel.
 *
 * Contains types, SSE parser, streaming state machine, markdown renderer,
 * and reusable message display components.
 *
 * esbuild note: This module is imported by multiple entry-point bundles
 * (ChatApp.tsx, AdminChatPanel.tsx). esbuild resolves imports at build time
 * and inlines the code into each bundle — no shared runtime module.
 */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

// ─── Types ──────────────────────────────────────────────────────

export interface Conversation {
  id: number;
  title: string | null;
  updated_at: string;
  message_count: number;
}

export interface Message {
  id: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at: string;
  metadata?: Record<string, unknown>;
  cited_source_ids?: number[];
  html?: string; // Server-rendered HTML (cards, tweets, citations)
}

export interface ToolCard {
  name: string;
  displayName: string;
  status: 'running' | 'done';
  summary?: string;
  durationMs?: number;
  query?: string;
}

export type StreamingBlock =
  | { type: 'model_thinking'; content: string }
  | { type: 'thinking'; content: string }
  | { type: 'tool'; tool: ToolCard }
  | { type: 'answer'; content: string };

export interface SSEParseResult {
  events: Array<{ event: string; data: Record<string, unknown> }>;
  buffer: string;
  eventType: string | null;
}

// ─── Streaming Reducer Types ─────────────────────────────────

export interface StreamingState {
  isStreaming: boolean;
  blocks: StreamingBlock[];
  mode: 'thinking' | 'answer';
  doneHtml: string | null;
  error: string | null;
}

export type StreamingAction =
  | { type: 'STREAM_START' }
  | { type: 'CHUNK'; content: string }
  | { type: 'THINKING_START' }
  | { type: 'THINKING_CHUNK'; content: string }
  | { type: 'THINKING_BLOCK_END' }
  | { type: 'REASONING_END' }
  | { type: 'ANSWER_START' }
  | { type: 'TOOL_START'; name: string; displayName: string; query?: string }
  | { type: 'TOOL_QUERY'; name: string; query: string }
  | { type: 'TOOL_PROGRESS'; name: string; message: string }
  | { type: 'TOOL_RESULT'; name: string; summary?: string; durationMs?: number }
  | { type: 'CONNECTED' }
  | { type: 'DONE'; html?: string }
  | { type: 'HTML_READY'; html?: string; tokenUsage?: Record<string, unknown>; error?: boolean }
  | { type: 'DONE_FETCHED' }
  | { type: 'ERROR'; message: string }
  | { type: 'STREAM_END' }
  | { type: 'RESET' };

// ─── SSE Parser ────────────────────────────────────────────────

export function parseSSEChunk(
  text: string,
  buffer = '',
  eventType: string | null = null
): SSEParseResult {
  buffer += text;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  const events: SSEParseResult['events'] = [];

  for (const line of lines) {
    if (line.startsWith('event: ')) {
      eventType = line.slice(7);
    } else if (line.startsWith('data: ') && eventType) {
      try {
        events.push({ event: eventType, data: JSON.parse(line.slice(6)) });
      } catch {
        // skip malformed JSON
      }
      eventType = null;
    }
  }

  return { events, buffer, eventType };
}

// ─── Spinner ────────────────────────────────────────────────────

export function Spinner({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

// ─── Tool Card ──────────────────────────────────────────────────

export function ToolCardView({ tool }: { tool: ToolCard }) {
  return (
    <div className="text-xs text-hills mt-1 flex items-center gap-1">
      {tool.status === 'running' ? (
        <Spinner className="w-3 h-3" />
      ) : (
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
        </svg>
      )}
      <span>{tool.displayName}</span>
      {tool.query && (
        <span className="text-hills/60">&ldquo;{tool.query}&rdquo;</span>
      )}
      {tool.durationMs != null && (
        <span className="text-hills/60">{tool.durationMs}ms</span>
      )}
    </div>
  );
}

// ─── Loading Dots ───────────────────────────────────────────────

export function LoadingDots() {
  return (
    <div className="flex gap-1.5 py-2">
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
    </div>
  );
}

// ─── Markdown helper ────────────────────────────────────────────

export function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

interface Embed { type: 'tweet' | 'card' | 'youtube' | 'pdf'; url: string; caption?: string }

export function renderMarkdown(text: string): string {
  if (!text) return '';

  // Extract embed placeholders before markdown processing (mirrors server-side approach)
  const embeds: Embed[] = [];
  let processed = text;

  // {{tweet:URL}}
  processed = processed.replace(
    /\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+[^}]*)\}\}/gi,
    (_, url) => { embeds.push({ type: 'tweet', url }); return `STREAM_EMBED_${embeds.length - 1}`; }
  );
  // {{card:URL}} or {{card:URL|Title}}
  processed = processed.replace(
    /\{\{card:(https?:\/\/[^}|]+)(?:\|([^}]*))?\}\}/g,
    (_, url, caption) => { embeds.push({ type: 'card', url: url.trim(), caption }); return `STREAM_EMBED_${embeds.length - 1}`; }
  );
  // {{youtube:URL_OR_ID|caption?}}
  processed = processed.replace(
    /\{\{youtube:([^}|]+)(?:\|([^}]*))?\}\}/g,
    (_, url, caption) => { embeds.push({ type: 'youtube', url: url.trim(), caption }); return `STREAM_EMBED_${embeds.length - 1}`; }
  );
  // {{pdf:URL|caption?}}
  processed = processed.replace(
    /\{\{pdf:(https?:\/\/[^}|]+)(?:\|([^}]*))?\}\}/g,
    (_, url, caption) => { embeds.push({ type: 'pdf', url: url.trim(), caption }); return `STREAM_EMBED_${embeds.length - 1}`; }
  );

  const html = marked.parse(processed, { async: false }) as string;
  let sanitized = DOMPurify.sanitize(html);

  // Replace placeholders with embed HTML
  embeds.forEach((embed, idx) => {
    const placeholder = `STREAM_EMBED_${idx}`;
    let embedHtml = '';

    switch (embed.type) {
      case 'tweet': {
        const escaped = escapeHtml(embed.url.replace('x.com', 'twitter.com'));
        embedHtml = `<blockquote class="twitter-tweet" data-width="500" data-conversation="none" data-cards="hidden"><a href="${escaped}" target="_blank" rel="noopener">${escaped}</a></blockquote>`;
        break;
      }
      case 'card': {
        const escaped = escapeHtml(embed.url);
        let domain = 'View link';
        try { domain = new URL(embed.url).hostname.replace(/^www\./, ''); } catch { /* noop */ }
        const label = embed.caption || domain;
        embedHtml = `<a href="${escaped}" target="_blank" rel="noopener" class="flex items-start gap-2 max-w-sm my-2 px-3 py-2 rounded-lg border border-fog/60 hover:border-hills transition-colors no-underline"><svg class="w-4 h-4 text-hills flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"/></svg><div class="flex-1 min-w-0"><div class="text-[13px] font-medium text-earth-dark leading-snug truncate">${escapeHtml(label)}</div><div class="text-[11px] text-hills mt-0.5">${escapeHtml(domain)}</div></div></a>`;
        break;
      }
      case 'youtube': {
        let videoId = embed.url;
        const m = videoId.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\s]+)/);
        if (m) videoId = m[1];
        embedHtml = `<div class="my-2 rounded-lg overflow-hidden" style="aspect-ratio:16/9"><iframe width="100%" height="100%" src="https://www.youtube.com/embed/${escapeHtml(videoId)}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe></div>`;
        break;
      }
      case 'pdf': {
        const escaped = escapeHtml(embed.url);
        const label = embed.caption || 'View PDF';
        embedHtml = `<div class="my-2 p-3 rounded-lg border border-gray-200 bg-gray-50"><a href="${escaped}" target="_blank" rel="noopener" class="text-sm text-earth-dark hover:underline">${escapeHtml(label)} &rarr;</a></div>`;
        break;
      }
    }

    sanitized = sanitized.replace(new RegExp(`<p>\\s*${placeholder}\\s*</p>`, 'g'), embedHtml);
    sanitized = sanitized.replace(new RegExp(placeholder, 'g'), embedHtml);
  });

  return sanitized;
}

// ─── Streaming Block Helpers ────────────────────────────────────

/**
 * When answer_start arrives, convert the last thinking block into an answer block
 * — but only if no tool block follows it.
 *
 * Walks backward because we need the MOST RECENT thinking block. Stops at the
 * first tool block encountered (walking backward = "tool appears after this
 * thinking block"), since thinking before a tool is reasoning, not the answer.
 *
 * Example: [thinking, tool, thinking] → answer_start → [thinking, tool, answer]
 *          [thinking, tool]           → answer_start → [thinking, tool] (unchanged)
 */
export function restyleBlocksOnAnswerStart(blocks: StreamingBlock[]): StreamingBlock[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.type === 'thinking' && 'content' in block) {
      return blocks.map((b, idx) =>
        idx === i && b.type === 'thinking' && 'content' in b
          ? { type: 'answer' as const, content: b.content }
          : b
      );
    }
    if (block.type === 'tool') break;
  }
  return blocks;
}

// ─── Streaming State Reducer ─────────────────────────────────────
//
// State machine for SSE streaming lifecycle:
//
//                     STREAM_START
//                          │
//                          ▼
//               ┌─────────────────────┐
//               │   isStreaming: true  │
//               │   mode: 'thinking'  │
//               │   blocks: []        │
//               └─────────┬───────────┘
//                         │
//            ┌────────────┼────────────┐
//            ▼            ▼            ▼
//         CHUNK       TOOL_START   ANSWER_START
//      (append to     (push tool    (restyle last
//       thinking       block)       thinking→answer,
//       block)            │         mode='answer')
//            │            │            │
//            │        TOOL_RESULT      │
//            │     (mark done)     CHUNK
//            │            │      (append to
//            │            │       answer block)
//            └────────────┼────────────┘
//                         │
//                       DONE ──────► DONE_FETCHED
//                         │          (clear doneHtml)
//                         │
//                    STREAM_END
//                         │
//                         ▼
//               ┌─────────────────────┐
//               │  isStreaming: false  │
//               └─────────────────────┘
//
//      RESET (conversation switch): → INITIAL_STATE
//      ERROR: sets error message (can happen at any point)
//

export const INITIAL_STREAMING_STATE: StreamingState = {
  isStreaming: false,
  blocks: [],
  mode: 'thinking',
  doneHtml: null,
  error: null,
};

export function streamingReducer(state: StreamingState, action: StreamingAction): StreamingState {
  switch (action.type) {
    case 'STREAM_START':
      return { ...INITIAL_STREAMING_STATE, isStreaming: true };

    case 'CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last && last.type === state.mode && 'content' in last) {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      } else {
        blocks.push({ type: state.mode, content: action.content });
      }
      return { ...state, blocks };
    }

    case 'THINKING_START': {
      // Start a new model thinking block
      const blocks = [...state.blocks, { type: 'model_thinking' as const, content: '' }];
      return { ...state, blocks };
    }

    case 'THINKING_CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last && last.type === 'model_thinking' && 'content' in last) {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      } else {
        blocks.push({ type: 'model_thinking' as const, content: action.content });
      }
      return { ...state, blocks };
    }

    case 'THINKING_BLOCK_END':
      return state;

    case 'REASONING_END':
      return state;

    case 'ANSWER_START':
      return {
        ...state,
        mode: 'answer',
        blocks: restyleBlocksOnAnswerStart(state.blocks),
      };

    case 'TOOL_START':
      return {
        ...state,
        blocks: [...state.blocks, {
          type: 'tool' as const,
          tool: { name: action.name, displayName: action.displayName, status: 'running' as const, query: action.query },
        }],
      };

    case 'TOOL_QUERY': {
      const tqBlocks = [...state.blocks];
      for (let i = tqBlocks.length - 1; i >= 0; i--) {
        const b = tqBlocks[i];
        if (b.type === 'tool' && b.tool.name === action.name && b.tool.status === 'running') {
          tqBlocks[i] = { ...b, tool: { ...b.tool, query: action.query } };
          break;
        }
      }
      return { ...state, blocks: tqBlocks };
    }

    case 'TOOL_PROGRESS': {
      // Update running tool card's query to show progress message
      const tpBlocks = [...state.blocks];
      for (let i = tpBlocks.length - 1; i >= 0; i--) {
        const b = tpBlocks[i];
        if (b.type === 'tool' && b.tool.name === action.name && b.tool.status === 'running') {
          tpBlocks[i] = { ...b, tool: { ...b.tool, query: action.message } };
          break;
        }
      }
      return { ...state, blocks: tpBlocks };
    }

    case 'TOOL_RESULT': {
      const blocks = [...state.blocks];
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.type === 'tool' && b.tool.name === action.name && b.tool.status === 'running') {
          blocks[i] = {
            ...b,
            tool: {
              ...b.tool,
              status: 'done' as const,
              summary: action.summary,
              durationMs: action.durationMs,
            },
          };
          break;
        }
      }
      return { ...state, blocks };
    }

    case 'CONNECTED':
      return state; // No-op for reducer — UI handles this via isStreaming

    case 'DONE':
      return { ...state, doneHtml: action.html ?? null };

    case 'HTML_READY':
      // html_ready replaces the old done+fetch pattern.
      // If error flag is set, frontend falls back to fetching.
      if (action.error) return state;
      return { ...state, doneHtml: action.html ?? null };

    case 'DONE_FETCHED':
      return { ...state, doneHtml: null, error: null };

    case 'ERROR':
      return { ...state, error: action.message };

    case 'STREAM_END':
      return { ...state, isStreaming: false };

    case 'RESET':
      return INITIAL_STREAMING_STATE;

    default:
      return state;
  }
}

// ─── Shared SSE Event Handler ────────────────────────────────────
// Extracts the duplicated SSE event switch/case from WriterChat, ChatApp,
// and AdminChatPanel into a single function. Component-specific behavior
// is handled via callbacks.

export interface SSEEventCallbacks {
  onEditPlan?: () => void;
  onImageReview?: () => void;
  onHtmlReady?: (data: { id?: number; html?: string; title?: string; token_usage?: Record<string, unknown>; error?: boolean }) => void;
  onDone?: (data: { id?: number }) => void;
}

export function handleSSEEvent(
  event: string,
  data: Record<string, unknown>,
  dispatch: React.Dispatch<StreamingAction>,
  callbacks?: SSEEventCallbacks
): void {
  switch (event) {
    case 'connected':
      dispatch({ type: 'CONNECTED' });
      break;
    case 'thinking_start':
      dispatch({ type: 'THINKING_START' });
      break;
    case 'thinking_chunk':
      dispatch({ type: 'THINKING_CHUNK', content: (data.content as string) || '' });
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
    case 'chunk':
      dispatch({ type: 'CHUNK', content: (data.content as string) || '' });
      break;
    case 'tool_start':
      dispatch({
        type: 'TOOL_START',
        name: data.name as string,
        displayName: (data.display_name as string) || (data.name as string),
        query: data.query as string | undefined,
      });
      break;
    case 'tool_query':
      dispatch({ type: 'TOOL_QUERY', name: data.name as string, query: data.query as string });
      break;
    case 'tool_progress':
      dispatch({ type: 'TOOL_PROGRESS', name: data.name as string, message: data.message as string });
      break;
    case 'tool_result': {
      dispatch({ type: 'TOOL_RESULT', name: data.name as string, summary: data.summary as string | undefined, durationMs: data.duration_ms as number | undefined });
      // Component-specific: refresh state for plan tools
      if ((data.name === 'create_edit_plan' || data.name === 'mcp__writer__create_edit_plan') && callbacks?.onEditPlan) {
        callbacks.onEditPlan();
      }
      // Separate callback for image tools (avoids auto-switching to Notes tab)
      if (data.name === 'review_image_options' && callbacks?.onImageReview) {
        callbacks.onImageReview();
      }
      break;
    }
    case 'done':
      dispatch({ type: 'DONE' });
      callbacks?.onDone?.(data as { id?: number });
      break;
    case 'html_ready': {
      const htmlData = data as { id?: number; html?: string; title?: string; token_usage?: Record<string, unknown>; error?: boolean };
      dispatch({ type: 'HTML_READY', html: htmlData.html, error: htmlData.error });
      callbacks?.onHtmlReady?.(htmlData);
      break;
    }
    case 'error':
      dispatch({ type: 'ERROR', message: (data.message as string) || 'Stream error' });
      break;
    // token_usage is now embedded in html_ready — ignore legacy standalone events
    case 'token_usage':
    case 'user_message':
      break;
    default:
      break;
  }
}

// ─── User Message ───────────────────────────────────────────────

export function UserMessage({ content, initial }: { content: string; initial: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] bg-fog text-earth-dark rounded-2xl px-4 py-2">
        <div className="chat-message">
          {content.split('\n').map((line, i) => (
            <div key={i}>{line || '\u00A0'}</div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Assistant Message (server-rendered HTML) ───────────────────

export function AssistantMessage({ message, isAdmin }: { message: Message; isAdmin: boolean }) {
  // Server-rendered HTML includes cards, tweets, citations, tool cards — use it directly
  if (message.html) {
    return <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(message.html) }} />;
  }

  // Fallback: client-side markdown (should rarely happen)
  return (
    <div>
      <div className="chat-message text-earth-dark"
           dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }} />
    </div>
  );
}

// ─── Streaming Message (blocks-based) ───────────────────────────
//
// Renders thinking/tool/answer blocks during SSE streaming.
// When answer_start arrives, thinking blocks collapse into a
// <details> toggle matching _message.html.erb lines 13-36.
// Keep class names in sync with that ERB partial.

export function StreamingMessage({ blocks, mode }: { blocks: StreamingBlock[]; mode: 'thinking' | 'answer' }) {
  const hasAnswer = blocks.some(b => b.type === 'answer');
  const thinkingBlocks = blocks.filter(b => b.type !== 'answer');
  const answerBlocks = blocks.filter(b => b.type === 'answer');
  const hasModelThinking = blocks.some(b => b.type === 'model_thinking' && 'content' in b && b.content.length > 0);

  // Show "processing" spinner when the last block is a completed tool and we're
  // waiting for the next LLM iteration to start. Without this, users see a completed
  // tool card and nothing else — it looks stuck during the TTFT gap.
  const lastBlock = blocks[blocks.length - 1];
  const waitingAfterTool = !hasAnswer && lastBlock?.type === 'tool' && 'tool' in lastBlock && lastBlock.tool.status === 'done';

  const renderThinkingBlock = (block: StreamingBlock, i: number) => {
    if (block.type === 'model_thinking' && 'content' in block && block.content) {
      // Plain text — no markdown parsing. Thinking content is internal model reasoning;
      // skipping marked.parse() + DOMPurify eliminates rendering cost per token.
      return (
        <div key={i} className="text-hills text-sm whitespace-pre-wrap">
          {block.content}
        </div>
      );
    }
    if (block.type === 'thinking' && 'content' in block) {
      return (
        <div key={i} className="text-hills italic text-sm whitespace-pre-wrap">
          {block.content}
        </div>
      );
    }
    if (block.type === 'tool') {
      return <ToolCardView key={i} tool={block.tool} />;
    }
    return null;
  };

  return (
    <div className="streaming-message">
      {/* Thinking section: inline while thinking, collapsed toggle once answer starts */}
      {thinkingBlocks.length > 0 && (
        hasAnswer ? (
          // Collapsed toggle — matches _message.html.erb reasoning toggle classes
          <details className="mb-2 text-xs group">
            <summary className="cursor-pointer text-hills hover:text-earth-dark select-none">
              {hasModelThinking ? 'Show thinking' : 'Show reasoning'}
            </summary>
            <div className="mt-1.5 pl-3 border-l border-fog-dark space-y-1.5">
              {thinkingBlocks.map(renderThinkingBlock)}
            </div>
          </details>
        ) : (
          // Inline while still thinking
          <div className="mb-2">
            <div className="flex items-center gap-1.5 text-hills text-xs mb-1">
              <Spinner className="w-3 h-3" />
              <span>Thinking...</span>
            </div>
            <div className="space-y-1.5">
              {thinkingBlocks.map(renderThinkingBlock)}
            </div>
          </div>
        )
      )}

      {/* Post-tool spinner: visible when last block is a completed tool and no answer yet */}
      {waitingAfterTool && (
        <div className="flex items-center gap-1.5 text-hills text-xs mt-1.5">
          <Spinner className="w-3 h-3" />
          <span>Processing results...</span>
        </div>
      )}

      {/* Answer section: visible once answer_start arrives */}
      {answerBlocks.length > 0 && (
        <div className="chat-message text-earth-dark">
          {answerBlocks.map((block, i) => (
            'content' in block ? (
              <div key={i} className="streaming-text"
                   dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }} />
            ) : null
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Message Input ──────────────────────────────────────────────

export function MessageInput({
  onSubmit,
  disabled,
  placeholder: placeholderText,
}: {
  onSubmit: (content: string) => void;
  disabled: boolean;
  placeholder?: string;
}) {
  const [value, setValue] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [value]);

  // Focus when re-enabled, but only if the input is visible (skip when admin chat panel is closed)
  useEffect(() => {
    const el = textareaRef.current;
    if (!disabled && el && el.offsetWidth > 0) el.focus();
  }, [disabled]);

  const handleSubmit = useCallback(() => {
    const trimmed = value.trim();
    if (!trimmed || disabled) return;
    onSubmit(trimmed);
    setValue('');
  }, [value, disabled, onSubmit]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }, [handleSubmit]);

  return (
    <div className="border-t border-fog-dark p-3 sm:p-4 bg-white flex-shrink-0">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={placeholderText || 'Ask anything...'}
        disabled={disabled}
        rows={1}
        className="w-full px-3 py-2 text-sm border border-fog-dark rounded-lg focus:outline-none focus:ring-2 focus:ring-bridge focus:border-transparent resize-none bg-white"
        style={{ minHeight: '40px', maxHeight: '200px' }}
        autoFocus={false}
      />
      <div className="flex justify-end mt-1.5">
        <button
          onClick={handleSubmit}
          disabled={disabled || !value.trim()}
          className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors ${
            disabled || !value.trim()
              ? 'bg-fog-dark/30 text-fog-dark cursor-not-allowed'
              : 'bg-earth-dark text-white hover:bg-earth-mid'
          }`}
          title="Send"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
          </svg>
        </button>
      </div>
    </div>
  );
}
