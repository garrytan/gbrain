import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';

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

function apiFetch(url: string, csrfToken: string, options: RequestInit = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      ...options.headers,
    },
  });
}

function scoreColor(score: number | null): string {
  if (score == null) return '#6b7280';
  if (score >= 50) return '#059669';
  if (score >= 20) return '#2563eb';
  if (score >= 0) return '#d97706';
  return '#dc2626';
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1d ago';
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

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
    <div style={{ overflowY: 'auto', flex: 1 }}>
      {conversations.length === 0 && (
        <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af', fontSize: '13px' }}>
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
            style={{
              padding: '10px 12px',
              cursor: 'pointer',
              background: isSelected ? 'var(--bridge, #B04A32)' : 'transparent',
              borderBottom: '1px solid var(--fog-light, #e5e7eb)',
              fontSize: '13px',
              color: isSelected ? 'white' : undefined,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '160px' }}>
                {sender}
              </span>
              <span style={{ fontSize: '11px', color: isSelected ? 'rgba(255,255,255,0.7)' : '#9ca3af', flexShrink: 0 }}>
                {timeAgo(conv.latest_at)}
              </span>
            </div>
            {conv.subject && (
              <div style={{
                fontSize: '12px', marginTop: '2px', fontWeight: 500,
                color: isSelected ? 'rgba(255,255,255,0.9)' : '#374151',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {conv.subject}
              </div>
            )}
            <div style={{
              fontSize: '12px', marginTop: '2px',
              color: isSelected ? 'rgba(255,255,255,0.7)' : '#6b7280',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {preview?.substring(0, 80) || '(no body)'}
            </div>
            {conv.has_needs_review && !isSelected && (
              <span style={{
                display: 'inline-block', marginTop: '3px',
                fontSize: '10px', padding: '1px 5px', borderRadius: '3px',
                background: '#fef2f2', color: '#dc2626', fontWeight: 600,
              }}>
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

  const labelStyle: React.CSSProperties = { color: '#9ca3af', minWidth: '52px', flexShrink: 0 };
  const valueStyle: React.CSSProperties = { color: '#374151' };
  const rowStyle: React.CSSProperties = { display: 'flex', gap: '4px', fontSize: '12px', lineHeight: '1.6' };

  return (
    <div style={{ marginBottom: '8px' }}>
      <div style={rowStyle}>
        <span style={labelStyle}>From:</span>
        <span style={valueStyle}>{msg.from}</span>
      </div>
      {msg.to && msg.to.length > 0 && (
        <div style={rowStyle}>
          <span style={labelStyle}>To:</span>
          <span style={valueStyle}>{msg.to.join(', ')}</span>
        </div>
      )}
      {msg.cc && msg.cc.length > 0 && (
        <div style={rowStyle}>
          <span style={labelStyle}>CC:</span>
          <span style={valueStyle}>{msg.cc.join(', ')}</span>
        </div>
      )}
      {msg.subject && (
        <div style={rowStyle}>
          <span style={labelStyle}>Subject:</span>
          <span style={valueStyle}>{msg.subject}</span>
        </div>
      )}
      <div style={rowStyle}>
        <span style={labelStyle}>Date:</span>
        <span style={valueStyle}>{formatDate(msg.timestamp || null)}</span>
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
    <div style={{ overflowY: 'auto', flex: 1, padding: '16px' }}>
      {conv.messages.map((msg, i) => {
        if (msg.direction === 'draft') {
          const draftBody = msg.body || msg.generated_body || '(no draft yet)';
          return (
            <div key={`draft-${i}`} style={{ marginBottom: '16px' }}>
              <div style={{
                fontSize: '12px', fontWeight: 600, color: '#6b7280', marginBottom: '8px',
                borderTop: '2px dashed #d1d5db', paddingTop: '12px',
              }}>
                AI Draft
                {msg.status === 'generating' && <span style={{ color: '#d97706' }}> (generating...)</span>}
              </div>
              {editing ? (
                <textarea
                  ref={textareaRef}
                  value={editBody}
                  onChange={e => onEditBodyChange(e.target.value)}
                  style={{
                    width: '100%', minHeight: '200px', padding: '8px', border: '1px solid #2563eb', borderRadius: '4px',
                    fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
                    resize: 'vertical', boxSizing: 'border-box',
                  }}
                />
              ) : (
                <div style={{ fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5', color: '#222', whiteSpace: 'pre-wrap' }}>
                  {draftBody}
                </div>
              )}
            </div>
          );
        }

        const isInbound = msg.direction === 'inbound';
        return (
          <div key={`msg-${i}`} style={{ marginBottom: '16px' }}>
            {i > 0 && <hr style={{ border: 'none', borderTop: '1px solid #e5e7eb', margin: '0 0 12px 0' }} />}
            <EmailHeader msg={msg} />
            <div style={{
              fontSize: '14px', lineHeight: '1.5', color: '#1f2937', whiteSpace: 'pre-wrap',
              borderLeft: isInbound ? '3px solid var(--bridge, #B04A32)' : '3px solid #d1d5db',
              paddingLeft: '12px',
            }}>
              {msg.body}
            </div>
          </div>
        );
      })}

      {conv.messages.filter(m => m.direction === 'draft').length === 0 && conv.has_needs_review && (
        <div style={{ fontSize: '13px', color: '#9ca3af', textAlign: 'center', padding: '24px', borderTop: '2px dashed #d1d5db', marginTop: '16px' }}>
          No AI draft generated yet
        </div>
      )}
    </div>
  );
}

function UserContextPanel({ user }: { user: UserContext }) {
  return (
    <div style={{ overflowY: 'auto', flex: 1, padding: '16px' }}>
      <div style={{ marginBottom: '12px' }}>
        <div style={{ fontSize: '15px', fontWeight: 600 }}>{user.name}</div>
        <div style={{ fontSize: '12px', color: '#6b7280' }}>{user.email}</div>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
        {user.affinity_score != null && (
          <span style={{
            fontSize: '12px', padding: '2px 8px', borderRadius: '3px',
            background: scoreColor(user.affinity_score) + '18',
            color: scoreColor(user.affinity_score), fontWeight: 600,
          }}>
            Score: {user.affinity_score}
          </span>
        )}
        {user.membership_status && (
          <span style={{ fontSize: '12px', padding: '2px 8px', borderRadius: '3px', background: '#f3f4f6', color: '#6b7280' }}>
            {user.membership_status}
          </span>
        )}
      </div>

      {user.social_connections.length > 0 && (
        <div style={{ display: 'flex', gap: '6px', marginBottom: '12px', flexWrap: 'wrap' }}>
          {user.social_connections.map((sc, i) => (
            <a key={i} href={sc.profile_url || '#'} target="_blank" rel="noopener noreferrer"
              style={{ fontSize: '12px', color: '#2563eb', textDecoration: 'none' }}>
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
            </a>
          ))}
        </div>
      )}

      {user.admin_summary && (
        <div style={{ fontSize: '12px', color: '#374151', fontStyle: 'italic', marginBottom: '12px', padding: '8px', background: '#f9fafb', borderRadius: '4px' }}>
          {user.admin_summary}
        </div>
      )}

      {user.memories.length > 0 && (
        <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: '10px' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, color: '#6b7280', marginBottom: '6px' }}>Recent Memories</div>
          {user.memories.map((m, i) => (
            <div key={i} style={{ fontSize: '12px', marginBottom: '4px', display: 'flex', gap: '6px' }}>
              <span style={{ color: '#9ca3af', flexShrink: 0 }}>{m.category}:</span>
              <span style={{ color: '#374151' }}>{m.content}</span>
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
    if (!selected || loadingAction) return;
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
  }, [selected, loadingAction, editing, editBody, csrfToken]);

  const handleSkip = useCallback(async () => {
    if (!selected || loadingAction) return;
    const responseId = getActiveResponseId(selected) || selected.conversation_id;
    const convId = selected.conversation_id;
    setLoadingAction('skip');
    showToast('Skipped');
    removeAndAdvance(convId);

    try {
      await apiFetch(`/admin/inbox_responses/${responseId}/skip.json`, csrfToken, { method: 'POST' });
    } catch {
      showToast('Error skipping');
    } finally {
      setLoadingAction(null);
    }
  }, [selected, loadingAction, csrfToken]);

  const handleRegenerate = useCallback(async () => {
    if (!selected || loadingAction) return;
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
  }, [selected, loadingAction, csrfToken]);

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

      const hasDraft = selected ? !!getActiveDraft(selected) : false;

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
          if (hasDraft) setEditing(true);
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [conversations, selectedIndex, editing, loadingAction, selected]);

  if (loading) {
    return <div style={{ padding: '24px', color: '#9ca3af', textAlign: 'center' }}>Loading inbox...</div>;
  }

  if (conversations.length === 0) {
    return (
      <div style={{ padding: '48px', textAlign: 'center' }}>
        <div style={{ fontSize: '16px', color: '#6b7280', marginBottom: '8px' }}>Inbox zero!</div>
        <div style={{ fontSize: '13px', color: '#9ca3af' }}>
          {filter === 'all' ? 'No conversations yet.' : 'No replies need review.'}
        </div>
      </div>
    );
  }

  const hasDraft = selected ? !!getActiveDraft(selected) : false;
  const showActions = selected?.has_needs_review;

  return (
    <div style={{ display: 'flex', height: 'calc(100vh - 200px)', fontFamily: 'system-ui, -apple-system, sans-serif', position: 'relative' }}>
      {/* Toast */}
      {actionToast && (
        <div style={{ position: 'fixed', bottom: 20, right: 20, background: '#166534', color: 'white', padding: '10px 20px', borderRadius: 6, fontSize: 14, zIndex: 9999, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 16 }}>&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Conversation list */}
      <div style={{ width: '260px', borderRight: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', fontSize: '13px', fontWeight: 600, color: '#6b7280' }}>
          {conversations.length} {conversations.length === 1 ? 'conversation' : 'conversations'}
        </div>
        <ConversationList conversations={conversations} selectedId={selectedId} onSelect={setSelectedId} />
      </div>

      {/* Center: Thread view */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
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
              <div style={{ padding: '10px 16px', borderTop: '1px solid #e5e7eb', display: 'flex', gap: '8px', alignItems: 'center', background: '#fafafa', flexShrink: 0 }}>
                <button
                  onClick={handleApprove}
                  disabled={!hasDraft || !!loadingAction}
                  style={{
                    padding: '6px 14px', fontSize: '13px', border: 'none', borderRadius: '4px',
                    cursor: hasDraft && !loadingAction ? 'pointer' : 'default',
                    background: hasDraft ? '#059669' : '#d1d5db', color: 'white', fontWeight: 500,
                  }}
                >
                  [a] Approve & Send
                </button>
                <button
                  onClick={handleSkip}
                  disabled={!!loadingAction}
                  style={{ padding: '6px 14px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: loadingAction ? 'default' : 'pointer', background: 'white', fontWeight: 500 }}
                >
                  [x] Skip
                </button>
                {hasDraft && !editing && (
                  <button
                    onClick={() => setEditing(true)}
                    style={{ padding: '6px 14px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: 'pointer', background: 'white', fontWeight: 500 }}
                  >
                    [e] Edit
                  </button>
                )}
                {editing && (
                  <button
                    onClick={() => setEditing(false)}
                    style={{ padding: '6px 14px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: 'pointer', background: 'white', fontWeight: 500 }}
                  >
                    Esc Cancel
                  </button>
                )}
                {hasDraft && (
                  <button
                    onClick={handleRegenerate}
                    disabled={!!loadingAction}
                    style={{ padding: '6px 14px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: loadingAction ? 'default' : 'pointer', background: 'white', fontWeight: 500 }}
                  >
                    [r] Regenerate
                  </button>
                )}
                <div style={{ flex: 1 }} />
                <span style={{ fontSize: '11px', color: '#9ca3af' }}>j/k nav | a approve | x skip | e edit | r regen</span>
              </div>
            )}
          </>
        ) : (
          <div style={{ padding: '24px', color: '#9ca3af', textAlign: 'center' }}>Select a conversation to review</div>
        )}
      </div>

      {/* Right: User context */}
      <div style={{ width: '280px', borderLeft: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', fontSize: '13px', fontWeight: 600, color: '#6b7280' }}>
          User Context
        </div>
        {selected ? (
          <UserContextPanel user={selected.user} />
        ) : (
          <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px', textAlign: 'center' }}>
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
