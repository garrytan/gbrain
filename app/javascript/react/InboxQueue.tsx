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

interface ResponseEmail {
  id: number;
  body: string | null;
  generated_body: string | null;
  final_body: string | null;
  status: string;
}

interface ReplyData {
  id: number;
  user_id: number;
  user_name: string;
  user_email: string;
  subject: string | null;
  body: string | null;
  received_at: string | null;
  inbox_status: string;
  affinity_score: number | null;
  admin_summary: string | null;
  social_connections: SocialConnection[];
  memories: Memory[];
  membership_status: string | null;
  response: ResponseEmail | null;
}

interface InboxQueueProps {
  inboxUrl: string;
  csrfToken: string;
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

// ─── Sub-Components ─────────────────────────────────────────────

function ReplyList({ replies, selectedId, onSelect }: {
  replies: ReplyData[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <div style={{ overflowY: 'auto', flex: 1 }}>
      {replies.length === 0 && (
        <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af', fontSize: '13px' }}>
          Inbox zero!
        </div>
      )}
      {replies.map(r => (
        <div
          key={r.id}
          onClick={() => onSelect(r.id)}
          style={{
            padding: '10px 12px',
            cursor: 'pointer',
            background: selectedId === r.id ? 'var(--bridge, #B04A32)' : 'transparent',
            borderBottom: '1px solid var(--fog-light, #e5e7eb)',
            fontSize: '13px',
            color: selectedId === r.id ? 'white' : undefined,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 500 }}>{r.user_name}</span>
            <span style={{ fontSize: '11px', color: selectedId === r.id ? 'rgba(255,255,255,0.7)' : '#9ca3af' }}>
              {timeAgo(r.received_at)}
            </span>
          </div>
          <div style={{
            fontSize: '12px', marginTop: '2px',
            color: selectedId === r.id ? 'rgba(255,255,255,0.8)' : '#6b7280',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {r.body?.substring(0, 80) || '(no body)'}
          </div>
        </div>
      ))}
    </div>
  );
}

function UserContextPanel({ reply }: { reply: ReplyData }) {
  return (
    <div style={{ overflowY: 'auto', flex: 1, padding: '16px' }}>
      {/* User header */}
      <div style={{ marginBottom: '12px' }}>
        <div style={{ fontSize: '15px', fontWeight: 600 }}>{reply.user_name}</div>
        <div style={{ fontSize: '12px', color: '#6b7280' }}>{reply.user_email}</div>
      </div>

      {/* Score + membership */}
      <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
        {reply.affinity_score != null && (
          <span style={{
            fontSize: '12px', padding: '2px 8px', borderRadius: '3px',
            background: scoreColor(reply.affinity_score) + '18',
            color: scoreColor(reply.affinity_score), fontWeight: 600,
          }}>
            Score: {reply.affinity_score}
          </span>
        )}
        {reply.membership_status && (
          <span style={{ fontSize: '12px', padding: '2px 8px', borderRadius: '3px', background: '#f3f4f6', color: '#6b7280' }}>
            {reply.membership_status}
          </span>
        )}
      </div>

      {/* Social links */}
      {reply.social_connections.length > 0 && (
        <div style={{ display: 'flex', gap: '6px', marginBottom: '12px', flexWrap: 'wrap' }}>
          {reply.social_connections.map((sc, i) => (
            <a
              key={i}
              href={sc.profile_url || '#'}
              target="_blank"
              rel="noopener noreferrer"
              style={{ fontSize: '12px', color: '#2563eb', textDecoration: 'none' }}
            >
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
            </a>
          ))}
        </div>
      )}

      {/* Admin summary */}
      {reply.admin_summary && (
        <div style={{ fontSize: '12px', color: '#374151', fontStyle: 'italic', marginBottom: '12px', padding: '8px', background: '#f9fafb', borderRadius: '4px' }}>
          {reply.admin_summary}
        </div>
      )}

      {/* Recent memories */}
      {reply.memories.length > 0 && (
        <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: '10px' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, color: '#6b7280', marginBottom: '6px' }}>Recent Memories</div>
          {reply.memories.map((m, i) => (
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

function InboxQueue({ inboxUrl, csrfToken }: InboxQueueProps) {
  const [replies, setReplies] = useState<ReplyData[]>([]);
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

  // Load replies
  useEffect(() => {
    apiFetch(inboxUrl, csrfToken)
      .then(r => r.json())
      .then((data: ReplyData[]) => {
        setReplies(data);
        if (data.length > 0) setSelectedId(data[0].id);
        setLoading(false);
      });
  }, [inboxUrl]);

  const selected = replies.find(r => r.id === selectedId) || null;
  const selectedIndex = replies.findIndex(r => r.id === selectedId);

  // When selected changes, reset edit state
  useEffect(() => {
    setEditing(false);
    if (selected?.response) {
      setEditBody(selected.response.body || selected.response.generated_body || '');
    }
  }, [selectedId]);

  // Focus textarea when entering edit mode
  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [editing]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (loadingAction) return;

      // When editing, only handle Escape and Cmd+Enter
      if (editing) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setEditing(false);
        }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          handleApprove();
        }
        return;
      }

      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          if (selectedIndex < replies.length - 1) {
            setSelectedId(replies[selectedIndex + 1].id);
          }
          break;
        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          if (selectedIndex > 0) {
            setSelectedId(replies[selectedIndex - 1].id);
          }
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
          if (selected?.response) setEditing(true);
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [replies, selectedIndex, editing, loadingAction, selected]);

  const removeAndAdvance = useCallback((replyId: number) => {
    setReplies(prev => {
      const next = prev.filter(r => r.id !== replyId);
      if (next.length === 0) {
        setSelectedId(null);
      } else {
        const idx = prev.findIndex(r => r.id === replyId);
        const newIdx = Math.min(idx, next.length - 1);
        setSelectedId(next[newIdx].id);
      }
      return next;
    });
  }, []);

  const handleApprove = useCallback(async () => {
    if (!selected?.response || loadingAction) return;
    const responseId = selected.response.id;
    const replyId = selected.id;
    setLoadingAction('approve');
    showToast('Approved & sending');
    removeAndAdvance(replyId);

    try {
      const body: Record<string, string> = {};
      if (editing && editBody !== selected.response.generated_body) {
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
    const responseId = selected.response?.id || selected.id;
    const replyId = selected.id;
    setLoadingAction('skip');
    showToast('Skipped');
    removeAndAdvance(replyId);

    try {
      await apiFetch(`/admin/inbox_responses/${responseId}/skip.json`, csrfToken, { method: 'POST' });
    } catch {
      showToast('Error skipping');
    } finally {
      setLoadingAction(null);
    }
  }, [selected, loadingAction, csrfToken]);

  const handleRegenerate = useCallback(async () => {
    if (!selected?.response || loadingAction) return;
    setLoadingAction('regenerate');

    try {
      await apiFetch(`/admin/inbox_responses/${selected.response.id}/regenerate.json`, csrfToken, { method: 'POST' });
      // Update the reply to show generating state
      setReplies(prev => prev.map(r =>
        r.id === selected.id
          ? { ...r, response: { ...r.response!, status: 'generating', body: null, generated_body: null, final_body: null } }
          : r
      ));
      showToast('Regenerating...');
    } catch {
      showToast('Error regenerating');
    } finally {
      setLoadingAction(null);
    }
  }, [selected, loadingAction, csrfToken]);

  if (loading) {
    return <div style={{ padding: '24px', color: '#9ca3af', textAlign: 'center' }}>Loading inbox...</div>;
  }

  if (replies.length === 0) {
    return (
      <div style={{ padding: '48px', textAlign: 'center' }}>
        <div style={{ fontSize: '16px', color: '#6b7280', marginBottom: '8px' }}>Inbox zero!</div>
        <div style={{ fontSize: '13px', color: '#9ca3af' }}>No replies need review.</div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', height: 'calc(100vh - 200px)', fontFamily: 'system-ui, -apple-system, sans-serif', position: 'relative' }}>
      {/* Toast */}
      {actionToast && (
        <div style={{ position: 'fixed', bottom: 20, right: 20, background: '#166534', color: 'white', padding: '10px 20px', borderRadius: 6, fontSize: 14, zIndex: 9999, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 16 }}>&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Reply queue */}
      <div style={{ width: '240px', borderRight: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', fontSize: '13px', fontWeight: 600, color: '#6b7280' }}>
          {replies.length} {replies.length === 1 ? 'reply' : 'replies'} to review
        </div>
        <ReplyList replies={replies} selectedId={selectedId} onSelect={setSelectedId} />
      </div>

      {/* Center: Response editor */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
        {selected ? (
          <>
            {/* Reply header + body */}
            <div style={{ padding: '16px', borderBottom: '1px solid #e5e7eb', flexShrink: 0 }}>
              <div style={{ fontSize: '12px', color: '#6b7280', marginBottom: '6px' }}>
                From: {selected.user_name} ({selected.user_email})
                {selected.subject && <span> · {selected.subject}</span>}
              </div>
              <div style={{ fontSize: '14px', color: '#1f2937', lineHeight: '1.5', maxHeight: '120px', overflowY: 'auto' }}>
                {selected.body}
              </div>
            </div>

            {/* AI draft / editor */}
            <div style={{ flex: 1, overflow: 'auto', padding: '16px' }}>
              {selected.response ? (
                <>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: '#6b7280', marginBottom: '8px' }}>
                    AI Draft
                    {selected.response.status === 'generating' && <span style={{ color: '#d97706' }}> (generating...)</span>}
                  </div>
                  {editing ? (
                    <textarea
                      ref={textareaRef}
                      value={editBody}
                      onChange={e => setEditBody(e.target.value)}
                      style={{
                        width: '100%', minHeight: '200px', padding: '8px', border: '1px solid #2563eb', borderRadius: '4px',
                        fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
                        resize: 'vertical', boxSizing: 'border-box',
                      }}
                    />
                  ) : (
                    <div style={{ fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5', color: '#222', whiteSpace: 'pre-wrap' }}>
                      {selected.response.body || selected.response.generated_body || '(no draft yet)'}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ fontSize: '13px', color: '#9ca3af', textAlign: 'center', padding: '24px' }}>
                  No AI draft generated yet
                </div>
              )}
            </div>

            {/* Action bar */}
            <div style={{ padding: '10px 16px', borderTop: '1px solid #e5e7eb', display: 'flex', gap: '8px', alignItems: 'center', background: '#fafafa', flexShrink: 0 }}>
              <button
                onClick={handleApprove}
                disabled={!selected.response || !!loadingAction}
                style={{
                  padding: '6px 14px', fontSize: '13px', border: 'none', borderRadius: '4px',
                  cursor: selected.response && !loadingAction ? 'pointer' : 'default',
                  background: selected.response ? '#059669' : '#d1d5db', color: 'white', fontWeight: 500,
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
              {selected.response && !editing && (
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
              {selected.response && (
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
          </>
        ) : (
          <div style={{ padding: '24px', color: '#9ca3af', textAlign: 'center' }}>Select a reply to review</div>
        )}
      </div>

      {/* Right: User context */}
      <div style={{ width: '280px', borderLeft: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', fontSize: '13px', fontWeight: 600, color: '#6b7280' }}>
          User Context
        </div>
        {selected ? (
          <UserContextPanel reply={selected} />
        ) : (
          <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px', textAlign: 'center' }}>
            Select a reply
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
export type { InboxQueueProps, ReplyData };
