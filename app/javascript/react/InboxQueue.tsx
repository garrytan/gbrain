import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { apiFetch, scoreColor, timeAgo } from './shared/helpers';

// ─── Types ──────────────────────────────────────────────────────

interface SocialConnection {
  provider: string;
  username: string | null;
  profile_url: string | null;
}

interface Memory {
  category: string;
  content: string;
}

interface UserContext {
  id: number;
  name: string;
  email: string;
  affinity_score: number | null;
  admin_summary: string | null;
  membership_status: string | null;
  social_connections: SocialConnection[];
  memories: Memory[];
}

interface Message {
  direction: 'outbound' | 'inbound' | 'draft';
  from?: string;
  to?: string[];
  cc?: string[];
  subject?: string | null;
  body: string | null;
  html_body?: string | null;
  timestamp?: string;
  email_type?: string;
  inbox_status?: string;
  reply_id?: number;
  // draft fields
  generated_body?: string | null;
  final_body?: string | null;
  status?: string;
  response_id?: number;
}

interface Conversation {
  conversation_id: number;
  user: UserContext;
  latest_at: string | null;
  subject: string | null;
  has_needs_review: boolean;
  messages: Message[];
}

interface InboxQueueProps {
  inboxUrl: string;
  csrfToken: string;
  filter?: string;
}

// ─── Helpers ────────────────────────────────────────────────────

