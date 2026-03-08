import React, { useState, useEffect, useRef, useCallback, useReducer } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { ModelSelector, getDefaultSelection } from './ModelSelector';
import type { ModelSelection } from './ModelSelector';
import { TokenDisplay, accumulateUsage } from './TokenDisplay';
import type { TokenUsage } from './TokenDisplay';
import { CopyBar } from './CopyBar';
import { useHashSelection } from './shared/useHashSelection';

// ─── Types ──────────────────────────────────────────────────────

interface Conversation {
  id: number;
  title: string | null;
  updated_at: string;
  message_count: number;
}

interface Message {
  id: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at: string;
  metadata?: Record<string, unknown>;
  cited_source_ids?: number[];
  html?: string; // Server-rendered HTML (cards, tweets, citations)
}

interface ToolCard {
  name: string;
  displayName: string;
  status: 'running' | 'done';
  summary?: string;
  durationMs?: number;
  query?: string;
}

type StreamingBlock =
  | { type: 'model_thinking'; content: string }
  | { type: 'thinking'; content: string }
  | { type: 'tool'; tool: ToolCard }
  | { type: 'answer'; content: string };

interface SSEParseResult {
  events: Array<{ event: string; data: Record<string, unknown> }>;
  buffer: string;
  eventType: string | null;
}

// ─── Streaming Reducer Types ─────────────────────────────────

interface StreamingState {
  isStreaming: boolean;
  blocks: StreamingBlock[];
  mode: 'thinking' | 'answer';
  doneHtml: string | null;
  error: string | null;
}

type StreamingAction =
  | { type: 'STREAM_START' }
  | { type: 'CHUNK'; content: string }
  | { type: 'THINKING_START' }
  | { type: 'THINKING_CHUNK'; content: string }
  | { type: 'THINKING_BLOCK_END' }
  | { type: 'REASONING_END' }
  | { type: 'ANSWER_START' }
  | { type: 'TOOL_START'; name: string; displayName: string; query?: string }
  | { type: 'TOOL_QUERY'; name: string; query: string }
  | { type: 'TOOL_RESULT'; name: string; summary?: string; durationMs?: number }
  | { type: 'DONE'; html?: string }
  | { type: 'DONE_FETCHED' }
  | { type: 'ERROR'; message: string }
  | { type: 'STREAM_END' }
  | { type: 'RESET' };

interface ChatAppProps {
  conversations: Conversation[];
  currentConversationId: number;
  messages: Message[];
  csrfToken: string;
  userInitial: string;
  isAdmin: boolean;
  needsGreeting: boolean;
  needsRetry: boolean;
  retryContent: string;
  readingTopics?: string[];
}

// ─── SSE Parser (ported from chat_controller.js) ────────────────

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

