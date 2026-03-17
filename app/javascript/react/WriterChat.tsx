import React, { useState, useRef, useCallback, useEffect, useReducer } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { parseSSEChunk } from './ChatApp';

// ─── Types ──────────────────────────────────────────────────────

interface PostContext {
  id: number;
  title: string;
  subtitle: string;
  body: string;             // raw markdown body
  body_html: string;        // server-rendered HTML (via markdown_with_embeds)
  tldr: string;
  generated_at: string | null;
  generation_status: string;
  generation_tier: string | null;
  channels: string[];
}

interface OutlineSection {
  header: string;
  theme: string;
  key_points: string[];
  evidence_notes?: string[];
}

interface Outline {
  article_type: string;
  hook: string;
  closing: string;
  sections: OutlineSection[];
}

interface ResearchData {
  briefing: string;
  key_facts: string[];
  sources: Array<{ title: string; url: string; source_type: string }>;
}

interface EditNote {
  type: 'revise_section' | 'revise_full' | 'enhance_outline' | 'source_audit';
  section_index?: number;
  section_header?: string;
  editorial_notes?: string;
  research_context?: string;
  new_sources?: string[];
  status: 'pending' | 'executing' | 'done' | 'failed';
  error?: string;
}

interface EditPlan {
  strategy: string;
  notes_summary: string;
  edits: EditNote[];
}

interface Message {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  html?: string;
  created_at: string;
  metadata?: Record<string, unknown>;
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
  | { type: 'thinking'; content: string }
  | { type: 'tool'; tool: ToolCard }
  | { type: 'answer'; content: string };

interface WriterChatProps {
  post: PostContext;
  outline: Outline | null;
  research: ResearchData | null;
  conversationId: number;
  messages: Message[];
  editPlan: EditPlan | null;
  csrfToken: string;
  executeUrl: string;
  streamUrl: string;
  backUrl: string;             // URL to go back to post edit page
  isJobRunning: boolean;
}

// ─── Streaming Reducer ────────────────────────────────────────

interface StreamingState {
  isStreaming: boolean;
  blocks: StreamingBlock[];
  doneHtml: string | null;
  error: string | null;
}

type StreamingAction =
  | { type: 'STREAM_START' }
  | { type: 'CHUNK'; content: string }
  | { type: 'THINKING_START' }
  | { type: 'THINKING_CHUNK'; content: string }
  | { type: 'THINKING_BLOCK_END' }
  | { type: 'ANSWER_START' }
  | { type: 'TOOL_START'; name: string; displayName: string; query?: string }
  | { type: 'TOOL_QUERY'; name: string; query: string }
  | { type: 'TOOL_RESULT'; name: string; summary?: string; durationMs?: number }
  | { type: 'DONE'; html?: string }
  | { type: 'ERROR'; message: string }
  | { type: 'RESET' };

function streamingReducer(state: StreamingState, action: StreamingAction): StreamingState {
  switch (action.type) {
    case 'STREAM_START':
      return { isStreaming: true, blocks: [], doneHtml: null, error: null };
    case 'THINKING_START':
      return { ...state, blocks: [...state.blocks, { type: 'thinking', content: '' }] };
    case 'THINKING_CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last?.type === 'thinking') {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      }
      return { ...state, blocks };
    }
    case 'THINKING_BLOCK_END':
      return state;
    case 'ANSWER_START':
      return { ...state, blocks: [...state.blocks, { type: 'answer', content: '' }] };
    case 'CHUNK': {
      const blocks = [...state.blocks];
      const last = blocks[blocks.length - 1];
      if (last?.type === 'answer') {
        blocks[blocks.length - 1] = { ...last, content: last.content + action.content };
      } else {
        blocks.push({ type: 'answer', content: action.content });
      }
      return { ...state, blocks };
    }
    case 'TOOL_START':
      return {
        ...state,
        blocks: [...state.blocks, {
          type: 'tool',
          tool: { name: action.name, displayName: action.displayName, status: 'running', query: action.query }
        }]
      };
    case 'TOOL_QUERY': {
      const blocks = [...state.blocks];
      const toolBlock = [...blocks].reverse().find(b => b.type === 'tool' && (b as any).tool.name === action.name);
      if (toolBlock && toolBlock.type === 'tool') {
        (toolBlock as any).tool.query = action.query;
      }
      return { ...state, blocks };
    }
    case 'TOOL_RESULT': {
      const blocks = [...state.blocks];
      const toolBlock = [...blocks].reverse().find(b => b.type === 'tool' && (b as any).tool.name === action.name);
      if (toolBlock && toolBlock.type === 'tool') {
        const tool = (toolBlock as any).tool;
        tool.status = 'done';
        tool.summary = action.summary;
        tool.durationMs = action.durationMs;
      }
      return { ...state, blocks };
    }
    case 'DONE':
      return { ...state, isStreaming: false, doneHtml: action.html || null };
    case 'ERROR':
      return { ...state, isStreaming: false, error: action.message };
    case 'RESET':
      return { isStreaming: false, blocks: [], doneHtml: null, error: null };
    default:
      return state;
  }
}

