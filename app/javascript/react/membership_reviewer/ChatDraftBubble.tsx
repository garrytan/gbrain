import React, { useState, useEffect, useRef } from 'react';

// ─── State Machine ─────────────────────────────────────────────
//
//   NO_OUTREACH  ──(generate clicked)──▶  GENERATING
//   GENERATING   ──(poll completes)──▶    DRAFT_READY
//   DRAFT_READY  ──(admin sends)──▶       AWAITING_REPLY
//   AWAITING_REPLY ──(inbound msg)──▶     REPLY_RECEIVED
//   REPLY_RECEIVED ──(generate clicked)──▶ GENERATING
//
//   Visual:
//     no_outreach:    dashed gray border, "Ready to start outreach"
//     generating:     amber border, spinner + elapsed timer
//     draft_ready:    dashed blue border, editable subject + body
//     awaiting_reply: dashed gray border, "Awaiting reply · 2d"
//     reply_received: dashed gray border, "New reply received"
//

export type ChatDraftState = 'no_outreach' | 'generating' | 'draft_ready' | 'awaiting_reply' | 'reply_received';

interface ChatDraftBubbleProps {
  state: ChatDraftState;
  stepLabel: string;
  lastSentAt: string | null;
  editSubject: string;
  editBody: string;
  onEditSubject: (val: string) => void;
  onEditBody: (val: string) => void;
  onGenerateWithCorrections: (corrections: string) => void;
  onGenerate: () => void;
  onSend: () => void;
  onDelete?: () => void;
  onSimulateReply?: (body: string) => void;
  emailStatus?: string | null;
  loadingAction: string | null;
  autosaveStatus: 'idle' | 'saving' | 'saved';
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

/** Corrections textarea — self-contained with Enter to submit, Escape to close */
function CorrectionsArea({
  onSubmit, loadingAction,
}: { onSubmit: (corrections: string) => void; loadingAction: string | null }) {
  const [corrections, setCorrections] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { ref.current?.focus(); }, []);

  const handleSubmit = () => {
    onSubmit(corrections || '');
  };

  return (
    <div className="mt-2 p-2 border border-blue-200 rounded bg-blue-50/50">
      <label className="text-xs text-gray-500 block mb-0.5">Instructions for generation</label>
      <textarea
        ref={ref}
        value={corrections}
        onChange={e => setCorrections(e.target.value.slice(0, 500))}
        placeholder="e.g. Ask about their housing policy work, reference their background in tech..."
        className="w-full p-2 border border-blue-200 rounded text-sm bg-white resize-none min-h-[60px]"
        maxLength={500}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit(); }
          if (e.key === 'Escape') { e.preventDefault(); setCorrections(''); }
        }}
      />
      <div className="flex gap-1.5 mt-1.5 items-center">
        <button
          onClick={handleSubmit}
          disabled={!!loadingAction}
          className="px-2.5 py-1 text-xs rounded border-0 bg-blue-600 text-white font-medium cursor-pointer"
        >
          {corrections ? 'Generate with instructions' : 'Generate'}
        </button>
        <span className="text-[10px] text-gray-400 ml-auto">{corrections.length}/500</span>
      </div>
    </div>
  );
}