function formatDate(dateStr: string | null): string {
  if (!dateStr) return '';
  return new Date(dateStr).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

/** Find the last inbound message's from_email for display in conversation list */
function conversationSender(conv: Conversation): string {
  const inbound = conv.messages.filter(m => m.direction === 'inbound');
  if (inbound.length > 0) return inbound[inbound.length - 1].from || 'Unknown';
  return conv.user.email;
}

/** Get the draft for the latest needs_review reply */
function getActiveDraft(conv: Conversation): Message | null {
  // Find the last draft message
  const drafts = conv.messages.filter(m => m.direction === 'draft');
  return drafts.length > 0 ? drafts[drafts.length - 1] : null;
}

/** Get the latest needs_review reply's response_id */
function getActiveResponseId(conv: Conversation): number | null {
  const draft = getActiveDraft(conv);
  return draft?.response_id || null;
}

// ─── Sub-Components ─────────────────────────────────────────────

function ConversationList({ conversations, selectedId, onSelect }: {
  conversations: Conversation[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <div className="overflow-y-auto flex-1">
      {conversations.length === 0 && (
        <div className="p-6 text-center text-gray-400 text-[13px]">
          Inbox zero!
        </div>
      )}
      {conversations.map(conv => {
        const isSelected = selectedId === conv.conversation_id;
        const sender = conversationSender(conv);
        const preview = conv.messages.filter(m => m.direction === 'inbound').pop()?.body;
        return (
          <div
            key={conv.conversation_id}
            onClick={() => onSelect(conv.conversation_id)}
            className="py-2.5 px-3 cursor-pointer border-b border-[var(--fog-light,#e5e7eb)] text-[13px]"
            style={{
              background: isSelected ? 'var(--bridge, #B04A32)' : 'transparent',
              color: isSelected ? 'white' : undefined,
            }}
          >
            <div className="flex justify-between items-center">
              <span className="font-medium truncate max-w-[160px]">
                {sender}
              </span>
              <span className="text-[11px] shrink-0" style={{ color: isSelected ? 'rgba(255,255,255,0.7)' : '#9ca3af' }}>
                {timeAgo(conv.latest_at)}
              </span>
            </div>
            {conv.subject && (
              <div className="text-xs mt-0.5 font-medium truncate" style={{ color: isSelected ? 'rgba(255,255,255,0.9)' : '#374151' }}>
                {conv.subject}
              </div>
            )}
            <div className="text-xs mt-0.5 truncate" style={{ color: isSelected ? 'rgba(255,255,255,0.7)' : '#6b7280' }}>
              {preview?.substring(0, 80) || '(no body)'}
            </div>
            {conv.has_needs_review && !isSelected && (
              <span className="inline-block mt-[3px] text-[10px] px-[5px] py-px rounded-sm bg-red-50 text-red-600 font-semibold">
                needs review
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EmailHeader({ msg }: { msg: Message }) {
  if (msg.direction === 'draft') return null;

  return (
    <div className="mb-2">
      <div className="flex gap-1 text-xs leading-relaxed">
        <span className="text-gray-400 min-w-[52px] shrink-0">From:</span>
        <span className="text-gray-700">{msg.from}</span>
      </div>
      {msg.to && msg.to.length > 0 && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">To:</span>
          <span className="text-gray-700">{msg.to.join(', ')}</span>
        </div>
      )}
      {msg.cc && msg.cc.length > 0 && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">CC:</span>
          <span className="text-gray-700">{msg.cc.join(', ')}</span>
        </div>
      )}
      {msg.subject && (
        <div className="flex gap-1 text-xs leading-relaxed">
          <span className="text-gray-400 min-w-[52px] shrink-0">Subject:</span>
          <span className="text-gray-700">{msg.subject}</span>
        </div>
      )}
      <div className="flex gap-1 text-xs leading-relaxed">
        <span className="text-gray-400 min-w-[52px] shrink-0">Date:</span>
        <span className="text-gray-700">{formatDate(msg.timestamp || null)}</span>
      </div>
    </div>
  );
}

function ThreadView({ conv, editing, editBody, onEditBodyChange, textareaRef }: {
  conv: Conversation;
  editing: boolean;
  editBody: string;
  onEditBodyChange: (v: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  return (
    <div className="overflow-y-auto flex-1 p-4">
      {conv.messages.map((msg, i) => {
        if (msg.direction === 'draft') {
          const draftBody = msg.body || msg.generated_body || '(no draft yet)';
          return (
            <div key={`draft-${i}`} className="mb-4">
              <div className="text-xs font-semibold text-gray-500 mb-2 border-t-2 border-dashed border-gray-300 pt-3">
                AI Draft
                {msg.status === 'generating' && <span className="text-amber-600"> (generating...)</span>}
              </div>
              {editing ? (
                <textarea
                  ref={textareaRef}
                  value={editBody}
                  onChange={e => onEditBodyChange(e.target.value)}
                  className="w-full min-h-[200px] p-2 border border-blue-600 rounded text-sm font-[Arial,Helvetica,sans-serif] leading-normal resize-y box-border"
                />
              ) : (
                <div className="text-sm font-[Arial,Helvetica,sans-serif] leading-normal text-[#222] whitespace-pre-wrap">
                  {draftBody}
                </div>
              )}
            </div>
          );
        }

        const isInbound = msg.direction === 'inbound';
        return (
          <div key={`msg-${i}`} className="mb-4">
            {i > 0 && <hr className="border-0 border-t border-gray-200 mb-3" />}
            <EmailHeader msg={msg} />
            <div
              className="text-sm leading-normal text-gray-800 whitespace-pre-wrap pl-3"
              style={{ borderLeft: isInbound ? '3px solid var(--bridge, #B04A32)' : '3px solid #d1d5db' }}
            >
              {msg.body}
            </div>
          </div>
        );
      })}

      {conv.messages.filter(m => m.direction === 'draft').length === 0 && conv.has_needs_review && (
        <div className="text-[13px] text-gray-400 text-center p-6 border-t-2 border-dashed border-gray-300 mt-4">
          No AI draft generated yet
        </div>
      )}
    </div>
  );
}

function InboxUserContextPanel({ user }: { user: UserContext }) {
  return (
    <div className="overflow-y-auto flex-1 p-4">
      <div className="mb-3">
        <div className="text-[15px] font-semibold">{user.name}</div>
        <div className="text-xs text-gray-500">{user.email}</div>
      </div>

      <div className="flex gap-2 mb-3 flex-wrap">
        {user.affinity_score != null && (
          <span className="text-xs px-2 py-0.5 rounded-sm font-semibold" style={{
            background: scoreColor(user.affinity_score) + '18',
            color: scoreColor(user.affinity_score),
          }}>
            Score: {user.affinity_score}
          </span>
        )}
        {user.membership_status && (
          <span className="text-xs px-2 py-0.5 rounded-sm bg-gray-100 text-gray-500">
            {user.membership_status}
          </span>
        )}
      </div>

      {user.social_connections.length > 0 && (
        <div className="flex gap-1.5 mb-3 flex-wrap">
          {user.social_connections.map((sc, i) => (
            <a key={i} href={sc.profile_url || '#'} target="_blank" rel="noopener noreferrer"
              className="text-xs text-blue-600 no-underline">
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
            </a>
          ))}
        </div>
      )}

      {user.admin_summary && (
        <div className="text-xs text-gray-700 italic mb-3 p-2 bg-gray-50 rounded">
          {user.admin_summary}
        </div>
      )}

      {user.memories.length > 0 && (
        <div className="border-t border-gray-200 pt-2.5">
          <div className="text-xs font-semibold text-gray-500 mb-1.5">Recent Memories</div>
          {user.memories.map((m, i) => (
            <div key={i} className="text-xs mb-1 flex gap-1.5">
              <span className="text-gray-400 shrink-0">{m.category}:</span>
              <span className="text-gray-700">{m.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

function InboxQueue({ inboxUrl, csrfToken, filter }: InboxQueueProps) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editBody, setEditBody] = useState('');
  const [actionToast, setActionToast] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const showToast = useCallback((msg: string) => {
    setActionToast(msg);
    setTimeout(() => setActionToast(null), 2500);
  }, []);

  // Load conversations
  useEffect(() => {
    apiFetch(inboxUrl, csrfToken)
      .then(r => r.json())
      .then((data: Conversation[]) => {
        setConversations(data);
        if (data.length > 0) setSelectedId(data[0].conversation_id);
        setLoading(false);
      });
  }, [inboxUrl]);

  const selected = conversations.find(c => c.conversation_id === selectedId) || null;
  const selectedIndex = conversations.findIndex(c => c.conversation_id === selectedId);

  // ─── State machine ─────────────────────────────────────────
  //
  // ┌──────────────────────────┬─────────┬──────┬────────┐
  // │ State                    │ [a]     │ [x]  │ [r]    │
  // ├──────────────────────────┼─────────┼──────┼────────┤
  // │ needs_review, no draft   │  -      │  ✓   │  -     │
  // │ needs_review, generating │  -      │  ✓   │  -     │
  // │ needs_review, generated  │  Send   │  ✓   │  ↻     │
  // │ responded                │  -      │  -   │  -     │
  // │ skipped                  │  -      │  -   │  -     │
  // └──────────────────────────┴─────────┴──────┴────────┘
  //
  const activeDraft = selected ? getActiveDraft(selected) : null;
  const isActionable = !!(selected?.has_needs_review && activeDraft);

  // When selected changes, reset edit state
  useEffect(() => {
    setEditing(false);
    if (selected) {
      const draft = getActiveDraft(selected);
      if (draft) {
        setEditBody(draft.body || draft.generated_body || '');
      }
    }
  }, [selectedId]);

  // Focus textarea when entering edit mode
  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [editing]);

  const removeAndAdvance = useCallback((convId: number) => {
    setConversations(prev => {
      const next = prev.filter(c => c.conversation_id !== convId);
      if (next.length === 0) {
        setSelectedId(null);
      } else {
        const idx = prev.findIndex(c => c.conversation_id === convId);
        const newIdx = Math.min(idx, next.length - 1);
        setSelectedId(next[newIdx].conversation_id);
      }
      return next;
    });
  }, []);

  const handleApprove = useCallback(async () => {
    if (!selected || loadingAction || !isActionable) return;
    const responseId = getActiveResponseId(selected);
    if (!responseId) return;
    const convId = selected.conversation_id;
    setLoadingAction('approve');
    showToast('Approved & sending');
    removeAndAdvance(convId);

    try {
      const body: Record<string, string> = {};
      const draft = getActiveDraft(selected);
      if (editing && draft && editBody !== draft.generated_body) {
        body.final_body = editBody;
      }
      await apiFetch(`/admin/inbox_responses/${responseId}/approve.json`, csrfToken, {
        method: 'POST', body: JSON.stringify(body),
      });
    } catch {
      showToast('Error approving');
    } finally {
      setLoadingAction(null);
      setEditing(false);
    }
  }, [selected, loadingAction, isActionable, editing, editBody, csrfToken]);

  const handleSkip = useCallback(async () => {
    if (!selected || loadingAction) return;
    const responseId = getActiveResponseId(selected) || selected.conversation_id;
    const convId = selected.conversation_id;
    const prevConversations = conversations; // snapshot for rollback
    setLoadingAction('skip');
    showToast('Skipped');
    removeAndAdvance(convId);

    try {
      await apiFetch(`/admin/inbox_responses/${responseId}/skip.json`, csrfToken, { method: 'POST' });
    } catch {
      setConversations(prevConversations); // rollback
      setSelectedId(convId);
      showToast('Error skipping');
    } finally {
      setLoadingAction(null);
    }
  }, [selected, loadingAction, conversations, csrfToken]);

  const handleRegenerate = useCallback(async () => {
    if (!selected || loadingAction || !isActionable) return;
    const responseId = getActiveResponseId(selected);
    if (!responseId) return;
    setLoadingAction('regenerate');

    try {
      await apiFetch(`/admin/inbox_responses/${responseId}/regenerate.json`, csrfToken, { method: 'POST' });
      // Update conversation to show generating state
      setConversations(prev => prev.map(c => {
        if (c.conversation_id !== selected.conversation_id) return c;
        return {
          ...c,
          messages: c.messages.map(m =>
            m.direction === 'draft' ? { ...m, status: 'generating', body: null, generated_body: null, final_body: null } : m
          ),
        };
      }));
      showToast('Regenerating...');
    } catch {
      showToast('Error regenerating');
    } finally {
      setLoadingAction(null);
    }
  }, [selected, loadingAction, isActionable, csrfToken]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (loadingAction) return;

      if (editing) {
        if (e.key === 'Escape') { e.preventDefault(); setEditing(false); }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleApprove(); }
        return;
      }

      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;

      // Never intercept browser shortcuts (Cmd+R, Ctrl+R, etc.)
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          if (selectedIndex < conversations.length - 1) setSelectedId(conversations[selectedIndex + 1].conversation_id);
          break;
        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          if (selectedIndex > 0) setSelectedId(conversations[selectedIndex - 1].conversation_id);
          break;
        case 'a':
          e.preventDefault();
          handleApprove();
          break;
        case 'x':
          e.preventDefault();
          handleSkip();
          break;
        case 'e':
          e.preventDefault();
          if (activeDraft) setEditing(true);
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [conversations, selectedIndex, editing, loadingAction, selected, isActionable, activeDraft]);

  if (loading) {
    return <div className="p-6 text-gray-400 text-center">Loading inbox...</div>;
  }

  if (conversations.length === 0) {
    return (
      <div className="p-12 text-center">
        <div className="text-base text-gray-500 mb-2">Inbox zero!</div>
        <div className="text-[13px] text-gray-400">
          {filter === 'all' ? 'No conversations yet.' : 'No replies need review.'}
        </div>
      </div>
    );
  }

  const showActions = selected?.has_needs_review;

  return (
    <div className="flex h-[calc(100vh-200px)] font-sans relative">
      {/* Toast */}
      {actionToast && (
        <div className="fixed bottom-5 right-5 bg-green-800 text-white px-5 py-2.5 rounded-md text-sm z-[9999] flex items-center gap-2">
          <span className="text-base">&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Conversation list */}
      <div className="w-[260px] border-r border-[var(--fog-dark,#d1d5db)] flex flex-col bg-[var(--fog-light,#f9fafb)] shrink-0">
        <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
          {conversations.length} {conversations.length === 1 ? 'conversation' : 'conversations'}
        </div>
        <ConversationList conversations={conversations} selectedId={selectedId} onSelect={setSelectedId} />
      </div>

      {/* Center: Thread view */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        {selected ? (
          <>
            <ThreadView
              conv={selected}
              editing={editing}
              editBody={editBody}
              onEditBodyChange={setEditBody}
              textareaRef={textareaRef}
            />

            {/* Action bar - only when there's a needs_review reply */}
            {showActions && (
              <div className="px-4 py-2.5 border-t border-gray-200 flex gap-2 items-center bg-[#fafafa] shrink-0">
                <button
                  onClick={handleApprove}
                  disabled={!isActionable || !!loadingAction}
                  className={`px-3.5 py-1.5 text-[13px] border-0 rounded font-medium text-white ${
                    isActionable ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                  }`}
                >
                  [a] Approve & Send
                </button>
                <button
                  onClick={handleSkip}
                  disabled={!!loadingAction}
                  className="px-3.5 py-1.5 text-[13px] border border-gray-300 rounded bg-white font-medium"
                  style={{ cursor: loadingAction ? 'default' : 'pointer' }}
                >
                  [x] Skip
                </button>
                {activeDraft && !editing && (
                  <button
                    onClick={() => setEditing(true)}
                    className="px-3.5 py-1.5 text-[13px] border border-gray-300 rounded cursor-pointer bg-white font-medium"
                  >
                    [e] Edit
                  </button>
                )}
                {editing && (
                  <button
                    onClick={() => setEditing(false)}
                    className="px-3.5 py-1.5 text-[13px] border border-gray-300 rounded cursor-pointer bg-white font-medium"
                  >
                    Esc Cancel
                  </button>
                )}
                {activeDraft && (
                  <button
                    onClick={handleRegenerate}
                    disabled={!!loadingAction}
                    className="px-3.5 py-1.5 text-[13px] border border-gray-300 rounded bg-white font-medium"
                    style={{ cursor: loadingAction ? 'default' : 'pointer' }}
                  >
                    [r] Regenerate
                  </button>
                )}
                <div className="flex-1" />
                <span className="text-[11px] text-gray-400">j/k nav | a approve | x skip | e edit | r regen</span>
              </div>
            )}
          </>
        ) : (
          <div className="p-6 text-gray-400 text-center">Select a conversation to review</div>
        )}
      </div>

      {/* Right: User context */}
      <div className="w-[280px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-hidden bg-[var(--fog-light,#f9fafb)] shrink-0">
        <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
          User Context
        </div>
        {selected ? (
          <InboxUserContextPanel user={selected.user} />
        ) : (
          <div className="p-6 text-gray-400 text-[13px] text-center">
            Select a conversation
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountInboxQueue(el: Element) {
  if (el.hasAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const htmlEl = el as HTMLElement;
  const props: InboxQueueProps = {
    inboxUrl: htmlEl.dataset.inboxUrl || '',
    csrfToken: document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '',
    filter: htmlEl.dataset.filter || 'needs_review',
  };

  const root = createRoot(el);
  root.render(<InboxQueue {...props} />);
}

function initInboxQueue() {
  document.querySelectorAll('[data-react-component="InboxQueue"]').forEach(mountInboxQueue);
}

document.addEventListener('DOMContentLoaded', initInboxQueue);
document.addEventListener('turbo:load', initInboxQueue);

export { InboxQueue, mountInboxQueue };
export type { InboxQueueProps, Conversation, Message, UserContext };