// ─── Sub-components ────────────────────────────────────────────

function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

function TabButton({ active, onClick, children, badge }: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  badge?: number | string;
}) {
  return (
    <button
      onClick={onClick}
      className={`
        relative px-3 py-2.5 text-xs font-medium tracking-wide uppercase transition-all duration-150
        border-b-2 whitespace-nowrap
        ${active
          ? 'text-earth-dark border-earth-dark'
          : 'text-hills border-transparent hover:text-earth hover:border-fog-dark'
        }
      `}
    >
      {children}
      {badge !== undefined && (
        <span className={`
          ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1
          text-[10px] font-bold rounded-full
          ${active ? 'bg-earth-dark text-white' : 'bg-fog-dark text-hills'}
        `}>
          {badge}
        </span>
      )}
    </button>
  );
}

function ToolCardView({ tool }: { tool: ToolCard }) {
  const isRunning = tool.status === 'running';
  return (
    <div className={`
      flex items-center gap-2 px-3 py-2 rounded text-xs
      ${isRunning ? 'bg-blue-50 text-blue-700' : 'bg-fog/50 text-hills'}
    `}>
      {isRunning ? (
        <Spinner className="h-3 w-3 text-blue-500" />
      ) : (
        <svg className="h-3 w-3 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
        </svg>
      )}
      <span className="font-medium">{tool.displayName}</span>
      {tool.query && <span className="text-hills/60 truncate max-w-[200px]">"{tool.query}"</span>}
      {tool.durationMs !== undefined && (
        <span className="text-hills/50 ml-auto">{(tool.durationMs / 1000).toFixed(1)}s</span>
      )}
    </div>
  );
}

function EditNoteCard({ edit, index }: { edit: EditNote; index: number }) {
  const statusConfig: Record<string, { bg: string; label: string; icon: React.ReactNode }> = {
    pending: {
      bg: 'bg-fog',
      label: 'Pending',
      icon: <span className="w-2 h-2 rounded-full bg-hills/40" />,
    },
    executing: {
      bg: 'bg-blue-50',
      label: 'Executing...',
      icon: <Spinner className="h-3 w-3 text-blue-500" />,
    },
    done: {
      bg: 'bg-green-50',
      label: 'Done',
      icon: (
        <svg className="h-3.5 w-3.5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
        </svg>
      ),
    },
    failed: {
      bg: 'bg-red-50',
      label: 'Failed',
      icon: (
        <svg className="h-3.5 w-3.5 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
        </svg>
      ),
    },
  };

  const status = statusConfig[edit.status] || statusConfig.pending;
  const typeLabel = edit.type === 'revise_section' ? 'Revise'
    : edit.type === 'revise_full' ? 'Full Rewrite'
    : edit.type === 'enhance_outline' ? 'Outline'
    : edit.type === 'source_audit' ? 'Source Audit'
    : edit.type;

  return (
    <div className={`${status.bg} rounded-lg border border-fog-dark/50 overflow-hidden`}>
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-fog-dark/30">
        {status.icon}
        <span className="text-xs font-semibold text-earth-dark">
          {index + 1}. {typeLabel}
        </span>
        {edit.section_header && (
          <span className="text-xs text-hills">— {edit.section_header}</span>
        )}
        <span className={`
          ml-auto text-[10px] font-medium uppercase tracking-wider
          ${edit.status === 'done' ? 'text-green-700' : edit.status === 'failed' ? 'text-red-700' : 'text-hills'}
        `}>
          {status.label}
        </span>
      </div>
      {/* Body */}
      {edit.editorial_notes && (
        <div className="px-3 py-2">
          <p className="text-xs text-earth leading-relaxed">{edit.editorial_notes}</p>
        </div>
      )}
      {/* New sources */}
      {edit.new_sources && edit.new_sources.length > 0 && (
        <div className="px-3 py-2 border-t border-fog-dark/20">
          <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">New Sources</p>
          {edit.new_sources.map((src, i) => (
            <p key={i} className="text-xs text-earth/80">{src}</p>
          ))}
        </div>
      )}
      {/* Error */}
      {edit.error && (
        <div className="px-3 py-2 bg-red-50 border-t border-red-200">
          <p className="text-xs text-red-700">{edit.error}</p>
        </div>
      )}
    </div>
  );
}

