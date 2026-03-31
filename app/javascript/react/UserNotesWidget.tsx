import React, { useState, useEffect, useRef } from 'react';
import { apiFetch, timeAgo } from './shared/helpers';

interface UserNote {
  id: number;
  body: string;
  rating: number | null;
  author_name: string;
  author_id: number;
  created_at: string;
  can_delete: boolean;
}

export interface UserNotesWidgetProps {
  userId: number;
  csrfToken: string;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

export function UserNotesWidget({ userId, csrfToken }: UserNotesWidgetProps) {
  const [notes, setNotes] = useState<UserNote[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [body, setBody] = useState('');
  const [ratingInput, setRatingInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let cancelled = false;
    setNotes([]);
    setStatus('loading');
    setErrorMsg('');
    setBody('');

    apiFetch(`/admin/users/${userId}/user_notes.json`, csrfToken)
      ?.then(res => {
        if (!res.ok) throw new Error(`Failed to load notes (${res.status})`);
        return res.json();
      })
      ?.then((data: UserNote[]) => {
        if (!cancelled) {
          setNotes(Array.isArray(data) ? data : []);
          setStatus('ready');
        }
      })
      ?.catch(err => {
        if (!cancelled) {
          setErrorMsg(err.message || 'Failed to load notes');
          setStatus('error');
        }
      });

    return () => { cancelled = true; };
  }, [userId, csrfToken]);

  const parseRating = (val: string): number | null => {
    if (!val.trim()) return null;
    const n = parseInt(val, 10);
    if (isNaN(n) || n < 1 || n > 5) return null;
    return n;
  };

  const handleSubmit = async () => {
    const trimmed = body.trim();
    if (!trimmed || submitting) return;

    // Parse rating — ignore invalid input silently
    const rating = parseRating(ratingInput);
    if (ratingInput.trim() && rating === null) return; // invalid non-empty rating

    setSubmitting(true);

    // Optimistic add
    const tempNote: UserNote = {
      id: -Date.now(),
      body: trimmed,
      rating,
      author_name: 'You',
      author_id: -1,
      created_at: new Date().toISOString(),
      can_delete: true,
    };
    setNotes(prev => [tempNote, ...prev]);
    setBody('');
    setRatingInput('');

    try {
      const payload: Record<string, unknown> = { body: trimmed };
      if (rating !== null) payload.rating = rating;
      const res = await apiFetch(`/admin/users/${userId}/user_notes.json`, csrfToken, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Failed to save note');
      const saved: UserNote = await res.json();
      setNotes(prev => prev.map(n => n.id === tempNote.id ? saved : n));
    } catch {
      // Revert optimistic add
      setNotes(prev => prev.filter(n => n.id !== tempNote.id));
      setErrorMsg('Failed to save note');
      setBody(trimmed);
      setTimeout(() => setErrorMsg(''), 3000);
    } finally {
      setSubmitting(false);
      textareaRef.current?.focus();
    }
  };

  const handleDelete = async (noteId: number) => {
    if (!window.confirm('Delete this note?')) return;

    const prev = notes;
    setNotes(notes.filter(n => n.id !== noteId));

    try {
      const res = await apiFetch(`/admin/users/${userId}/user_notes/${noteId}.json`, csrfToken, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete note');
    } catch {
      setNotes(prev);
      setErrorMsg('Failed to delete note');
      setTimeout(() => setErrorMsg(''), 3000);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSubmit();
    }
  };

  // Author initials for the small avatar circle
  const initials = (name: string) => {
    if (!name) return '??';
    const parts = name.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.slice(0, 2).toUpperCase();
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <div className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide">Team Notes</div>
        {status === 'ready' && notes.length > 0 && (
          <span className="text-[10px] text-gray-400">{notes.length}</span>
        )}
      </div>

      {status === 'loading' && (
        <div className="text-[11px] text-gray-400 py-2">Loading...</div>
      )}

      {status === 'error' && (
        <div className="text-[11px] text-red-500 py-2">{errorMsg}</div>
      )}

      {status === 'ready' && notes.length === 0 && (
        <div className="text-[11px] text-gray-400 py-1">No notes yet</div>
      )}

      {status === 'ready' && notes.length > 0 && (
        <div className="space-y-0">
          {notes.map(note => (
            <div
              key={note.id}
              className="group relative pl-[22px] py-1.5 border-l-2 border-transparent hover:border-gray-300"
              style={{ transition: 'border-color 0.15s' }}
            >
              {/* Author initials circle */}
              <div
                className="absolute left-0 top-[7px] w-[16px] h-[16px] rounded-full flex items-center justify-center"
                style={{ background: '#e5e7eb', fontSize: '7px', fontWeight: 700, color: '#6b7280', letterSpacing: '-0.02em' }}
              >
                {initials(note.author_name)}
              </div>

              <div className="flex items-baseline gap-1 leading-none">
                <span className="text-[11px] font-medium text-gray-600">{note.author_name}</span>
                <span className="text-[10px] text-gray-400">{timeAgo(note.created_at)}</span>
                {note.rating != null && (
                  <span className="text-[10px] font-semibold" style={{
                    color: note.rating <= 2 ? '#dc2626' : note.rating >= 4 ? '#059669' : '#6b7280',
                  }}>
                    {'\u2605'}{note.rating}
                  </span>
                )}
                {note.can_delete && (
                  <button
                    onClick={() => handleDelete(note.id)}
                    className="opacity-0 group-hover:opacity-100 ml-auto text-gray-400 hover:text-red-500 leading-none px-1"
                    style={{ transition: 'opacity 0.1s, color 0.1s, font-size 0.1s', fontSize: '14px' }}
                    title="Delete note"
                  >
                    {'\u00D7'}
                  </button>
                )}
              </div>
              <div className="text-xs text-gray-700 leading-snug mt-0.5" style={{ wordBreak: 'break-word' }}>
                {note.body}
              </div>
            </div>
          ))}
        </div>
      )}

      {errorMsg && status === 'ready' && (
        <div className="text-[10px] text-red-500 mt-1">{errorMsg}</div>
      )}

      {/* Compose area */}
      {(status === 'ready' || status === 'error') && (
        <div className="mt-2">
          <textarea
            ref={textareaRef}
            value={body}
            onChange={e => setBody(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Add a note..."
            rows={2}
            className="w-full text-xs border border-gray-200 rounded px-2 py-1.5 resize-none focus:outline-none focus:border-gray-400 placeholder:text-gray-400"
            style={{ lineHeight: '1.4' }}
            disabled={submitting}
          />
          <div className="flex items-center justify-between mt-1">
            <div className="flex items-center gap-1">
              <input
                type="text"
                inputMode="numeric"
                value={ratingInput}
                onChange={e => setRatingInput(e.target.value)}
                placeholder="1-5"
                className="w-10 text-[11px] text-center border border-gray-200 rounded px-1 py-0.5 focus:outline-none focus:border-gray-400 placeholder:text-gray-400"
                disabled={submitting}
              />
              <span className="relative text-[10px] text-gray-400 cursor-help group/tip">
                rating &#9432;
                <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 w-max max-w-[200px] rounded-lg bg-gray-700 text-white text-[10px] leading-snug px-2.5 py-1.5 shadow-lg opacity-0 translate-y-1 group-hover/tip:opacity-100 group-hover/tip:translate-y-0 transition-all duration-200 z-50">
                  <span className="font-semibold">User Rating</span><br/>
                  1 terrible · 2 bad · 3 ok<br/>
                  4 good · 5 amazing
                  <span className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-gray-700" />
                </span>
              </span>
            </div>
            <button
              onClick={handleSubmit}
              disabled={!body.trim() || submitting}
              className="text-[11px] font-medium px-2.5 py-1 rounded disabled:opacity-40"
              style={{
                background: body.trim() && !submitting ? '#374151' : '#e5e7eb',
                color: body.trim() && !submitting ? '#fff' : '#9ca3af',
                transition: 'background 0.15s, color 0.15s',
                cursor: body.trim() && !submitting ? 'pointer' : 'default',
              }}
            >
              {submitting ? 'Saving...' : 'Add note'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Standalone mount for ERB pages ─────────────────────────────────────────

function mountUserNotesWidget(el: Element) {
  if (el.getAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const userId = parseInt(el.getAttribute('data-user-id') || '0', 10);
  const csrfToken = el.getAttribute('data-csrf-token') ||
    document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  if (!userId) return;

  import('react-dom/client').then(({ createRoot }) => {
    createRoot(el).render(<UserNotesWidget userId={userId} csrfToken={csrfToken} />);
  });
}

function initUserNotesWidgets() {
  document.querySelectorAll('[data-react-component="UserNotesWidget"]').forEach(mountUserNotesWidget);
}

document.addEventListener('DOMContentLoaded', initUserNotesWidgets);
document.addEventListener('turbo:load', initUserNotesWidgets);
