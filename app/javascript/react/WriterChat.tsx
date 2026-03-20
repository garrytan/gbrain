import React, { useState, useRef, useCallback, useEffect, useReducer } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { parseSSEChunk, StreamingMessage, streamingReducer, INITIAL_STREAMING_STATE } from './shared/chatUtils';
import { WriterChatProps, PostContext, EditPlan, EditNote, Message } from './writer-chat/types';
import { Spinner, TabButton } from './writer-chat/shared';
import { DraftPreview } from './writer-chat/DraftPreview';
import { ResearchView } from './writer-chat/ResearchView';
import { OutlineView } from './writer-chat/OutlineView';
import { EditNotesView } from './writer-chat/EditPlanView';
import { ResizableDivider } from './writer-chat/ResizableDivider';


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
  const hasBody = !!(post.body || post.body_html);
  const [activeTab, setActiveTab] = useState<'draft' | 'research' | 'outline' | 'notes'>(hasBody ? 'draft' : 'outline');
  const [leftWidth, setLeftWidth] = useState(45); // percent
  const [mobileTab, setMobileTab] = useState<'chat' | 'content'>('chat');
  const [inputValue, setInputValue] = useState('');
  const [jobRunning, setJobRunning] = useState(initialJobRunning);
  const [streaming, dispatch] = useReducer(streamingReducer, INITIAL_STREAMING_STATE);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);

  // ─── Track user scroll position ───
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const handleScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      userScrolledUp.current = !atBottom;
    };
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => el.removeEventListener('scroll', handleScroll);
  }, []);

  // ─── Auto-scroll (only if user hasn't scrolled up) ───
  useEffect(() => {
    if (!userScrolledUp.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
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
    } catch (err) {
      console.error('[WriterChat] fetchLatestState failed:', err);
    }
  }, [conversationId]);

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
    userScrolledUp.current = false; // auto-scroll for new messages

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
            case 'reasoning_end':
              dispatch({ type: 'REASONING_END' });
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
              // Check if this was create_edit_plan — refresh the plan immediately
              if (data.name === 'mcp__writer__create_edit_plan' || data.name === 'create_edit_plan') {
                fetchLatestState();
              }
              break;
            }
            case 'done': {
              const html = (event.data as any).html;
              dispatch({ type: 'DONE', html });
              // Refresh messages + plan from server
              try {
                const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
                  headers: { 'Accept': 'application/json' },
                });
                if (resp.ok) {
                  const convData = await resp.json();
                  if (convData.messages) {
                    setMessages(convData.messages);
                    const lastMsg = convData.messages[convData.messages.length - 1];
                    if (lastMsg && lastMsg.role === 'assistant') {
                      dispatch({ type: 'DONE_FETCHED' });
                    }
                  }
                  if (convData.edit_plan) {
                    setEditPlan(convData.edit_plan);
                    setActiveTab('notes');
                  }
                }
              } catch (fetchErr) {
                console.error('[WriterChat] fetchLatestState failed:', fetchErr);
              }
              break;
            }
            case 'error':
              dispatch({ type: 'ERROR', message: (event.data as any).message || 'Stream error' });
              break;
          }
        }
      }

      // Flush remaining buffer
      const final = parseSSEChunk('\n', sseBuffer, sseEventType);
      for (const { event, data } of final.events) {
        if (event === 'done' && (data as any).html) {
          dispatch({ type: 'DONE', html: (data as any).html });
          // Refresh messages + plan from server (same as main done handler)
          try {
            const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
              headers: { 'Accept': 'application/json' },
            });
            if (resp.ok) {
              const convData = await resp.json();
              if (convData.messages) {
                setMessages(convData.messages);
                const lastMsg = convData.messages[convData.messages.length - 1];
                if (lastMsg && lastMsg.role === 'assistant') {
                  dispatch({ type: 'DONE_FETCHED' });
                }
              }
              if (convData.edit_plan) {
                setEditPlan(convData.edit_plan);
                setActiveTab('notes');
              }
            }
          } catch (fetchErr) {
            console.error('[WriterChat] fetchLatestState failed:', fetchErr);
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        dispatch({ type: 'ERROR', message: err instanceof Error ? err.message : 'Connection failed' });
      }
    } finally {
      dispatch({ type: 'STREAM_END' });
    }
  }, [inputValue, streaming.isStreaming, jobRunning, streamUrl, csrfToken, conversationId]);

  // ─── Execute plan ───
  const handleExecute = useCallback(async () => {
    if (!editPlan || jobRunning) return;

    setJobRunning(true);
    setActiveTab('notes'); // Show progress in Edit Plan tab

    try {
      const resp = await fetch(executeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
      });

      if (!resp.ok) {
        const data = await resp.json().catch(() => ({ error: 'Unknown error' }));
        setJobRunning(false);
        dispatch({ type: 'ERROR', message: data.error || 'Failed to start regeneration' });
      }
      // Stay in Writer Chat — polling useEffect below will track progress
    } catch {
      setJobRunning(false);
    }
  }, [editPlan, jobRunning, executeUrl, csrfToken]);

  // ─── Poll generation_status while job is running ───
  useEffect(() => {
    if (!jobRunning) return;

    const poll = async () => {
      try {
        const resp = await fetch(`/admin/posts/${post.id}/generation_status`, {
          headers: { 'Accept': 'application/json' },
        });
        if (!resp.ok) return;
        const data = await resp.json();

        // Update edit plan card statuses based on step info
        if (data.step && editPlan) {
          const updatedEdits = editPlan.edits.map((edit, i) => ({
            ...edit,
            status: (i < data.step.number - 1 ? 'done'
                  : i === data.step.number - 1 ? 'executing'
                  : edit.status === 'failed' ? 'failed' : 'pending') as EditNote['status'],
          }));
          setEditPlan({ ...editPlan, edits: updatedEdits });
        }

        // Job complete — stop polling
        if (data.status === 'generated' || data.status === 'failed') {
          setJobRunning(false);
          if (data.status === 'generated') {
            // Mark all edits as done
            if (editPlan) {
              setEditPlan({
                ...editPlan,
                edits: editPlan.edits.map(e => ({ ...e, status: 'done' as const })),
              });
            }
          }
        }
      } catch (err) {
        console.error('[WriterChat] Poll error:', err);
      }
    };

    const interval = setInterval(poll, 2000);
    return () => clearInterval(interval);
  }, [jobRunning, post.id, editPlan]);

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
    <div ref={containerRef} className="flex flex-col h-full bg-white overflow-hidden">

      {/* ═══ MOBILE TAB BAR ═══ */}
      <div className="shrink-0 flex md:hidden border-b border-fog-dark/50 bg-fog/20">
        <button
          onClick={() => setMobileTab('chat')}
          className={`flex-1 px-3 py-2.5 text-xs font-medium tracking-wide uppercase border-b-2 transition-colors ${
            mobileTab === 'chat' ? 'text-earth-dark border-earth-dark' : 'text-hills border-transparent'
          }`}
        >
          Chat
        </button>
        <button
          onClick={() => setMobileTab('content')}
          className={`flex-1 px-3 py-2.5 text-xs font-medium tracking-wide uppercase border-b-2 transition-colors ${
            mobileTab === 'content' ? 'text-earth-dark border-earth-dark' : 'text-hills border-transparent'
          }`}
        >
          Content
        </button>
      </div>

      {/* ═══ SPLIT PANE CONTAINER ═══ */}
      <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">

      {/* ═══ LEFT PANE: Writer Chat ═══ */}
      <div className={`${mobileTab === 'chat' ? 'flex' : 'hidden'} md:flex flex-col flex-1 md:flex-initial min-h-0 md:[width:var(--left-w)]`}
           style={{ '--left-w': `${leftWidth}%` } as React.CSSProperties}>

        {/* Chat header — desktop only */}
        <div className="shrink-0 px-4 py-2.5 border-b border-fog-dark/50 bg-fog/30 hidden md:block">
          <div className="flex items-center gap-2">
            <svg className="w-4 h-4 text-bridge" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
            </svg>
            <h2 className="text-sm font-semibold text-earth-dark">Writer Chat</h2>
          </div>
        </div>

        {/* Messages area */}
        <div ref={messagesContainerRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          {messages.map(msg => (
            <div key={msg.id} className={msg.role === 'user' ? 'flex justify-end' : ''}>
              {msg.role === 'user' ? (
                <div className="max-w-[85%] bg-fog text-earth-dark rounded-2xl px-4 py-2">
                  <div className="chat-message">
                    {msg.content.split('\n').map((line, i) => (
                      <div key={i}>{line || '\u00A0'}</div>
                    ))}
                  </div>
                </div>
              ) : msg.html ? (
                <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(msg.html) }} />
              ) : (
                <div className="chat-message text-earth-dark"
                     dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }} />
              )}
            </div>
          ))}

          {/* Streaming message — reuses ChatApp's StreamingMessage for collapsible thinking */}
          {streaming.isStreaming && streaming.blocks.length > 0 && (
            <StreamingMessage
              blocks={streaming.blocks}
              mode={streaming.mode}
            />
          )}

          {/* Done HTML — replaces streaming with server-rendered version */}
          {streaming.doneHtml && !streaming.isStreaming && (
            <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(streaming.doneHtml) }} />
          )}

          {/* Streaming indicator */}
          {streaming.isStreaming && streaming.blocks.length === 0 && (
            <div className="flex gap-1.5 py-2">
              <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
              <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
              <span className="w-2 h-2 bg-hills rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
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

      {/* ═══ DIVIDER — desktop only ═══ */}
      <div className="hidden md:block">
        <ResizableDivider onResize={handleResize} />
      </div>

      {/* ═══ RIGHT PANE: Post Content ═══ */}
      <div className={`${mobileTab === 'content' ? 'flex' : 'hidden'} md:flex flex-1 flex-col min-w-0 bg-white`}>

        {/* Tabs */}
        <div className="shrink-0 flex border-b border-fog-dark/50 bg-fog/20 px-2">
          {hasBody && (
            <TabButton active={activeTab === 'draft'} onClick={() => setActiveTab('draft')}>
              Draft
            </TabButton>
          )}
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
                  {hasBody ? 'Regenerate' : 'Apply Changes'}{editPlan ? ` (${editPlan.edits.length} edits)` : ''}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
      </div>{/* end split pane container */}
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
        briefing: typeof postData.research_briefing === 'object' ? postData.research_briefing : null,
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
        html: m.html as string | undefined,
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