// ─── Draft Preview ─────────────────────────────────────────────

function DraftPreview({ post }: { post: PostContext }) {
  return (
    <div className="p-5 max-w-none">
      {/* Channels */}
      {post.channels.length > 0 && (
        <div className="flex gap-1.5 mb-3">
          {post.channels.map(ch => (
            <span key={ch} className="text-[10px] font-medium uppercase tracking-wider text-hills bg-fog px-2 py-0.5 rounded">
              {ch}
            </span>
          ))}
        </div>
      )}

      {/* Title */}
      <h1 className="font-display text-2xl font-bold text-earth-dark leading-tight mb-1">
        {post.title}
      </h1>

      {/* Subtitle */}
      {post.subtitle && (
        <p className="text-sm text-hills mb-4">{post.subtitle}</p>
      )}

      {/* TLDR */}
      {post.tldr && (
        <div className="bg-fog/60 rounded px-3 py-2 mb-5 border-l-2 border-bridge/40">
          <p className="text-xs font-medium text-hills uppercase tracking-wide mb-0.5">TL;DR</p>
          <p className="text-sm text-earth leading-relaxed">{post.tldr}</p>
        </div>
      )}

      {/* Body */}
      <div
        className="prose prose-sm max-w-none text-earth
          prose-headings:text-earth-dark prose-headings:font-display
          prose-a:text-bridge prose-a:no-underline hover:prose-a:underline
          prose-blockquote:border-bridge/30 prose-blockquote:text-hills
          prose-strong:text-earth-dark"
        dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(post.body_html || post.body) }}
      />
    </div>
  );
}

// ─── Research Tab ──────────────────────────────────────────────