/** Dev-only: simulate a reply (only shown on localhost) */
function SimulateReplyInline({
  onSimulateReply, loadingAction,
}: { onSimulateReply: (body: string) => void; loadingAction: string | null }) {
  const [showForm, setShowForm] = useState(false);
  const [body, setBody] = useState('');

  if (!showForm) {
    return (
      <button
        onClick={() => { setShowForm(true); setBody(''); }}
        disabled={loadingAction === 'simulate_reply'}
        className="mt-2 px-2.5 py-1 text-xs border border-dashed border-orange-300 rounded bg-orange-50 text-orange-600 cursor-pointer"
      >
        {loadingAction === 'simulate_reply' ? 'Simulating...' : 'Simulate Reply'}
      </button>
    );
  }

  return (
    <div className="mt-2 p-2 border border-dashed border-orange-300 rounded bg-orange-50/50">
      <textarea
        value={body}
        onChange={e => setBody(e.target.value)}
        placeholder="Type a simulated reply from the applicant..."
        className="w-full p-2 border border-orange-200 rounded text-sm bg-white resize-none min-h-[80px]"
      />
      <div className="flex gap-1.5 mt-1.5">
        <button
          onClick={() => {
            onSimulateReply(body || 'Thanks for reaching out! This is a simulated reply.');
            setShowForm(false);
            setBody('');
          }}
          disabled={loadingAction === 'simulate_reply'}
          className="px-2.5 py-1 text-xs rounded border-0 bg-orange-500 text-white font-medium cursor-pointer"
        >
          Send Simulated Reply
        </button>
        <button
          onClick={() => { setShowForm(false); setBody(''); }}
          className="px-2.5 py-1 text-xs rounded border border-gray-300 bg-white text-gray-500 cursor-pointer"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ChatDraftBubble({
  state, stepLabel: label, lastSentAt,
  editSubject, editBody, onEditSubject, onEditBody,
  onGenerateWithCorrections, onGenerate, onSend, onDelete, onSimulateReply,
  emailStatus, loadingAction, autosaveStatus,
}: ChatDraftBubbleProps) {
  const [showInstructions, setShowInstructions] = useState(false);
  const [generatingElapsed, setGeneratingElapsed] = useState(0);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  // Treat as generating when the generate action is in-flight, even if backend
  // hasn't updated the draft status yet. This gives instant visual feedback.
  const effectiveState = (loadingAction === 'generate_outreach' && state !== 'generating')
    ? 'generating' : state;

  // Elapsed timer for generating state
  useEffect(() => {
    if (effectiveState !== 'generating') { setGeneratingElapsed(0); return; }
    setGeneratingElapsed(0);
    const timer = window.setInterval(() => setGeneratingElapsed(prev => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [effectiveState]);

  // Auto-resize body textarea
  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.style.height = 'auto';
      bodyRef.current.style.height = bodyRef.current.scrollHeight + 'px';
    }
  }, [editBody]);

  const isDev = typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location?.hostname);
  const showDelete = onDelete && emailStatus && ['generating', 'generated', 'pending', 'failed', 'approved'].includes(emailStatus);

  // ── NO_OUTREACH ──
  if (effectiveState === 'no_outreach') {
    return (
      <div data-testid="chat-draft-bubble">
        <div className="rounded-lg px-3 py-3 border-2 border-dashed border-gray-300 bg-gray-50/30">
          <div className="text-sm text-gray-500">Ready to start outreach</div>
          <div className="flex items-center gap-2 mt-2">
            <button
              onClick={onGenerate}
              disabled={!!loadingAction}
              className="px-3 py-1.5 text-xs rounded border-0 font-medium text-white bg-blue-600 cursor-pointer"
            >
              {loadingAction === 'generate_outreach' ? 'Generating...' : `Generate ${label}`}
            </button>
            {!showInstructions && (
              <button
                onClick={() => setShowInstructions(true)}
                className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
              >
                Add instructions
              </button>
            )}
          </div>
          {showInstructions && (
            <CorrectionsArea onSubmit={onGenerateWithCorrections} loadingAction={loadingAction} />
          )}
        </div>
      </div>
    );
  }

  // ── GENERATING ──
  if (effectiveState === 'generating') {
    return (
      <div data-testid="chat-draft-bubble">
        <div className="rounded-lg px-3 py-3 border-2 border-amber-300 bg-amber-50/30">
          <div className="flex items-center gap-2">
            <div className="w-4 h-4 border-2 border-gray-200 border-t-amber-600 rounded-full animate-spin" />
            <span className="text-sm text-amber-700">Generating {label}...</span>
            {generatingElapsed > 0 && (
              <span className="text-xs text-gray-400">{generatingElapsed}s</span>
            )}
            {showDelete && (
              <button onClick={onDelete} className="ml-auto text-gray-400 hover:text-red-500 bg-transparent border-0 cursor-pointer p-0 text-base leading-none" title="Cancel generation" data-testid="delete-draft-btn">&times;</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── DRAFT_READY ──
  if (effectiveState === 'draft_ready') {
    return (
      <div data-testid="chat-draft-bubble">
        <div className="rounded-lg px-3 py-3 border-2 border-dashed border-blue-300 bg-blue-50/30">
          <div className="flex items-center gap-2 mb-2">
            <span className="bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded text-[10px] font-medium uppercase">
              Draft: {label}
            </span>
            {autosaveStatus === 'saving' && <span className="text-[11px] text-gray-400">Saving...</span>}
            {autosaveStatus === 'saved' && <span className="text-[11px] text-emerald-500">Saved</span>}
            {showDelete && (
              <button onClick={onDelete} className="ml-auto text-gray-400 hover:text-red-500 bg-transparent border-0 cursor-pointer p-0 text-base leading-none" title="Delete draft" data-testid="delete-draft-btn">&times;</button>
            )}
          </div>
          <div className="mb-2">
            <label htmlFor="draft-subject" className="text-xs text-gray-500 block mb-0.5">Subject</label>
            <input
              id="draft-subject"
              type="text"
              value={editSubject}
              onChange={e => onEditSubject(e.target.value)}
              className="w-full px-2 py-1.5 border border-gray-300 rounded text-sm bg-white"
            />
          </div>
          <div>
            <label htmlFor="draft-body" className="text-xs text-gray-500 block mb-0.5">Body</label>
            <textarea
              id="draft-body"
              ref={bodyRef}
              value={editBody}
              onChange={e => onEditBody(e.target.value)}
              className="w-full px-2 py-1.5 border border-gray-300 rounded text-sm bg-white resize-none leading-relaxed min-h-[120px]"
            />
          </div>
          <div className="flex items-center gap-2 mt-2">
            <button
              onClick={onSend}
              disabled={!!loadingAction}
              className="px-3 py-1.5 text-xs rounded border-0 font-medium text-white bg-emerald-600 cursor-pointer"
            >
              {loadingAction === 'send_outreach' ? 'Sending...' : 'Send Now'}
            </button>
            <button
              onClick={onGenerate}
              disabled={!!loadingAction}
              className="px-3 py-1.5 text-xs rounded border border-gray-300 bg-white font-medium cursor-pointer"
            >
              {loadingAction === 'generate_outreach' ? 'Regenerating...' : 'Regenerate'}
            </button>
            {!showInstructions && (
              <button
                onClick={() => setShowInstructions(true)}
                className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
                title="Regenerate with corrections (c)"
              >
                Corrections
              </button>
            )}
          </div>
          {showInstructions && (
            <CorrectionsArea onSubmit={onGenerateWithCorrections} loadingAction={loadingAction} />
          )}
        </div>
      </div>
    );
  }

  // ── AWAITING_REPLY ──
  if (effectiveState === 'awaiting_reply') {
    const staleThreshold = 3 * 24 * 60 * 60 * 1000; // 3 days
    const isStale = lastSentAt && (Date.now() - new Date(lastSentAt).getTime()) > staleThreshold;

    return (
      <div data-testid="chat-draft-bubble">
        <div className="rounded-lg px-3 py-3 border-2 border-dashed border-gray-300 bg-gray-50/30">
          <div className="flex items-center gap-2">
            <span className={`text-sm ${isStale ? 'text-amber-600' : 'text-gray-500'}`}>
              Awaiting reply{lastSentAt && ` \u00B7 ${timeAgo(lastSentAt)}`}
            </span>
            {showDelete && (
              <button onClick={onDelete} className="ml-auto text-gray-400 hover:text-red-500 bg-transparent border-0 cursor-pointer p-0 text-base leading-none" title="Delete queued email" data-testid="delete-draft-btn">&times;</button>
            )}
          </div>
          <div className="flex items-center gap-2 mt-2">
            <button
              onClick={onGenerate}
              disabled={!!loadingAction}
              className="px-3 py-1.5 text-xs rounded border-0 font-medium text-white bg-blue-600 cursor-pointer"
            >
              {loadingAction === 'generate_outreach' ? 'Generating...' : 'Follow Up'}
            </button>
          </div>
          {isDev && onSimulateReply && (
            <SimulateReplyInline onSimulateReply={onSimulateReply} loadingAction={loadingAction} />
          )}
        </div>
      </div>
    );
  }

  // ── REPLY_RECEIVED ──
  return (
    <div data-testid="chat-draft-bubble">
      <div className="rounded-lg px-3 py-3 border-2 border-dashed border-gray-300 bg-gray-50/30">
        <div className="text-sm text-gray-500">New reply received</div>
        <div className="flex items-center gap-2 mt-2">
          <button
            onClick={onGenerate}
            disabled={!!loadingAction}
            className="px-3 py-1.5 text-xs rounded border-0 font-medium text-white bg-blue-600 cursor-pointer"
          >
            {loadingAction === 'generate_outreach' ? 'Generating...' : `Generate ${label}`}
          </button>
          {!showInstructions && (
            <button
              onClick={() => setShowInstructions(true)}
              className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
            >
              Add instructions
            </button>
          )}
        </div>
        {showInstructions && (
          <CorrectionsArea onSubmit={onGenerateWithCorrections} loadingAction={loadingAction} />
        )}
      </div>
    </div>
  );
}
