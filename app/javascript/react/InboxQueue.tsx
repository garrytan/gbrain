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
    <div className="overflow-y-auto flex-1">
      {replies.length === 0 && (
        <div className="p-6 text-center text-gray-400 text-sm">
          Inbox zero!
        </div>
      )}
      {replies.map(r => (
        <div
          key={r.id}
          onClick={() => onSelect(r.id)}
          className={`px-3 py-2.5 cursor-pointer text-sm ${selectedId === r.id ? 'text-white' : ''}`}
          style={{
            background: selectedId === r.id ? 'var(--bridge, #B04A32)' : 'transparent',
            borderBottom: '1px solid var(--fog-light, #e5e7eb)',
          }}
        >
          <div className="flex justify-between items-center">
            <span className="font-medium">{r.user_name}</span>
            <span className={`text-xs ${selectedId === r.id ? 'text-white/70' : 'text-gray-400'}`}>
              {timeAgo(r.received_at)}
            </span>
          </div>
          <div className={`text-xs mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap ${selectedId === r.id ? 'text-white/80' : 'text-gray-500'}`}>
            {r.body?.substring(0, 80) || '(no body)'}
          </div>
        </div>
      ))}
    </div>
  );
}

function UserContextPanel({ reply }: { reply: ReplyData }) {
  return (
    <div className="overflow-y-auto flex-1 p-4">
      {/* User header */}
      <div className="mb-3">
        <div className="text-sm font-semibold">{reply.user_name}</div>
        <div className="text-xs text-gray-500">{reply.user_email}</div>
      </div>

      {/* Score + membership */}
      <div className="flex gap-2 mb-3 flex-wrap">
        {reply.affinity_score != null && (
          <span
            className="text-xs px-2 py-0.5 rounded font-semibold"
            style={{
              background: scoreColor(reply.affinity_score) + '18',
              color: scoreColor(reply.affinity_score),
            }}
          >
            Score: {reply.affinity_score}
          </span>
        )}
        {reply.membership_status && (
          <span className="text-xs px-2 py-0.5 rounded bg-gray-100 text-gray-500">
            {reply.membership_status}
          </span>
        )}
      </div>

      {/* Social links */}
      {reply.social_connections.length > 0 && (
        <div className="flex gap-1.5 mb-3 flex-wrap">
          {reply.social_connections.map((sc, i) => (
            <a
              key={i}
              href={sc.profile_url || '#'}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-blue-600 no-underline"
            >
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
            </a>
          ))}
        </div>
      )}

      {/* Admin summary */}
      {reply.admin_summary && (
        <div className="text-xs text-gray-700 italic mb-3 p-2 bg-gray-50 rounded">
          {reply.admin_summary}
        </div>
      )}

      {/* Recent memories */}
      {reply.memories.length > 0 && (
        <div className="border-t border-gray-200 pt-2.5">
          <div className="text-xs font-semibold text-gray-500 mb-1.5">Recent Memories</div>
          {reply.memories.map((m, i) => (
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
    return <div className="p-6 text-gray-400 text-center">Loading inbox...</div>;
  }

  if (replies.length === 0) {
    return (
      <div className="p-12 text-center">
        <div className="text-base text-gray-500 mb-2">Inbox zero!</div>
        <div className="text-sm text-gray-400">No replies need review.</div>
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100vh-200px)] font-sans relative">
      {/* Toast */}
      {actionToast && (
        <div className="fixed bottom-5 right-5 bg-green-800 text-white px-5 py-2.5 rounded-md text-sm z-[9999] flex items-center gap-2">
          <span className="text-base">&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Reply queue */}
      <div className="w-60 border-r flex flex-col shrink-0" style={{ borderColor: 'var(--fog-dark, #d1d5db)', background: 'var(--fog-light, #f9fafb)' }}>
        <div className="px-3 py-2.5 text-sm font-semibold text-gray-500" style={{ borderBottom: '1px solid var(--fog-dark, #d1d5db)' }}>
          {replies.length} {replies.length === 1 ? 'reply' : 'replies'} to review
        </div>
        <ReplyList replies={replies} selectedId={selectedId} onSelect={setSelectedId} />
      </div>

      {/* Center: Response editor */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        {selected ? (
          <>
            {/* Reply header + body */}
            <div className="p-4 border-b border-gray-200 shrink-0">
              <div className="text-xs text-gray-500 mb-1.5">
                From: {selected.user_name} ({selected.user_email})
                {selected.subject && <span> · {selected.subject}</span>}
              </div>
              <div className="text-sm text-gray-800 leading-normal max-h-[120px] overflow-y-auto">
                {selected.body}
              </div>
            </div>

            {/* AI draft / editor */}
            <div className="flex-1 overflow-auto p-4">
              {selected.response ? (
                <>
                  <div className="text-xs font-semibold text-gray-500 mb-2">
                    AI Draft
                    {selected.response.status === 'generating' && <span className="text-amber-600"> (generating...)</span>}
                  </div>
                  {editing ? (
                    <textarea
                      ref={textareaRef}
                      value={editBody}
                      onChange={e => setEditBody(e.target.value)}
                      className="w-full min-h-[200px] p-2 border border-blue-600 rounded text-sm font-sans leading-normal resize-y"
                    />
                  ) : (
                    <div className="text-sm font-sans leading-normal text-gray-900 whitespace-pre-wrap">
                      {selected.response.body || selected.response.generated_body || '(no draft yet)'}
                    </div>
                  )}
                </>
              ) : (
                <div className="text-sm text-gray-400 text-center p-6">
                  No AI draft generated yet
                </div>
              )}
            </div>

            {/* Action bar */}
            <div className="px-4 py-2.5 border-t border-gray-200 flex gap-2 items-center bg-gray-50 shrink-0">
              <button
                onClick={handleApprove}
                disabled={!selected.response || !!loadingAction}
                className={`px-3.5 py-1.5 text-sm border-0 rounded text-white font-medium ${selected.response && !loadingAction ? 'cursor-pointer bg-emerald-600' : 'cursor-default bg-gray-300'}`}
              >
                [a] Approve & Send
              </button>
              <button
                onClick={handleSkip}
                disabled={!!loadingAction}
                className={`px-3.5 py-1.5 text-sm border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
              >
                [x] Skip
              </button>
              {selected.response && !editing && (
                <button
                  onClick={() => setEditing(true)}
                  className="px-3.5 py-1.5 text-sm border border-gray-300 rounded cursor-pointer bg-white font-medium"
                >
                  [e] Edit
                </button>
              )}
              {editing && (
                <button
                  onClick={() => setEditing(false)}
                  className="px-3.5 py-1.5 text-sm border border-gray-300 rounded cursor-pointer bg-white font-medium"
                >
                  Esc Cancel
                </button>
              )}
              {selected.response && (
                <button
                  onClick={handleRegenerate}
                  disabled={!!loadingAction}
                  className={`px-3.5 py-1.5 text-sm border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  [r] Regenerate
                </button>
              )}
              <div className="flex-1" />
              <span className="text-xs text-gray-400">j/k nav | a approve | x skip | e edit | r regen</span>
            </div>
          </>
        ) : (
          <div className="p-6 text-gray-400 text-center">Select a reply to review</div>
        )}
      </div>

      {/* Right: User context */}
      <div className="w-[280px] border-l flex flex-col overflow-hidden shrink-0" style={{ borderColor: 'var(--fog-dark, #d1d5db)', background: 'var(--fog-light, #f9fafb)' }}>
        <div className="px-3 py-2.5 text-sm font-semibold text-gray-500" style={{ borderBottom: '1px solid var(--fog-dark, #d1d5db)' }}>
          User Context
        </div>
        {selected ? (
          <UserContextPanel reply={selected} />
        ) : (
          <div className="p-6 text-gray-400 text-sm text-center">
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