function ResearchView({ research }: { research: ResearchData | null }) {
  if (!research) {
    return (
      <div className="p-5 text-sm text-hills">
        No research data available for this post.
      </div>
    );
  }

  return (
    <div className="p-5 space-y-5">
      {/* Briefing */}
      {research.briefing && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Research Briefing</h3>
          <div
            className="prose prose-sm max-w-none text-earth"
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(research.briefing) as string) }}
          />
        </div>
      )}

      {/* Key Facts */}
      {research.key_facts.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Key Facts</h3>
          <ul className="space-y-1.5">
            {research.key_facts.map((fact, i) => (
              <li key={i} className="flex gap-2 text-sm text-earth">
                <span className="text-hills/50 text-xs mt-0.5 shrink-0">{i + 1}.</span>
                <span className="leading-relaxed">{fact}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Sources */}
      {research.sources.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-hills mb-2">Sources ({research.sources.length})</h3>
          <div className="space-y-2">
            {research.sources.map((src, i) => (
              <div key={i} className="flex items-start gap-2 text-sm">
                <span className="text-[10px] font-medium text-hills bg-fog px-1.5 py-0.5 rounded shrink-0 mt-0.5">
                  {src.source_type}
                </span>
                <div className="min-w-0">
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-earth hover:text-bridge transition-colors font-medium truncate block"
                  >
                    {src.title}
                  </a>
                  <p className="text-xs text-hills truncate">{src.url}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Outline Tab ───────────────────────────────────────────────

function OutlineView({ outline }: { outline: Outline | null }) {
  if (!outline) {
    return (
      <div className="p-5 text-sm text-hills">
        No outline available for this post.
      </div>
    );
  }

  return (
    <div className="p-5 space-y-4">
      {/* Meta */}
      <div className="flex items-center gap-3">
        <span className="text-[10px] font-medium uppercase tracking-wider text-hills bg-fog px-2 py-0.5 rounded">
          {outline.article_type}
        </span>
        <span className="text-xs text-hills">{outline.sections.length} sections</span>
      </div>

      {/* Hook */}
      <div className="bg-fog/60 rounded px-3 py-2 border-l-2 border-bridge/30">
        <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-0.5">Hook</p>
        <p className="text-sm text-earth">{outline.hook}</p>
      </div>

      {/* Sections */}
      <div className="space-y-3">
        {outline.sections.map((section, i) => (
          <div key={i} className="border border-fog-dark/40 rounded-lg overflow-hidden">
            <div className="flex items-center gap-2 px-3 py-2 bg-fog/40">
              <span className="text-[10px] font-bold text-hills/60 w-5 text-center">{i}</span>
              <h4 className="text-xs font-semibold text-earth-dark">{section.header || section.theme}</h4>
            </div>
            {section.key_points.length > 0 && (
              <div className="px-3 py-2 space-y-1">
                {section.key_points.map((point, j) => (
                  <p key={j} className="text-xs text-earth leading-relaxed flex gap-1.5">
                    <span className="text-hills/40 shrink-0">·</span>
                    {point}
                  </p>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Closing */}
      <div className="bg-fog/60 rounded px-3 py-2 border-l-2 border-hills/30">
        <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-0.5">Closing</p>
        <p className="text-sm text-earth">{outline.closing}</p>
      </div>
    </div>
  );
}

// ─── Edit Plan Tab ─────────────────────────────────────────────

function EditNotesView({ plan }: { plan: EditPlan | null }) {
  if (!plan) {
    return (
      <div className="p-5 flex flex-col items-center justify-center text-center h-full min-h-[200px]">
        <svg className="w-10 h-10 text-hills/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"
            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
        </svg>
        <p className="text-sm text-hills font-medium mb-1">No edit plan yet</p>
        <p className="text-xs text-hills/60 max-w-[240px]">
          Discuss the post in Writer Chat. When you're ready, the agent will create an edit plan here.
        </p>
      </div>
    );
  }

  const doneCount = plan.edits.filter(e => e.status === 'done').length;
  const totalCount = plan.edits.length;

  return (
    <div className="p-4 space-y-3">
      {/* Plan header */}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-earth-dark">{plan.notes_summary}</p>
          <p className="text-[10px] text-hills mt-0.5">
            Strategy: {plan.strategy} · {doneCount}/{totalCount} complete
          </p>
        </div>
      </div>

      {/* Progress bar */}
      {totalCount > 0 && (
        <div className="flex gap-0.5 h-1.5 rounded-full overflow-hidden bg-fog-dark/30">
          {plan.edits.map((edit, i) => (
            <div
              key={i}
              className={`flex-1 transition-all duration-500 ${
                edit.status === 'done' ? 'bg-green-500'
                : edit.status === 'executing' ? 'bg-blue-500 animate-pulse'
                : edit.status === 'failed' ? 'bg-red-500'
                : 'bg-fog-dark/40'
              }`}
            />
          ))}
        </div>
      )}

      {/* Edit cards */}
      <div className="space-y-2">
        {plan.edits.map((edit, i) => (
          <EditNoteCard key={i} edit={edit} index={i} />
        ))}
      </div>
    </div>
  );
}

// ─── Resizable Divider ─────────────────────────────────────────

function ResizableDivider({ onResize }: { onResize: (deltaX: number) => void }) {
  const isDragging = useRef(false);
  const lastX = useRef(0);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    isDragging.current = true;
    lastX.current = e.clientX;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      const delta = e.clientX - lastX.current;
      lastX.current = e.clientX;
      onResize(delta);
    };

    const handleMouseUp = () => {
      isDragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  }, [onResize]);

  return (
    <div
      onMouseDown={handleMouseDown}
      className="
        w-[5px] cursor-col-resize shrink-0
        bg-fog-dark/30 hover:bg-bridge/30 active:bg-bridge/50
        transition-colors duration-100
        relative group
      "
    >
      {/* Grip dots */}
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <span className="w-1 h-1 rounded-full bg-hills/40" />
        <span className="w-1 h-1 rounded-full bg-hills/40" />
        <span className="w-1 h-1 rounded-full bg-hills/40" />
      </div>
    </div>
  );
}

// ─── Main WriterChat Component ─────────────────────────────────

function WriterChat({
  post,
  outline,
  research,
  conversationId,
  messages: initialMessages,
  editPlan: initialPlan,
  csrfToken,
  executeUrl,
  streamUrl,
  backUrl,
  isJobRunning: initialJobRunning,
}: WriterChatProps) {
  // ─── State ───
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [editPlan, setEditPlan] = useState<EditPlan | null>(initialPlan);
  const [activeTab, setActiveTab] = useState<'draft' | 'research' | 'outline' | 'notes'>('draft');
  const [leftWidth, setLeftWidth] = useState(45); // percent
  const [inputValue, setInputValue] = useState('');
  const [jobRunning, setJobRunning] = useState(initialJobRunning);
  const [streaming, dispatch] = useReducer(streamingReducer, {
    isStreaming: false,
    blocks: [],
    doneHtml: null,
    error: null,
  });

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // ─── Auto-scroll ───
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streaming.blocks]);

  // ─── Resize handler ───
  const handleResize = useCallback((deltaX: number) => {
    if (!containerRef.current) return;
    const containerWidth = containerRef.current.offsetWidth;
    const pctDelta = (deltaX / containerWidth) * 100;
    setLeftWidth(prev => Math.max(25, Math.min(75, prev + pctDelta)));
  }, []);

  // ─── Textarea auto-resize ───
  const adjustTextarea = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
  }, []);

  // ─── Send message (SSE stream) ───
  const sendMessage = useCallback(async () => {
    const content = inputValue.trim();
    if (!content || streaming.isStreaming || jobRunning) return;

    // Add optimistic user message
    const tempMsg: Message = {
      id: Date.now(),
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    };
    setMessages(prev => [...prev, tempMsg]);
    setInputValue('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    dispatch({ type: 'STREAM_START' });

    try {
      const response = await fetch(streamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'text/event-stream',
        },
        body: JSON.stringify({ content }),
      });

      if (!response.ok || !response.body) {
        dispatch({ type: 'ERROR', message: 'Failed to connect' });
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      let sseEventType: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        const result = parseSSEChunk(chunk, sseBuffer, sseEventType);
        sseBuffer = result.buffer;
        sseEventType = result.eventType;

        for (const event of result.events) {
          switch (event.event) {
            case 'thinking_start':
              dispatch({ type: 'THINKING_START' });
              break;
            case 'thinking_chunk':
              dispatch({ type: 'THINKING_CHUNK', content: (event.data as any).content || '' });
              break;
            case 'thinking_block_end':
              dispatch({ type: 'THINKING_BLOCK_END' });
              break;
            case 'answer_start':
              dispatch({ type: 'ANSWER_START' });
              break;
            case 'chunk':
              dispatch({ type: 'CHUNK', content: (event.data as any).content || '' });
              break;
            case 'tool_start':
              dispatch({
                type: 'TOOL_START',
                name: (event.data as any).name,
                displayName: (event.data as any).display_name || (event.data as any).name,
                query: (event.data as any).query,
              });
              break;
            case 'tool_query':
              dispatch({ type: 'TOOL_QUERY', name: (event.data as any).name, query: (event.data as any).query });
              break;
            case 'tool_result': {
              const data = event.data as any;
              dispatch({ type: 'TOOL_RESULT', name: data.name, summary: data.summary, durationMs: data.duration_ms });
              // Check if this was create_edit_plan — refresh the plan
              if (data.name === 'mcp__writer__create_edit_plan' || data.name === 'create_edit_plan') {
                // Plan was saved to conversation.working_draft by the tool
                // We'll fetch the updated plan after the stream completes
              }
              break;
            }
            case 'done': {
              const html = (event.data as any).html;
              dispatch({ type: 'DONE', html });
              // Refresh messages + plan from server
              fetchLatestState();
              break;
            }
            case 'error':
              dispatch({ type: 'ERROR', message: (event.data as any).message || 'Stream error' });
              break;
          }
        }
      }
    } catch (err) {
      dispatch({ type: 'ERROR', message: err instanceof Error ? err.message : 'Connection failed' });
    }
  }, [inputValue, streaming.isStreaming, jobRunning, streamUrl, csrfToken]);

  // ─── Fetch latest messages + plan ───
  const fetchLatestState = useCallback(async () => {
    try {
      const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
        headers: { 'Accept': 'application/json' },
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data.messages) setMessages(data.messages);
        if (data.edit_plan) {
          setEditPlan(data.edit_plan);
          setActiveTab('notes'); // Auto-switch to notes when plan arrives
        }
      }
    } catch {
      // Silent fail — non-critical refresh
    }
  }, [conversationId]);

  // ─── Execute plan ───
  const handleExecute = useCallback(async () => {
    if (!editPlan || jobRunning) return;

    setJobRunning(true);

    try {
      const resp = await fetch(executeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
      });

      if (resp.ok) {
        // Navigate to post edit page where AdminBar shows progress
        window.location.href = backUrl;
      } else {
        const data = await resp.json().catch(() => ({ error: 'Unknown error' }));
        setJobRunning(false);
        alert(data.error || 'Failed to start regeneration');
      }
    } catch {
      setJobRunning(false);
    }
  }, [editPlan, jobRunning, executeUrl, csrfToken, backUrl]);

  // ─── Handle Enter to send ───
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }, [sendMessage]);

  // ─── Render helpers ───
  const renderMarkdown = (text: string) => {
    return DOMPurify.sanitize(marked.parse(text) as string);
  };

  const inputDisabled = streaming.isStreaming || jobRunning;
  const canExecute = editPlan && !jobRunning && !streaming.isStreaming;

  // ─── Layout ──────────────────────────────────────────────────

  return (
    <div ref={containerRef} className="flex h-full bg-white overflow-hidden">

      {/* ═══ LEFT PANE: Writer Chat ═══ */}
      <div className="flex flex-col" style={{ width: `${leftWidth}%` }}>

        {/* Chat header */}
        <div className="shrink-0 px-4 py-2.5 border-b border-fog-dark/50 bg-fog/30">
          <div className="flex items-center gap-2">
            <svg className="w-4 h-4 text-bridge" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
            </svg>
            <h2 className="text-sm font-semibold text-earth-dark">Writer Chat</h2>
          </div>
        </div>

        {/* Messages area */}
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          {messages.map(msg => (
            <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`
                max-w-[85%] rounded-lg px-3 py-2
                ${msg.role === 'user'
                  ? 'bg-earth-dark text-white text-sm'
                  : 'bg-fog/60 text-earth text-sm'
                }
              `}>
                {msg.html ? (
                  <div className="chat-message" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(msg.html) }} />
                ) : (
                  <div className="chat-message" dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }} />
                )}
              </div>
            </div>
          ))}

          {/* Streaming message */}
          {streaming.isStreaming && streaming.blocks.length > 0 && (
            <div className="flex justify-start">
              <div className="max-w-[85%] rounded-lg px-3 py-2 bg-fog/60 text-earth text-sm space-y-2">
                {streaming.blocks.map((block, i) => {
                  if (block.type === 'thinking') {
                    return (
                      <div key={i} className="text-xs text-hills/60 italic border-l-2 border-hills/20 pl-2">
                        {block.content || <Spinner className="h-3 w-3 inline" />}
                      </div>
                    );
                  }
                  if (block.type === 'tool') {
                    return <ToolCardView key={i} tool={block.tool} />;
                  }
                  if (block.type === 'answer') {
                    return (
                      <div key={i} className="chat-message" dangerouslySetInnerHTML={{ __html: renderMarkdown(block.content) }} />
                    );
                  }
                  return null;
                })}
              </div>
            </div>
          )}

          {/* Streaming indicator */}
          {streaming.isStreaming && streaming.blocks.length === 0 && (
            <div className="flex justify-start">
              <div className="bg-fog/60 rounded-lg px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-hills/50 animate-bounce" style={{ animationDelay: '0ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-hills/50 animate-bounce" style={{ animationDelay: '150ms' }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-hills/50 animate-bounce" style={{ animationDelay: '300ms' }} />
                </div>
              </div>
            </div>
          )}

          {streaming.error && (
            <div className="bg-red-50 text-red-700 text-xs rounded-lg px-3 py-2">
              {streaming.error}
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Input area */}
        <div className="shrink-0 border-t border-fog-dark/50 p-3">
          {jobRunning ? (
            <div className="flex items-center gap-2 px-3 py-2 bg-fog/50 rounded-lg text-sm text-hills">
              <Spinner className="h-4 w-4 text-bridge" />
              <span>Edits executing in background... Return to post to see progress.</span>
            </div>
          ) : (
            <div className="flex gap-2">
              <textarea
                ref={textareaRef}
                value={inputValue}
                onChange={(e) => { setInputValue(e.target.value); adjustTextarea(); }}
                onKeyDown={handleKeyDown}
                placeholder="Discuss the post — suggest changes, ask questions, paste sources..."
                disabled={inputDisabled}
                rows={1}
                className="
                  flex-1 resize-none rounded-lg border border-fog-dark bg-white
                  px-3 py-2 text-sm text-earth placeholder:text-hills/40
                  focus:outline-none focus:border-bridge focus:ring-1 focus:ring-bridge/20
                  disabled:opacity-50 disabled:cursor-not-allowed
                "
              />
              <button
                onClick={sendMessage}
                disabled={inputDisabled || !inputValue.trim()}
                className="
                  shrink-0 px-3 py-2 rounded-lg bg-earth-dark text-white text-sm font-medium
                  hover:bg-earth transition-colors
                  disabled:opacity-30 disabled:cursor-not-allowed
                "
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                    d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ═══ DIVIDER ═══ */}
      <ResizableDivider onResize={handleResize} />

      {/* ═══ RIGHT PANE: Post Content ═══ */}
      <div className="flex-1 flex flex-col min-w-0 bg-white">

        {/* Tabs */}
        <div className="shrink-0 flex border-b border-fog-dark/50 bg-fog/20 px-2">
          <TabButton active={activeTab === 'draft'} onClick={() => setActiveTab('draft')}>
            Draft
          </TabButton>
          <TabButton active={activeTab === 'research'} onClick={() => setActiveTab('research')}>
            Research
          </TabButton>
          <TabButton active={activeTab === 'outline'} onClick={() => setActiveTab('outline')}>
            Outline
          </TabButton>
          <TabButton
            active={activeTab === 'notes'}
            onClick={() => setActiveTab('notes')}
            badge={editPlan ? editPlan.edits.length : undefined}
          >
            Edit Plan
          </TabButton>
        </div>

        {/* Tab content */}
        <div className="flex-1 overflow-y-auto">
          {activeTab === 'draft' && <DraftPreview post={post} />}
          {activeTab === 'research' && <ResearchView research={research} />}
          {activeTab === 'outline' && <OutlineView outline={outline} />}
          {activeTab === 'notes' && <EditNotesView plan={editPlan} />}
        </div>

        {/* Bottom action bar */}
        <div className="shrink-0 border-t border-fog-dark/50 px-4 py-3 bg-fog/20">
          <div className="flex items-center justify-between">
            <div className="text-xs text-hills">
              {post.generation_tier && (
                <span className="mr-2">
                  Last gen: <span className="font-medium text-earth">{post.generation_tier.toUpperCase()}</span>
                </span>
              )}
              {post.generated_at && (
                <span>
                  {new Date(post.generated_at).toLocaleDateString('en-US', {
                    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
                  })}
                </span>
              )}
            </div>

            <button
              onClick={handleExecute}
              disabled={!canExecute}
              className={`
                inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold
                transition-all duration-150
                ${canExecute
                  ? 'bg-bridge text-white hover:bg-bridge-dark shadow-sm hover:shadow active:shadow-none'
                  : 'bg-fog-dark/30 text-hills/50 cursor-not-allowed'
                }
              `}
            >
              {jobRunning ? (
                <>
                  <Spinner className="h-4 w-4" />
                  Executing...
                </>
              ) : (
                <>
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                      d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  Regenerate{editPlan ? ` (${editPlan.edits.length} edits)` : ''}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Mount ────────────────────────────────────────────────────

function mountWriterChat() {
  document.querySelectorAll('[data-react-component="WriterChat"]').forEach((el) => {
    if (el.hasAttribute('data-react-mounted')) return;
    el.setAttribute('data-react-mounted', 'true');

    const container = el as HTMLElement;
    const postData = JSON.parse(container.dataset.post || '{}');
    const conversationId = parseInt(container.dataset.conversationId || '0', 10);
    const messages = JSON.parse(container.dataset.messages || '[]');

    const props: WriterChatProps = {
      post: {
        id: postData.id,
        title: postData.title || '',
        subtitle: postData.subtitle || '',
        body: postData.body || '',
        body_html: postData.body_html || '',
        tldr: postData.tldr || '',
        generated_at: postData.generated_at,
        generation_status: postData.generation_status || 'pending',
        generation_tier: postData.generation_tier,
        channels: [],
      },
      outline: postData.outline ? {
        article_type: postData.outline.article_type || '',
        hook: postData.outline.hook || '',
        closing: postData.outline.closing || '',
        sections: (postData.outline.sections || []).map((s: Record<string, unknown>) => ({
          header: s.header || '',
          theme: s.theme || '',
          key_points: s.key_points || [],
          evidence_notes: s.evidence_notes || [],
        })),
      } : null,
      research: postData.research_briefing ? {
        briefing: postData.research_briefing || '',
        key_facts: postData.research_context?.key_facts || [],
        sources: (postData.sources || []).map((s: Record<string, string>) => ({
          title: s.title || '',
          url: s.url || '',
          source_type: 'article',
        })),
      } : null,
      conversationId,
      messages: messages.map((m: Record<string, unknown>) => ({
        id: m.id,
        role: m.role,
        content: m.content || '',
        created_at: m.created_at || '',
        metadata: m.metadata || {},
      })),
      editPlan: postData.working_draft ? {
        strategy: postData.working_draft.strategy || '',
        notes_summary: postData.working_draft.notes_summary || '',
        edits: (postData.working_draft.edits || []).map((e: Record<string, unknown>) => ({
          ...e,
          status: e.status || 'pending',
        })),
      } : null,
      csrfToken: container.dataset.csrfToken || '',
      executeUrl: container.dataset.executeUrl || '',
      streamUrl: `/chat/conversations/${conversationId}/messages/stream`,
      backUrl: container.dataset.editUrl || '',
      isJobRunning: postData.generation_status === 'generating',
    };

    mountReactComponent(container, <WriterChat {...props} />, 'WriterChat');
  });
}

document.addEventListener('DOMContentLoaded', mountWriterChat);
document.addEventListener('turbo:load', mountWriterChat);
document.addEventListener('turbo:render', mountWriterChat);

export default WriterChat;
export type { WriterChatProps, PostContext, EditPlan, EditNote };
