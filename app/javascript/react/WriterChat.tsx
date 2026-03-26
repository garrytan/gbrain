import React, { useState, useRef, useCallback, useEffect, useReducer } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { parseSSEChunk, StreamingMessage, streamingReducer, INITIAL_STREAMING_STATE, handleSSEEvent } from './shared/chatUtils';
import { WriterChatProps, PostContext, EditPlan, EditNote, Message, VoiceOption, ContextOption, VersionEntry, PostOrigin } from './writer-chat/types';
import { PROCESSING_STATUSES } from './types';
import { Spinner, TabButton } from './writer-chat/shared';
import { DraftPreview } from './writer-chat/DraftPreview';
import { ResearchView } from './writer-chat/ResearchView';
import { OutlineView } from './writer-chat/OutlineView';
import { PlanHistoryView } from './writer-chat/PlanHistoryView';
import { VersionModal } from './writer-chat/VersionModal';
import { ResizableDivider } from './writer-chat/ResizableDivider';
import { ImageWorkshopGrid, ImageWorkshopData } from './writer-chat/ImageWorkshopGrid';

// Check if a generation_status means a job is actively running.
// Covers both standard PROCESSING_STATUSES and dynamic writer_step_N_of_M statuses.
export function isActiveProcessing(status: string | null | undefined): boolean {
  if (!status) return false;
  if (PROCESSING_STATUSES.includes(status as any)) return true;
  return /^writer_step_\d+_of_\d+$/.test(status);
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
  versions: initialVersions,
  origin,
  postId,
  voiceSettings,
}: WriterChatProps) {
  // ─── Helpers ───
  const normalizeEditPlan = (plan: any): EditPlan | null => {
    if (!plan || plan.strategy == null) return null;
    return {
      strategy: plan.strategy || '',
      notes_summary: plan.notes_summary || '',
      edits: (plan.edits || []).map((e: any) => ({ ...e, status: e.status || 'pending' })),
    };
  };

  // ─── State ───
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [editPlan, setEditPlan] = useState<EditPlan | null>(initialPlan);
  const [imageWorkshop, setImageWorkshop] = useState<ImageWorkshopData | null>(
    post.image_workshop?.ai_images ? (post.image_workshop as ImageWorkshopData) : null
  );
  const hasBody = !!(post.body || post.body_html);
  const [activeTab, setActiveTab] = useState<'draft' | 'research' | 'outline' | 'notes' | 'images'>(hasBody ? 'draft' : 'outline');
  const [leftWidth, setLeftWidth] = useState(45); // percent
  const [mobileTab, setMobileTab] = useState<'chat' | 'content'>('chat');
  const [inputValue, setInputValue] = useState('');
  const [jobRunning, setJobRunning] = useState(initialJobRunning);
  const [stepInfo, setStepInfo] = useState<{ number: number; total: number; label: string } | null>(null);
  const [jobStartMs, setJobStartMs] = useState<number>(initialJobRunning ? Date.now() : 0);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [streaming, dispatch] = useReducer(streamingReducer, INITIAL_STREAMING_STATE);
  const [showSettings, setShowSettings] = useState(false);
  const [selectedVoiceId, setSelectedVoiceId] = useState<number | null>(voiceSettings?.overrideVoiceId ?? voiceSettings?.postVoiceId ?? null);
  const [selectedContextId, setSelectedContextId] = useState<number | null>(voiceSettings?.overrideContextId ?? voiceSettings?.postContextId ?? null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const [versions, setVersions] = useState<VersionEntry[]>(initialVersions);
  const [versionModal, setVersionModal] = useState<{ versionId: number; mode: 'view' | 'compare' } | null>(null);

  // ─── Slash command state ───
  const SLASH_COMMANDS = [
    { command: '/factcheck', description: 'Run fact check', message: 'Run a fact check on this post' },
    { command: '/synthesize', description: 'Synthesize versions', message: 'Synthesize the best of all versions' },
    { command: '/sources', description: 'Search for sources', message: 'Search for additional sources on this topic' },
    { command: '/rewrite', description: 'Full rewrite', message: 'Do a full quality rewrite of this post' },
    { command: '/revise', description: 'Revise a section', message: 'Help me revise a specific section' },
    { command: '/voice', description: 'Change voice & context', message: 'Show me the current voice and context settings' },
    { command: '/image', description: 'Workshop hero image', message: 'Help me create a featured image for this post' },
  ];
  const [showHelp, setShowHelp] = useState(false);
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [slashFilter, setSlashFilter] = useState('');
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const pendingSendRef = useRef<string | null>(null);

  const filteredCommands = SLASH_COMMANDS.filter(c =>
    c.command.startsWith('/' + slashFilter.toLowerCase())
  );

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const editPlanRef = useRef(editPlan);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);

  // Keep editPlanRef in sync so polling effect can read latest without re-subscribing
  useEffect(() => { editPlanRef.current = editPlan; }, [editPlan]);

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
          setEditPlan(normalizeEditPlan(data.edit_plan));
          setActiveTab('notes'); // Auto-switch to notes when plan arrives
        }
        if (data.image_workshop) {
          setImageWorkshop(data.image_workshop as ImageWorkshopData);
          if (data.image_workshop.status === 'images_ready') {
            setActiveTab('images');
          }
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
      let receivedDone = false;

      // html_ready timeout: scoped OUTSIDE the while loop so the reference
      // survives across reader.read() calls.
      let htmlReadyTimeout: ReturnType<typeof setTimeout> | null = null;
      const htmlReadyFallback = async () => {
        console.warn('[WriterChat] html_ready timeout — falling back to fetch');
        try {
          const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
            headers: { 'Accept': 'application/json' },
          });
          if (resp.ok) {
            const convData = await resp.json();
            if (convData.messages) {
              setMessages(convData.messages);
              dispatch({ type: 'DONE_FETCHED' });
            }
            if (convData.edit_plan) {
              setEditPlan(normalizeEditPlan(convData.edit_plan));
              setActiveTab('notes');
            }
            if (convData.image_workshop) {
              setImageWorkshop(convData.image_workshop as ImageWorkshopData);
              if (convData.image_workshop.status === 'images_ready') {
                setActiveTab('images');
              }
            }
          }
        } catch (fetchErr) {
          console.error('[WriterChat] html_ready fallback fetch failed:', fetchErr);
        }
      };

      const sseCallbacks = {
        onEditPlan: () => fetchLatestState(),
        onImageReview: () => fetchLatestState(),
        onDone: () => {
          htmlReadyTimeout = setTimeout(htmlReadyFallback, 5000);
        },
        onHtmlReady: async (data: { id?: number; html?: string; title?: string; token_usage?: Record<string, unknown>; error?: boolean }) => {
          if (htmlReadyTimeout) clearTimeout(htmlReadyTimeout);
          if (data.error) {
            await htmlReadyFallback();
            return;
          }
          if (data.html) {
            dispatch({ type: 'DONE_FETCHED' });
            try {
              const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
                headers: { 'Accept': 'application/json' },
              });
              if (resp.ok) {
                const convData = await resp.json();
                if (convData.messages) setMessages(convData.messages);
                if (convData.edit_plan) {
                  setEditPlan(normalizeEditPlan(convData.edit_plan));
                  setActiveTab('notes');
                }
                if (convData.image_workshop) {
                  setImageWorkshop(convData.image_workshop as ImageWorkshopData);
                  if (convData.image_workshop.status === 'images_ready') {
                    setActiveTab('images');
                  }
                }
              }
            } catch (fetchErr) {
              console.error('[WriterChat] post-html_ready refresh failed:', fetchErr);
            }
          }
        },
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        const result = parseSSEChunk(chunk, sseBuffer, sseEventType);
        sseBuffer = result.buffer;
        sseEventType = result.eventType;

        for (const event of result.events) {
          handleSSEEvent(event.event, event.data, dispatch, sseCallbacks);
          // Track done for stream recovery
          if (event.event === 'done' || event.event === 'html_ready') receivedDone = true;
        }
      }

      // Flush remaining buffer — pass same callbacks
      const final = parseSSEChunk('\n', sseBuffer, sseEventType);
      for (const evt of final.events) {
        handleSSEEvent(evt.event, evt.data, dispatch, sseCallbacks);
        if (evt.event === 'done' || evt.event === 'html_ready') receivedDone = true;
      }

      // If stream ended without done/html_ready, the connection dropped abnormally.
      // Recover: fetch latest state from server and unfreeze the UI.
      if (!receivedDone) {
        console.warn('[WriterChat] Stream ended without done event — recovering');
        dispatch({ type: 'ERROR', message: 'Response interrupted — reloading latest state...' });
        try {
          const resp = await fetch(`/chat/conversations/${conversationId}.json`, {
            headers: { 'Accept': 'application/json' },
          });
          if (resp.ok) {
            const convData = await resp.json();
            if (convData.messages) {
              setMessages(convData.messages);
              dispatch({ type: 'DONE_FETCHED' });
            }
            if (convData.edit_plan) {
              setEditPlan(normalizeEditPlan(convData.edit_plan));
            }
            if (convData.image_workshop) {
              setImageWorkshop(convData.image_workshop as ImageWorkshopData);
              if (convData.image_workshop.status === 'images_ready') {
                setActiveTab('images');
              }
            }
          }
        } catch (fetchErr) {
          console.error('[WriterChat] Recovery fetch failed:', fetchErr);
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
  // Track when execution was initiated so polling ignores stale terminal statuses
  const executeInitiatedAtRef = useRef<number>(0);

  const handleExecute = useCallback(async () => {
    if (!editPlan || jobRunning) return;

    setJobRunning(true);
    setActiveTab('notes'); // Show progress in Edit Plan tab
    executeInitiatedAtRef.current = Date.now();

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
        if (resp.status === 409) {
          // Already running — keep jobRunning true and let polling handle it
          return;
        }
        executeInitiatedAtRef.current = 0;
        setJobRunning(false);
        dispatch({ type: 'ERROR', message: data.error || 'Failed to start regeneration' });
        return;
      }
      // Execution started — record start time for elapsed timer
      setJobStartMs(Date.now());
      // Stay in Writer Chat — polling useEffect below will track progress
    } catch {
      executeInitiatedAtRef.current = 0;
      setJobRunning(false);
    }
  }, [editPlan, jobRunning, executeUrl, csrfToken]);

  // ─── Poll generation_status while job is running ───
  useEffect(() => {
    if (!jobRunning) {
      setStepInfo(null);
      setElapsedTime(0);
      return;
    }

    const poll = async () => {
      try {
        const resp = await fetch(`/admin/posts/${post.id}/generation_status`, {
          headers: { 'Accept': 'application/json' },
        });
        if (!resp.ok) return;
        const data = await resp.json();

        // Update step info for progress display
        if (data.step) {
          setStepInfo(data.step);
        }

        // Track server start time for accurate elapsed display
        if (data.async_job_started_at) {
          const serverStartMs = Date.parse(data.async_job_started_at);
          setJobStartMs(prev => prev !== serverStartMs ? serverStartMs : prev);
        }

        // Update edit plan card statuses based on step info (read from ref to avoid dep cycle)
        const currentPlan = editPlanRef.current;
        if (data.step && currentPlan) {
          const edits = currentPlan.edits || [];
          const updatedEdits = edits.map((edit, i) => ({
            ...edit,
            status: (i < data.step.number - 1 ? 'done'
                  : i === data.step.number - 1 ? 'executing'
                  : edit.status === 'failed' ? 'failed' : 'pending') as EditNote['status'],
          }));
          setEditPlan({ ...currentPlan, edits: updatedEdits });
        }

        // Job complete — only stop on explicit terminal statuses.
        // Don't stop on 'pending'/'manual' which may appear briefly before the job transitions.
        // Guard: ignore stale terminal statuses within 5s of execute click.
        // The race: we click Execute, setJobRunning(true), poll fires immediately,
        // but the POST hasn't committed yet so the server returns the OLD status ('generated').
        const TERMINAL_STATUSES = ['generated', 'edited', 'failed'];
        const msSinceExecute = executeInitiatedAtRef.current > 0
          ? Date.now() - executeInitiatedAtRef.current : Infinity;
        const isStaleTerminal = TERMINAL_STATUSES.includes(data.status) && msSinceExecute < 5000;
        if (TERMINAL_STATUSES.includes(data.status) && !isStaleTerminal) {
          executeInitiatedAtRef.current = 0;
          if (data.status === 'generated' || data.status === 'edited') {
            // Reload the page to refresh versions, post body, and plan state.
            // The job is done so there's no in-progress state to lose.
            window.location.reload();
            return;
          }
          setJobRunning(false);
        }
      } catch (err) {
        console.error('[WriterChat] Poll error:', err);
      }
    };

    // Poll immediately, then every 2s
    poll();
    const pollInterval = setInterval(poll, 2000);

    // Elapsed time ticker
    const timeInterval = setInterval(() => {
      if (jobStartMs > 0) {
        setElapsedTime(Math.floor((Date.now() - jobStartMs) / 1000));
      }
    }, 1000);

    return () => {
      clearInterval(pollInterval);
      clearInterval(timeInterval);
    };
  }, [jobRunning, post.id, jobStartMs]);

  // ─── Slash command helpers (must be before handleKeyDown) ───
  const selectSlashCommand = useCallback((message: string) => {
    setShowSlashMenu(false);
    setSlashFilter('');
    pendingSendRef.current = message;
    setInputValue(message);
  }, []);

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setInputValue(val);
    adjustTextarea();

    // Slash command detection — at position 0 or after whitespace
    const slashMatch = val.match(/(^|\s)\/(\S*)$/);
    if (slashMatch) {
      setShowSlashMenu(true);
      setSlashFilter(slashMatch[2]);
      setSlashSelectedIndex(0);
    } else {
      setShowSlashMenu(false);
    }
  }, [adjustTextarea]);

  // Auto-send after slash command or chip selection
  useEffect(() => {
    if (pendingSendRef.current && inputValue === pendingSendRef.current && !streaming.isStreaming) {
      pendingSendRef.current = null;
      sendMessage();
    }
  }, [inputValue, sendMessage, streaming.isStreaming]);

  // ─── Settings popover click-outside ───
  useEffect(() => {
    if (!showSettings) return;
    const handler = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setShowSettings(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showSettings]);

  const saveVoiceContext = useCallback(async (voiceId: number | null, contextId: number | null) => {
    setSelectedVoiceId(voiceId);
    setSelectedContextId(contextId);
    try {
      await fetch(`/chat/conversations/${conversationId}/update_metadata`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          voice_override_id: voiceId,
          context_override_id: contextId,
        }),
      });
    } catch { /* best effort — tool will read from conversation.metadata */ }
  }, [conversationId, csrfToken]);

  // ─── Handle Enter to send ───
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // Slash command menu navigation
    if (showSlashMenu && filteredCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashSelectedIndex(prev => Math.min(prev + 1, filteredCommands.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashSelectedIndex(prev => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        selectSlashCommand(filteredCommands[slashSelectedIndex].message);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowSlashMenu(false);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }, [sendMessage, showSlashMenu, filteredCommands, slashSelectedIndex, selectSlashCommand]);

  // ─── Format elapsed time ───
  const formatElapsed = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  // ─── Render helpers ───
  const renderMarkdown = (text: string) => {
    return DOMPurify.sanitize(marked.parse(text) as string);
  };

  const inputDisabled = streaming.isStreaming || jobRunning;
  const canExecute = editPlan && !jobRunning && !streaming.isStreaming;
  const planComplete = editPlan && editPlan.edits?.length > 0 && editPlan.edits.every(e => e.status === 'done');

  // ─── Suggestion chips ───
  const userMessageCount = messages.filter(m => m.role === 'user').length;
  const showChips = userMessageCount === 0 && !streaming.isStreaming;

  const SUGGESTION_CHIPS = [
    { label: 'Fact check', message: 'Run a fact check on this post', show: true },
    { label: 'Synthesize versions', message: 'Synthesize the best of all versions', show: (post as any).versions_count >= 1 || post.generation_tier != null },
    { label: 'Revise a section', message: 'Help me revise a specific section', show: !!post.generated_at },
    { label: 'Search for sources', message: 'Search for additional sources on this topic', show: true },
    { label: 'Full rewrite', message: 'Do a full quality rewrite of this post', show: !!post.generated_at },
  ].filter(c => c.show);

  const handleChipClick = useCallback((message: string) => {
    pendingSendRef.current = message;
    setInputValue(message);
  }, []);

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

      {/* ═══ GENERATION PROGRESS BANNER ═══ */}
      {jobRunning && (
        <div className="shrink-0 px-4 py-2.5 bg-earth-dark text-white flex items-center gap-3 border-b border-earth">
          <Spinner className="h-4 w-4 text-white" />
          <div className="flex items-center gap-2 flex-1 min-w-0">
            {/* Step progress segments */}
            {stepInfo && stepInfo.total > 0 && (
              <div className="flex gap-0.5">
                {Array.from({ length: stepInfo.total }, (_, i) => {
                  const segNum = i + 1;
                  return (
                    <div
                      key={i}
                      className={`w-5 h-1.5 rounded-sm ${
                        segNum < stepInfo.number ? 'bg-green-400' :
                        segNum === stepInfo.number ? 'bg-amber-400 animate-pulse' :
                        'bg-white/20'
                      }`}
                    />
                  );
                })}
              </div>
            )}
            <span className="text-sm font-medium truncate">
              {stepInfo && stepInfo.number > 0
                ? `Step ${stepInfo.number}/${stepInfo.total}: ${stepInfo.label}`
                : 'Generating...'}
            </span>
          </div>
          {elapsedTime > 0 && (
            <span className="text-xs opacity-70 tabular-nums">{formatElapsed(elapsedTime)}</span>
          )}
        </div>
      )}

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
            <div className="flex-1" />
            <button
              onClick={() => setShowHelp(true)}
              className="text-xs text-hills hover:text-earth-dark transition-colors flex items-center gap-1"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="10" strokeWidth="2"/>
                <path strokeLinecap="round" strokeWidth="2" d="M9.09 9a3 3 0 015.83 1c0 2-3 3-3 3"/>
                <circle cx="12" cy="17" r=".5" fill="currentColor"/>
              </svg>
              How to use
            </button>
            {/* Settings gear — voice & context */}
            {voiceSettings && (voiceSettings.availableVoices.length > 0 || voiceSettings.availableContexts.length > 0) && (
              <div className="relative" ref={settingsRef}>
                <button
                  onClick={() => setShowSettings(!showSettings)}
                  className="p-2 text-hills hover:text-earth-dark transition-colors rounded"
                  aria-label="Writer settings"
                  aria-expanded={showSettings}
                  title="Voice & context settings"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                      d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                    <circle cx="12" cy="12" r="3" strokeWidth="2" />
                  </svg>
                </button>
                {showSettings && (
                  <div className="absolute right-0 top-full mt-1 bg-white border border-fog-dark rounded-lg shadow-md p-3 space-y-3 w-56 z-50"
                       role="dialog" aria-label="Voice and context settings">
                    {voiceSettings.availableVoices.length > 0 && (
                      <div>
                        <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Voice</label>
                        <select
                          value={selectedVoiceId ?? ''}
                          onChange={(e) => {
                            const v = e.target.value ? Number(e.target.value) : null;
                            saveVoiceContext(v, selectedContextId);
                          }}
                          className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-bridge"
                        >
                          <option value="">Default voice</option>
                          {voiceSettings.availableVoices.map(v => (
                            <option key={v.id} value={v.id}>{v.name}{v.is_primary ? ' ★' : ''} — {v.owner_name}</option>
                          ))}
                        </select>
                      </div>
                    )}
                    {voiceSettings.availableContexts.length > 0 && (
                      <div>
                        <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Context</label>
                        <select
                          value={selectedContextId ?? ''}
                          onChange={(e) => {
                            const c = e.target.value ? Number(e.target.value) : null;
                            saveVoiceContext(selectedVoiceId, c);
                          }}
                          className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-bridge"
                        >
                          <option value="">Auto (from discovery)</option>
                          {voiceSettings.availableContexts.map(c => (
                            <option key={c.id} value={c.id}>{c.name}{c.is_global ? '' : ' (custom)'}</option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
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

          {/* Streaming indicator with progress messages */}
          {streaming.isStreaming && (() => {
            // Extract latest tool progress from streaming blocks
            const runningTool = [...streaming.blocks].reverse().find(
              b => b.type === 'tool' && b.tool.status === 'running' && b.tool.query
            );
            const progressMsg = runningTool?.type === 'tool' ? runningTool.tool.query : null;
            const toolName = runningTool?.type === 'tool' ? (runningTool.tool.displayName || runningTool.tool.name) : null;
            return (
              <div className="flex items-center gap-2 py-2">
                <div className="flex gap-1">
                  <span className="w-1.5 h-1.5 bg-hills rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                  <span className="w-1.5 h-1.5 bg-hills rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                  <span className="w-1.5 h-1.5 bg-hills rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                </div>
                {progressMsg && (
                  <span className="text-xs text-hills italic truncate max-w-[300px]">
                    {progressMsg}
                  </span>
                )}
                {!progressMsg && toolName && (
                  <span className="text-xs text-hills italic">
                    {toolName}...
                  </span>
                )}
              </div>
            );
          })()}

          {streaming.error && (
            <div className="bg-red-50 text-red-700 text-xs rounded-lg px-3 py-2">
              {streaming.error}
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Suggestion chips — shown before first user message */}
        {showChips && SUGGESTION_CHIPS.length > 0 && (
          <div className="shrink-0 px-4 pb-2 flex flex-wrap gap-2" role="group" aria-label="Quick actions">
            {SUGGESTION_CHIPS.map(chip => (
              <button
                key={chip.label}
                onClick={() => handleChipClick(chip.message)}
                className="px-3 py-2 text-sm rounded-full border border-fog-dark text-earth hover:bg-fog hover:border-bridge transition-colors whitespace-nowrap"
              >
                {chip.label}
              </button>
            ))}
          </div>
        )}

        {/* Input area */}
        <div className="shrink-0 border-t border-fog-dark/50 p-3 relative">
          {/* Slash command dropdown */}
          {showSlashMenu && filteredCommands.length > 0 && (
            <div className="absolute bottom-full left-3 right-3 mb-1 bg-white border border-fog-dark rounded-lg shadow-md overflow-hidden z-10"
                 role="listbox" aria-label="Slash commands">
              {filteredCommands.map((cmd, i) => (
                <button
                  key={cmd.command}
                  role="option"
                  aria-selected={i === slashSelectedIndex}
                  onMouseDown={(e) => { e.preventDefault(); selectSlashCommand(cmd.message); }}
                  className={`w-full text-left px-3 py-2 text-sm flex items-center gap-3 transition-colors ${
                    i === slashSelectedIndex ? 'bg-fog' : 'hover:bg-fog/50'
                  }`}
                >
                  <span className="font-medium text-earth-dark">{cmd.command}</span>
                  <span className="text-hills">{cmd.description}</span>
                </button>
              ))}
            </div>
          )}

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
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                onBlur={() => setTimeout(() => setShowSlashMenu(false), 200)}
                placeholder="Type a message or / for commands..."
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
      <div className={`${mobileTab === 'content' ? 'flex' : 'hidden'} md:flex flex-1 flex-col min-w-0 bg-white relative`}>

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
            badge={editPlan ? editPlan.edits.length : (versions.length > 0 ? versions.length : undefined)}
          >
            Plan / History
          </TabButton>
          {imageWorkshop?.ai_images?.length > 0 && (
            <TabButton
              active={activeTab === 'images'}
              onClick={() => setActiveTab('images')}
              badge={imageWorkshop.ai_images.filter((img: any) => img.status === 'ready').length}
            >
              Images
            </TabButton>
          )}
        </div>

        {/* Tab content */}
        <div className="flex-1 overflow-y-auto">
          {activeTab === 'draft' && <DraftPreview post={post} />}
          {activeTab === 'research' && <ResearchView research={research} />}
          {activeTab === 'outline' && <OutlineView outline={outline} />}
          {activeTab === 'images' && imageWorkshop?.ai_images && (
            <ImageWorkshopGrid
              data={imageWorkshop as ImageWorkshopData}
              onSelect={async (mediaId, index) => {
                try {
                  const resp = await fetch(`/chat/conversations/${conversationId}/select_workshop_image`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                    body: JSON.stringify({ media_id: mediaId, index })
                  });
                  if (resp.ok) {
                    setImageWorkshop(prev => prev ? { ...prev, selected_index: index } : prev);
                  }
                } catch (e) {
                  console.error('Failed to select image:', e);
                }
              }}
            />
          )}
          {activeTab === 'notes' && (
            <PlanHistoryView
              plan={editPlan}
              versions={versions}
              origin={origin}
              postId={postId}
              csrfToken={csrfToken}
              onViewVersion={(id) => setVersionModal({ versionId: id, mode: 'view' })}
              onCompareVersion={(id) => setVersionModal({ versionId: id, mode: 'compare' })}
            />
          )}
        </div>

        {/* Bottom action bar */}
        <div className="shrink-0 border-t border-fog-dark/50 px-4 py-3 bg-fog/20">
          <div className="flex items-center justify-between">
            <div className="text-xs text-hills">
              {post.generation_tier && (
                <span className="mr-2">
                  Last gen: <span className="font-medium text-earth">{{ quick: 'Quick', lfg: 'Opus 4.6', mega: 'Synthesis', lfg_mega: 'Opus→Synthesis', revise: 'Revise' }[post.generation_tier] || post.generation_tier}</span>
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

            {planComplete ? (
              <button
                onClick={() => window.location.href = `/admin/posts/${post.id}/writer_chat?new=1`}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold bg-earth-dark text-white hover:bg-earth shadow-sm hover:shadow transition-all duration-150"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" />
                </svg>
                Start New Chat
              </button>
            ) : (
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
                    {editPlan ? `Execute (${editPlan.edits?.length || 0} edits)` : hasBody ? 'Regenerate' : 'Apply Changes'}
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {/* Help panel — overlays right pane content */}
        {showHelp && (
          <div className="absolute inset-0 z-20 bg-white overflow-y-auto">
            <div className="p-5 max-w-lg mx-auto">
              <div className="flex justify-between items-center mb-4">
                <h2 className="font-display text-lg font-bold text-earth-dark">Writer Chat</h2>
                <button onClick={() => setShowHelp(false)} className="text-hills hover:text-earth-dark p-1 rounded-full hover:bg-fog transition-colors">
                  <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"/>
                  </svg>
                </button>
              </div>

              <p className="text-sm text-hills leading-relaxed mb-5">
                Ask anything about this post, or click a command to run it instantly.
              </p>

              <h3 className="text-xs uppercase tracking-wider text-hills font-medium mb-3">Commands</h3>

              <div className="space-y-1.5 mb-6">
                {SLASH_COMMANDS.map(cmd => (
                  <button
                    key={cmd.command}
                    className="w-full flex gap-3 items-center text-left rounded-lg px-3 py-2.5 hover:bg-fog/80 active:bg-fog transition-colors group cursor-pointer border border-transparent hover:border-fog-dark/30"
                    onClick={() => {
                      setShowHelp(false);
                      setInputValue(cmd.message);
                      pendingSendRef.current = cmd.message;
                    }}
                  >
                    <code className="bg-earth-dark text-white px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap min-w-[100px] text-center group-hover:bg-bridge transition-colors">{cmd.command}</code>
                    <span className="text-xs text-earth leading-relaxed flex-1">{
                      cmd.command === '/factcheck' ? 'Run a comprehensive fact check on every claim in the post.' :
                      cmd.command === '/synthesize' ? 'Combine the best of all prior versions into one definitive draft.' :
                      cmd.command === '/sources' ? 'Search for additional sources on this topic.' :
                      cmd.command === '/rewrite' ? 'Do a full quality rewrite of the entire post.' :
                      cmd.command === '/image' ? 'Workshop hero image concepts, generate options, and select a featured image.' :
                      cmd.command === '/voice' ? 'Show and change voice and context settings.' :
                      'Revise a specific section with editorial direction.'
                    }</span>
                    <svg className="w-4 h-4 text-hills/40 group-hover:text-bridge shrink-0 transition-colors" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5l7 7-7 7" />
                    </svg>
                  </button>
                ))}
              </div>

              <h3 className="text-xs uppercase tracking-wider text-hills font-medium mb-2">Tips</h3>
              <ul className="text-xs text-earth-mid leading-relaxed space-y-1.5 list-disc pl-4">
                <li>Type naturally — &ldquo;make the intro punchier&rdquo; works great.</li>
                <li>After the chat creates an edit plan, click <strong>Execute</strong> to apply it.</li>
                <li>Use the tabs above to see draft, research, outline, and edit plan.</li>
              </ul>
            </div>
          </div>
        )}
      </div>
      </div>{/* end split pane container */}

      {/* Version modal */}
      {versionModal && (
        <VersionModal
          versionId={versionModal.versionId}
          mode={versionModal.mode}
          versions={versions}
          postId={postId}
          csrfToken={csrfToken}
          onClose={() => setVersionModal(null)}
        />
      )}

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
        tldr_html: postData.tldr_html || '',
        image_caption: postData.image_caption || '',
        image_caption_html: postData.image_caption_html || '',
        generated_at: postData.generated_at,
        generation_status: postData.generation_status || 'pending',
        generation_tier: postData.generation_tier,
        channels: [],
        image_workshop: postData.image_workshop || undefined,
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
      editPlan: (() => {
        // Handle both namespaced (working_draft.edit_plan) and legacy (working_draft) formats
        const plan = postData.working_draft?.edit_plan || postData.working_draft;
        if (!plan?.strategy) return null;
        return {
          strategy: plan.strategy || '',
          notes_summary: plan.notes_summary || '',
          edits: (plan.edits || []).map((e: Record<string, unknown>) => ({
            ...e,
            status: e.status || 'pending',
          })),
        };
      })(),
      csrfToken: container.dataset.csrfToken || '',
      executeUrl: container.dataset.executeUrl || '',
      streamUrl: `/chat/conversations/${conversationId}/messages/stream`,
      backUrl: container.dataset.editUrl || '',
      isJobRunning: isActiveProcessing(postData.generation_status),
      versions: (postData.versions || []).map((v: Record<string, unknown>) => ({
        id: v.id,
        version_number: v.version_number,
        sub_version: v.sub_version,
        display_version: v.display_version,
        trigger: v.trigger,
        title: v.title,
        created_at: v.created_at,
        generated_at: v.generated_at,
        duration_ms: v.duration_ms,
        generation_tier: v.generation_tier,
        initiated_by: v.initiated_by,
        plan_summary: v.plan_summary,
        plan_strategy: v.plan_strategy,
        plan_edits_count: v.plan_edits_count || 0,
        edit_log: v.edit_log,
      })),
      origin: postData.origin || null,
      postId: postData.id,
      voiceSettings: (postData.available_voices || postData.available_contexts) ? {
        postVoiceId: postData.writing_voice_id || null,
        postContextId: postData.writing_context_id || null,
        overrideVoiceId: postData.voice_override_id || null,
        overrideContextId: postData.context_override_id || null,
        availableVoices: postData.available_voices || [],
        availableContexts: postData.available_contexts || [],
      } : undefined,
    };

    mountReactComponent(container, <WriterChat {...props} />, 'WriterChat');
  });
}

document.addEventListener('DOMContentLoaded', mountWriterChat);
document.addEventListener('turbo:load', mountWriterChat);
document.addEventListener('turbo:render', mountWriterChat);

export default WriterChat;
export type { WriterChatProps, PostContext, EditPlan, EditNote };