function Spinner({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

// ─── Tool Card ──────────────────────────────────────────────────

function ToolCardView({ tool }: { tool: ToolCard }) {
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

function LoadingDots() {
  return (
    <div className="flex gap-1.5 py-2">
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
      <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
    </div>
  );
}

// ─── User Message ───────────────────────────────────────────────

function UserMessage({ content, initial }: { content: string; initial: string }) {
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

function AssistantMessage({ message, isAdmin }: { message: Message; isAdmin: boolean }) {
  // Server-rendered HTML includes cards, tweets, citations, tool cards — use it directly
  if (message.html) {
    return <div dangerouslySetInnerHTML={{ __html: message.html }} />;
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

function StreamingMessage({ blocks, mode }: { blocks: StreamingBlock[]; mode: 'thinking' | 'answer' }) {
  const hasAnswer = blocks.some(b => b.type === 'answer');
  const thinkingBlocks = blocks.filter(b => b.type !== 'answer');
  const answerBlocks = blocks.filter(b => b.type === 'answer');
  const hasModelThinking = blocks.some(b => b.type === 'model_thinking' && 'content' in b && b.content.length > 0);

  const renderThinkingBlock = (block: StreamingBlock, i: number) => {
    if (block.type === 'model_thinking' && 'content' in block && block.content) {
      return (
        <div key={i} className="text-hills/70 text-[13px] [&_p]:m-0 [&_p]:mb-1"
             dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }} />
      );
    }
    if (block.type === 'thinking' && 'content' in block) {
      return (
        <div key={i} className="text-hills italic text-[13px] [&_p]:m-0 [&_p]:mb-1"
             dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }} />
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

// ─── Topic Suggestions ─────────────────────────────────────────
//
// Clickable topic chips shown after greeting. Disappear after first message.
// readingTopics (from server) reorders the static list so the user's
// interests float to the top.

const TOPIC_SUGGESTIONS = [
  { label: 'Education & Schools', message: "I care about education and school funding in my area. What's happening?" },
  { label: 'Housing & YIMBY', message: "I want to understand the housing situation. What should I know?" },
  { label: 'Public Safety', message: "Public safety is my top concern. What's going on in my district?" },
  { label: 'Elections', message: "What elections are coming up that I should know about?" },
  { label: 'Local Politics', message: "Who represents me and what are they doing?" },
];

function TopicSuggestions({
  onSelect,
  visible,
  readingTopics,
}: {
  onSelect: (msg: string) => void;
  visible: boolean;
  readingTopics?: string[];
}) {
  if (!visible) return null;

  // Reorder: topics matching reading interests float to top
  const sorted = [...TOPIC_SUGGESTIONS].sort((a, b) => {
    if (!readingTopics?.length) return 0;
    const aMatch = readingTopics.some(rt => a.label.toLowerCase().includes(rt.toLowerCase()) || rt.toLowerCase().includes(a.label.split(' ')[0].toLowerCase()));
    const bMatch = readingTopics.some(rt => b.label.toLowerCase().includes(rt.toLowerCase()) || rt.toLowerCase().includes(b.label.split(' ')[0].toLowerCase()));
    if (aMatch && !bMatch) return -1;
    if (!aMatch && bMatch) return 1;
    return 0;
  });

  return (
    <div className="flex flex-wrap gap-2 px-4 pb-3">
      <p className="w-full text-xs text-earth-light mb-1">Or pick a topic:</p>
      {sorted.map((topic) => (
        <button
          key={topic.label}
          onClick={() => onSelect(topic.message)}
          className="px-3 py-1.5 text-sm rounded-full border border-fog-dark text-earth hover:bg-fog hover:border-bridge transition-colors"
        >
          {topic.label}
        </button>
      ))}
    </div>
  );
}

// ─── Message Input ──────────────────────────────────────────────

function MessageInput({
  onSubmit,
  disabled,
}: {
  onSubmit: (content: string) => void;
  disabled: boolean;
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

  // Focus on mount and when re-enabled
  useEffect(() => {
    if (!disabled) textareaRef.current?.focus();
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
      <div className="flex gap-2">
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask anything..."
          disabled={disabled}
          rows={1}
          className="flex-1 px-3 py-2 text-sm border border-fog-dark rounded-lg focus:outline-none focus:ring-2 focus:ring-bridge focus:border-transparent resize-none"
          style={{ minHeight: '40px', maxHeight: '200px' }}
          autoFocus
        />
        <button
          onClick={handleSubmit}
          disabled={disabled || !value.trim()}
          className={`bg-bridge hover:bg-bridge-dark text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors self-end ${
            disabled || !value.trim() ? 'opacity-50 cursor-not-allowed' : ''
          }`}
        >
          Send
        </button>
      </div>
    </div>
  );
}

// ─── Sidebar ────────────────────────────────────────────────────

function Sidebar({
  conversations,
  currentId,
  onSelect,
  onNew,
  onDelete,
  sidebarOpen,
  onClose,
}: {
  conversations: Conversation[];
  currentId: number;
  onSelect: (id: number) => void;
  onNew: () => void;
  onDelete: (id: number) => void;
  sidebarOpen: boolean;
  onClose: () => void;
}) {
  return (
    <>
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div onClick={onClose} className="fixed inset-0 bg-black/50 z-40 sm:hidden" />
      )}

      <div className={`
        ${sidebarOpen ? 'flex' : 'hidden'} sm:flex fixed sm:relative inset-y-0 left-0 z-50 sm:z-auto
        w-72 sm:w-64 bg-fog border-r border-fog-dark flex-col flex-shrink-0
      `}>
        {/* Header */}
        <div className="px-3 py-2 border-b border-fog-dark flex-shrink-0 flex items-center gap-2">
          <button onClick={onClose} className="sm:hidden p-2 -ml-1 text-hills hover:text-earth-dark">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          <div className="flex-1 text-sm font-medium text-earth-dark sm:hidden">Conversations</div>
          <button
            onClick={onNew}
            className="sm:flex-1 flex items-center justify-center gap-2 bg-bridge hover:bg-bridge-dark text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" />
            </svg>
            <span className="hidden sm:inline">New Chat</span>
          </button>
        </div>

        {/* Conversation list */}
        <div className="flex-1 overflow-y-auto p-2 min-h-0">
          {conversations.map((conv) => (
            <div
              key={conv.id}
              data-testid="conversation-item"
              className={`group flex items-center rounded-lg px-3 py-2 text-sm cursor-pointer mb-0.5 ${
                conv.id === currentId
                  ? 'bg-bridge/10 text-earth-dark font-medium'
                  : 'text-hills hover:bg-fog-dark hover:text-earth-dark'
              }`}
              onClick={() => onSelect(conv.id)}
            >
              <span className="truncate flex-1">{conv.title || 'New conversation'}</span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (window.confirm('Delete this conversation?')) onDelete(conv.id);
                }}
                className="hidden group-hover:block p-1 text-hills hover:text-bridge flex-shrink-0"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

// ─── Markdown helper ────────────────────────────────────────────

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

interface Embed { type: 'tweet' | 'card' | 'youtube' | 'pdf'; url: string; caption?: string }

function renderMarkdown(text: string): string {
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
function restyleBlocksOnAnswerStart(blocks: StreamingBlock[]): StreamingBlock[] {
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

const INITIAL_STREAMING_STATE: StreamingState = {
  isStreaming: false,
  blocks: [],
  mode: 'thinking',
  doneHtml: null,
  error: null,
};

function streamingReducer(state: StreamingState, action: StreamingAction): StreamingState {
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

    case 'DONE':
      return { ...state, doneHtml: action.html ?? null };

    case 'DONE_FETCHED':
      return { ...state, doneHtml: null };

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

// ─── Main ChatApp ───────────────────────────────────────────────
//
// Data flow:
//   mount → initial state from data attributes
//   user sends message → optimistic UI → POST /stream (SSE)
//   SSE events: chunk → streaming markdown, tool_start/result → tool cards
//   done event → swap streaming content with server-rendered HTML
//   sidebar click → fetch JSON → update messages + currentId
//   new chat → POST /create JSON → add to conversations, switch
//   delete → DELETE JSON → remove from conversations, switch to next

function ChatApp({
  conversations: initialConversations,
  currentConversationId: initialConversationId,
  messages: initialMessages,
  csrfToken,
  userInitial,
  isAdmin,
  needsGreeting: initialNeedsGreeting,
  needsRetry: initialNeedsRetry,
  retryContent: initialRetryContent,
  readingTopics,
}: ChatAppProps) {
  const [conversations, setConversations] = useState<Conversation[]>(initialConversations);
  const [currentId, setCurrentId] = useState(initialConversationId);
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [streaming, dispatch] = useReducer(streamingReducer, INITIAL_STREAMING_STATE);
  const { isStreaming, blocks: streamingBlocks, mode: streamingMode, doneHtml, error } = streaming;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [modelSelection, setModelSelection] = useState<ModelSelection>(getDefaultSelection());
  const [tokenUsages, setTokenUsages] = useState<Record<number, TokenUsage>>({});
  const [totalTokenUsage, setTotalTokenUsage] = useState<TokenUsage | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const greetingFetchedRef = useRef(false);
  const retryTriggeredRef = useRef(false);
  const wasStreamingRef = useRef(false);

  // Auto-scroll to bottom
  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  // Scroll once when streaming completes (isStreaming: true → false)
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) {
      scrollToBottom();
    }
    wasStreamingRef.current = isStreaming;
  }, [isStreaming, scrollToBottom]);

  // Scroll when messages change (initial load, conversation switch, greeting fetched)
  useEffect(() => {
    scrollToBottom();
  }, [messages.length, scrollToBottom]);

  // Fetch greeting for new conversations
  useEffect(() => {
    if (!initialNeedsGreeting || greetingFetchedRef.current) return;
    greetingFetchedRef.current = true;

    dispatch({ type: 'STREAM_START' });
    fetch(`/chat/conversations/${currentId}/messages/greeting`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'X-CSRF-Token': csrfToken,
      },
    })
      .then((res) => res.ok ? fetch(`/chat/conversations/${currentId}.json`, {
        headers: { 'Accept': 'application/json' },
      }) : Promise.reject('Greeting failed'))
      .then((res) => res.json())
      .then((data) => {
        setMessages(data.messages || []);
        if (data.conversation?.title) {
          setConversations((prev) =>
            prev.map((c) => c.id === currentId ? { ...c, title: data.conversation.title } : c)
          );
        }
      })
      .catch((err) => console.error('Greeting error:', err))
      .finally(() => dispatch({ type: 'STREAM_END' }));
  }, [initialNeedsGreeting, currentId, csrfToken]);

  // ─── Send message via SSE stream ────────────────────────────

  const sendMessage = useCallback(async (content: string, options?: { retry?: boolean }) => {
    const isRetry = options?.retry ?? false;

    // Abort any in-flight stream
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Optimistic UI: add user message (skip on retry — already in messages from page load)
    if (!isRetry) {
      const tempUserMsg: Message = {
        id: Date.now(),
        role: 'user',
        content,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, tempUserMsg]);
    }
    dispatch({ type: 'STREAM_START' });

    try {
      const params: Record<string, string> = { content };
      if (isRetry) params.retry = '1';
      if (isAdmin) {
        params.model = modelSelection.model;
        params.thinking_mode = modelSelection.thinkingMode;
      }

      const response = await fetch(`/chat/conversations/${currentId}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-CSRF-Token': csrfToken,
        },
        body: new URLSearchParams(params),
        signal: controller.signal,
      });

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
              // Refresh conversation to get persisted messages (with server-rendered html) + updated title
              try {
                const convRes = await fetch(`/chat/conversations/${currentId}.json`, {
                  headers: { 'Accept': 'application/json' },
                });
                const convData = await convRes.json();
                if (convData.messages) {
                  setMessages(convData.messages);
                  // Only clear doneHtml if fetched messages include the assistant response.
                  // Server persistence lag can cause the response to vanish otherwise.
                  const lastMsg = convData.messages[convData.messages.length - 1];
                  if (lastMsg && lastMsg.role === 'assistant') {
                    dispatch({ type: 'DONE_FETCHED' });
                  }
                }
                if (convData.conversation?.title) {
                  setConversations((prev) =>
                    prev.map((c) =>
                      c.id === currentId ? { ...c, title: convData.conversation.title, message_count: convData.conversation.message_count } : c
                    )
                  );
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
                // Store by message ID (will be set when done event arrives)
                setTokenUsages((prev) => ({ ...prev, [Date.now()]: usage }));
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
  }, [currentId, csrfToken]);

  // Auto-retry orphaned user message (page reload interrupted streaming)
  useEffect(() => {
    if (!initialNeedsRetry || retryTriggeredRef.current || !initialRetryContent) return;
    retryTriggeredRef.current = true;
    sendMessage(initialRetryContent, { retry: true });
  }, [initialNeedsRetry, initialRetryContent, sendMessage]);

  // ─── Conversation switching ─────────────────────────────────

  const selectConversation = useCallback(async (id: number) => {
    if (id === currentId) {
      setSidebarOpen(false);
      return;
    }

    // Abort any in-flight stream
    abortRef.current?.abort();
    dispatch({ type: 'RESET' });

    try {
      const res = await fetch(`/chat/conversations/${id}.json`, {
        headers: { 'Accept': 'application/json' },
      });
      const data = await res.json();
      setCurrentId(id);
      setMessages(data.messages || []);

      // Update URL without page reload
      window.history.pushState({}, '', `/chat/conversations/${id}`);
    } catch (err) {
      console.error('Failed to load conversation:', err);
    }
    setSidebarOpen(false);
  }, [currentId]);

  // ─── Hash navigation (#conv-{id}) ─────────────────────────────
  useHashSelection('conv', currentId, (id) => selectConversation(id));

  // ─── Create new conversation ────────────────────────────────

  const createConversation = useCallback(async () => {
    try {
      const res = await fetch('/chat/conversations', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
      });
      const data = await res.json();
      const newConv = data.conversation;
      setConversations((prev) => [newConv, ...prev]);
      setCurrentId(newConv.id);
      setMessages([]);
      dispatch({ type: 'RESET' });
      window.history.pushState({}, '', `/chat/conversations/${newConv.id}`);

      // Fetch greeting for new conversation (non-admin)
      if (data.needs_greeting) {
        dispatch({ type: 'STREAM_START' });
        fetch(`/chat/conversations/${newConv.id}/messages/greeting`, {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'X-CSRF-Token': csrfToken },
        })
          .then(() => fetch(`/chat/conversations/${newConv.id}.json`, {
            headers: { 'Accept': 'application/json' },
          }))
          .then((r) => r.json())
          .then((d) => {
            setMessages(d.messages || []);
            if (d.conversation?.title) {
              setConversations((prev) =>
                prev.map((c) => c.id === newConv.id ? { ...c, title: d.conversation.title } : c)
              );
            }
          })
          .catch((err) => console.error('Greeting error:', err))
          .finally(() => dispatch({ type: 'STREAM_END' }));
      }
    } catch (err) {
      console.error('Failed to create conversation:', err);
    }
    setSidebarOpen(false);
  }, [csrfToken]);

  // ─── Delete conversation ────────────────────────────────────

  const deleteConversation = useCallback(async (id: number) => {
    try {
      await fetch(`/chat/conversations/${id}`, {
        method: 'DELETE',
        headers: {
          'Accept': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
      });

      setConversations(prev => {
        const remaining = prev.filter((c) => c.id !== id);
        if (id === currentId) {
          if (remaining.length > 0) {
            selectConversation(remaining[0].id);
          } else {
            createConversation();
          }
        }
        return remaining;
      });
    } catch (err) {
      console.error('Failed to delete conversation:', err);
    }
  }, [currentId, csrfToken, selectConversation, createConversation]);

  // ─── Cleanup on unmount ─────────────────────────────────────

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Handle browser back/forward
  useEffect(() => {
    const handlePopState = () => {
      const match = window.location.pathname.match(/\/chat\/conversations\/(\d+)/);
      if (match) {
        selectConversation(parseInt(match[1], 10));
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [selectConversation]);

  // Reload Twitter widgets when done HTML is set
  useEffect(() => {
    if (doneHtml && window.twttr?.widgets) {
      setTimeout(() => window.twttr.widgets.load(), 100);
    }
  }, [doneHtml]);

  // ─── Current conversation title ─────────────────────────────

  const currentConv = conversations.find((c) => c.id === currentId);
  const title = currentConv?.title || 'Your Political AI Agent';

  // ─── Render ─────────────────────────────────────────────────

  return (
    <div className="flex h-full w-full overflow-hidden">
      <Sidebar
        conversations={conversations}
        currentId={currentId}
        onSelect={selectConversation}
        onNew={createConversation}
        onDelete={deleteConversation}
        sidebarOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      {/* Main chat area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Header */}
        <div className="px-3 sm:px-4 py-[3px] sm:py-2 border-b border-fog-dark flex items-center justify-between bg-white flex-shrink-0">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSidebarOpen(true)}
              className="sm:hidden p-2 -ml-2 text-hills hover:text-earth-dark translate-y-[2px]"
              aria-label="Open conversations"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 6h16M3 12h10" />
              </svg>
            </button>
            <span className="text-sm font-medium text-earth-dark truncate max-w-[200px] sm:max-w-none translate-y-[1px] sm:translate-y-0">
              {title}
            </span>
          </div>

          <div className="flex items-center gap-1">
            {isAdmin && (
              <ModelSelector isAdmin={isAdmin} onChange={setModelSelection} />
            )}
            <button
              onClick={createConversation}
              className="p-2 text-hills hover:text-earth-dark"
              title="New chat"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
            </button>
            <button
              onClick={() => {
                if (window.confirm('Delete this conversation?')) deleteConversation(currentId);
              }}
              className="p-2 text-hills hover:text-bridge"
              title="Delete conversation"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </div>
        </div>

        {/* Messages */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 min-h-0">
          {messages.map((msg, idx) => (
            <div key={msg.id} className={msg.role === 'assistant' ? 'max-w-[80%] group' : ''}>
              {msg.role === 'user' ? (
                <UserMessage content={msg.content} initial={userInitial} />
              ) : (
                <>
                  <AssistantMessage message={msg} isAdmin={isAdmin} />
                  <CopyBar
                    responseContent={msg.content}
                    inputContent={idx > 0 && messages[idx - 1]?.role === 'user' ? messages[idx - 1].content : undefined}
                    reasoningContent={
                      msg.metadata?.reasoning_traces
                        ? (msg.metadata.reasoning_traces as Array<{ type: string; content?: string }>)
                            .filter((t) => t.type === 'model_thinking' || t.type === 'reasoning')
                            .map((t) => t.content)
                            .filter(Boolean)
                            .join('\n\n') || undefined
                        : undefined
                    }
                  />
                  {isAdmin && tokenUsages[msg.id] && (
                    <TokenDisplay
                      isAdmin={isAdmin}
                      usage={tokenUsages[msg.id]}
                      totalUsage={totalTokenUsage}
                    />
                  )}
                </>
              )}
            </div>
          ))}

          {/* Streaming message */}
          {isStreaming && streamingBlocks.length > 0 && (
            <div className="max-w-[80%]">
              <StreamingMessage blocks={streamingBlocks} mode={streamingMode} />
            </div>
          )}

          {/* Done HTML — replaces streaming content with server-rendered version */}
          {doneHtml && !isStreaming && (
            <div className="max-w-[80%]" dangerouslySetInnerHTML={{ __html: doneHtml }} />
          )}

          {/* Loading dots */}
          {isStreaming && streamingBlocks.length === 0 && (
            <LoadingDots />
          )}

          {/* Error */}
          {error && (
            <div className="text-bridge text-sm bg-bridge/10 rounded p-2">
              {error}
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Topic suggestions — visible after greeting, before first user message */}
        <TopicSuggestions
          onSelect={sendMessage}
          visible={
            greetingFetchedRef.current &&
            messages.length === 1 &&
            messages[0]?.role === 'assistant' &&
            !isStreaming
          }
          readingTopics={readingTopics}
        />

        {/* Input */}
        <div>
          <MessageInput onSubmit={sendMessage} disabled={isStreaming} />
        </div>
      </div>
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

// Extend window for twttr
declare global {
  interface Window {
    twttr?: { widgets: { load: (el?: HTMLElement) => void }; ready: (fn: () => void) => void };
  }
}

function mountChatApp() {
  document.querySelectorAll('[data-react-component="ChatApp"]').forEach((el) => {
    if (el.hasAttribute('data-react-mounted')) return;
    el.setAttribute('data-react-mounted', 'true');

    const container = el as HTMLElement;
    const props: ChatAppProps = {
      conversations: JSON.parse(container.dataset.conversations || '[]'),
      currentConversationId: parseInt(container.dataset.currentConversationId || '0', 10),
      messages: JSON.parse(container.dataset.messages || '[]'),
      csrfToken: container.dataset.csrfToken || '',
      userInitial: container.dataset.userInitial || 'U',
      isAdmin: container.dataset.isAdmin === 'true',
      needsGreeting: container.dataset.needsGreeting === 'true',
      needsRetry: container.dataset.needsRetry === 'true',
      retryContent: container.dataset.retryContent || '',
      readingTopics: container.dataset.readingTopics ? JSON.parse(container.dataset.readingTopics) : undefined,
    };

    mountReactComponent(container, <ChatApp {...props} />, 'ChatApp');
  });
}

document.addEventListener('DOMContentLoaded', mountChatApp);
document.addEventListener('turbo:load', mountChatApp);
document.addEventListener('turbo:render', mountChatApp);

export { ChatApp, parseSSEChunk as parseSSEChunkExported, restyleBlocksOnAnswerStart, streamingReducer, INITIAL_STREAMING_STATE, StreamingMessage };
export type { ChatAppProps, Conversation, Message, ToolCard, SSEParseResult, StreamingBlock, StreamingState, StreamingAction };
