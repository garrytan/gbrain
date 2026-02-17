import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import autosize from 'autosize';
import { apiFetch, scoreColor, escapeHtml, digestBodyToPreviewHtml } from './shared/helpers';
import type { EmbeddableMedia } from './shared/helpers';

// ─── Types ──────────────────────────────────────────────────────

interface DigestRun {
  id: number;
  frequency: string;
  status: string;
  audience: string;
  special_instructions: string | null;
  total_count: number;
  generated_count: number;
  approved_count: number;
  sent_count: number;
  skipped_count: number;
  triggered_by: string;
  created_at: string;
  generation_started_at: string | null;
  generation_completed_at: string | null;
  sent_at: string | null;
}

interface EmailSummary {
  id: number;
  user_id: number;
  user_name: string;
  user_email: string;
  status: string;
  subject: string | null;
}

interface EmailDetail {
  id: number;
  user_id: number;
  user_name: string;
  user_email: string;
  status: string;
  generated_subject: string | null;
  generated_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  subject: string | null;
  body: string | null;
  edited: boolean;
  diff: string | null;
  user_context: Record<string, unknown>;
  post_data: Record<string, unknown>;
  membership_status: string | null;
  affinity_score: number | null;
  admin_summary: string | null;
  social_connections: { provider: string; username: string | null; profile_url: string | null }[];
  memories: { category: string; content: string }[];
  llm_prompt: string | null;
  llm_response: string | null;
  llm_model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  llm_duration_ms: number | null;
  error_message: string | null;
  generated_at: string | null;
  approved_at: string | null;
  sent_at: string | null;
}

interface EmbeddablePost {
  id: number;
  title: string;
  url: string;
}

interface DigestReviewerProps {
  digestRun: DigestRun;
  emailsUrl: string;
  statusUrl: string;
  sendQueuedUrl: string;
  regenerateUrl: string;
  embeddablePosts: EmbeddablePost[];
  embeddableMedia: EmbeddableMedia[];
  csrfToken: string;
}

// ─── Status Icons ───────────────────────────────────────────────

function statusIcon(status: string): string {
  switch (status) {
    case 'approved': return '\u25CF'; // filled circle
    case 'pending': return '\u25CB'; // open circle
    case 'generating': return '\u25D0'; // half circle
    case 'generated': return '\u25CB';
    case 'sending': return '\u25D0'; // half circle (in progress)
    case 'skipped': return '\u2298'; // circle with line
    case 'sent': return '\u2713'; // checkmark
    case 'failed': return '\u2717'; // x mark
    default: return '\u25CB';
  }
}

function statusColor(status: string): string {
  switch (status) {
    case 'approved': return '#2563eb';
    case 'pending': return '#6b7280';
    case 'generating': return '#d97706';
    case 'generated': return '#6b7280';
    case 'sending': return '#d97706';
    case 'skipped': return '#9ca3af';
    case 'sent': return '#059669';
    case 'failed': return '#dc2626';
    default: return '#6b7280';
  }
}

// (Shared helpers imported from ./shared/helpers)

// ─── Sub-Components ─────────────────────────────────────────────

function UserList({ emails, selectedId, onSelect }: {
  emails: EmailSummary[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  return (
    <div style={{ overflowY: 'auto', flex: 1 }}>
      {emails.map(e => (
        <div
          key={e.id}
          onClick={() => onSelect(e.id)}
          style={{
            padding: '8px 12px',
            cursor: 'pointer',
            background: selectedId === e.id ? 'var(--bridge, #B04A32)' : 'transparent',
            borderBottom: '1px solid var(--fog-light, #e5e7eb)',
            fontSize: '13px',
            color: selectedId === e.id ? 'white' : undefined,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{ color: selectedId === e.id ? 'rgba(255,255,255,0.8)' : statusColor(e.status), fontSize: '14px' }}>{statusIcon(e.status)}</span>
            <span style={{ fontWeight: 500, color: selectedId === e.id ? 'white' : undefined, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '180px', display: 'inline-block' }}>{e.user_name}</span>
          </div>
          <div style={{ color: selectedId === e.id ? 'rgba(255,255,255,0.7)' : '#9ca3af', fontSize: '11px', marginTop: '2px', paddingLeft: '20px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {e.user_email}
          </div>
        </div>
      ))}
    </div>
  );
}

function CollapsibleSection({ title, defaultOpen = false, children }: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ borderTop: '1px solid var(--fog-light, #e5e7eb)', marginTop: '12px' }}>
      <button
        onClick={() => setOpen(!open)}
        style={{
          width: '100%', textAlign: 'left', padding: '8px 0', border: 'none',
          background: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: 600,
          color: 'var(--text-secondary, #6b7280)',
        }}
      >
        {open ? '\u25BC' : '\u25B6'} {title}
      </button>
      {open && <div style={{ paddingBottom: '8px' }}>{children}</div>}
    </div>
  );
}

function UserContextPanel({ context }: { context: Record<string, unknown> }) {
  if (!context || Object.keys(context).length === 0) return null;

  const renderValue = (val: unknown): string => {
    if (val === null || val === undefined) return '-';
    if (typeof val === 'boolean') return val ? 'Yes' : 'No';
    const str = Array.isArray(val)
      ? val.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(', ')
      : typeof val === 'object' ? JSON.stringify(val, null, 2)
      : String(val);
    return str.length > 200 ? str.slice(0, 200) + '…' : str;
  };

  return (
    <CollapsibleSection title="User Context">
      <div style={{ fontSize: '12px', fontFamily: 'monospace', wordBreak: 'break-all', overflow: 'hidden' }}>
        {Object.entries(context).map(([key, val]) => (
          <div key={key} style={{ marginBottom: '4px' }}>
            <span style={{ color: '#6b7280' }}>{key}:</span>{' '}
            <span style={{ color: '#1f2937' }}>{renderValue(val)}</span>
          </div>
        ))}
      </div>
    </CollapsibleSection>
  );
}

function DiffPanel({ diff }: { diff: string | null }) {
  if (!diff) return null;
  return (
    <CollapsibleSection title="Diff (edited)">
      <pre style={{
        fontSize: '12px', fontFamily: 'monospace', whiteSpace: 'pre-wrap',
        background: '#fafafa', padding: '8px', borderRadius: '4px', margin: 0,
      }}>
        {diff.split('\n').map((line, i) => (
          <div key={i} style={{
            color: line.startsWith('+') ? '#059669' : line.startsWith('-') ? '#dc2626' : '#374151',
            background: line.startsWith('+') ? '#ecfdf5' : line.startsWith('-') ? '#fef2f2' : 'transparent',
          }}>
            {line}
          </div>
        ))}
      </pre>
    </CollapsibleSection>
  );
}

function AiLogsPanel({ detail }: { detail: EmailDetail }) {
  const [showPrompt, setShowPrompt] = useState(false);
  const [showResponse, setShowResponse] = useState(false);

  const cost = detail.input_tokens && detail.output_tokens
    ? ((detail.input_tokens * 0.0008 + detail.output_tokens * 0.004) / 1000).toFixed(4)
    : null;

  return (
    <CollapsibleSection title="AI Logs">
      <div style={{ fontSize: '12px' }}>
        <div style={{ display: 'flex', gap: '16px', marginBottom: '8px', color: '#6b7280' }}>
          <span>Model: {detail.llm_model || '-'}</span>
          <span>{detail.input_tokens || 0} in / {detail.output_tokens || 0} out</span>
          {detail.llm_duration_ms && <span>{(detail.llm_duration_ms / 1000).toFixed(1)}s</span>}
          {cost && <span>${cost}</span>}
        </div>
        {detail.llm_prompt && (
          <div>
            <button
              onClick={() => setShowPrompt(!showPrompt)}
              style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: '12px', color: '#2563eb', padding: 0 }}
            >
              {showPrompt ? '\u25BC' : '\u25B6'} Full Prompt
            </button>
            {showPrompt && (
              <div style={{ position: 'relative' }}>
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_prompt || '')}
                  style={{ position: 'absolute', top: 4, right: 4, fontSize: '11px', padding: '2px 6px', border: '1px solid #d1d5db', borderRadius: '3px', background: 'white', cursor: 'pointer' }}
                >
                  Copy
                </button>
                <pre style={{ fontSize: '11px', fontFamily: 'monospace', whiteSpace: 'pre-wrap', background: '#f9fafb', padding: '8px', borderRadius: '4px', maxHeight: '300px', overflowY: 'auto', margin: '4px 0' }}>
                  {detail.llm_prompt}
                </pre>
              </div>
            )}
          </div>
        )}
        {detail.llm_response && (
          <div style={{ marginTop: '4px' }}>
            <button
              onClick={() => setShowResponse(!showResponse)}
              style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: '12px', color: '#2563eb', padding: 0 }}
            >
              {showResponse ? '\u25BC' : '\u25B6'} Full Response
            </button>
            {showResponse && (
              <div style={{ position: 'relative' }}>
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_response || '')}
                  style={{ position: 'absolute', top: 4, right: 4, fontSize: '11px', padding: '2px 6px', border: '1px solid #d1d5db', borderRadius: '3px', background: 'white', cursor: 'pointer' }}
                >
                  Copy
                </button>
                <pre style={{ fontSize: '11px', fontFamily: 'monospace', whiteSpace: 'pre-wrap', background: '#f9fafb', padding: '8px', borderRadius: '4px', maxHeight: '300px', overflowY: 'auto', margin: '4px 0' }}>
                  {detail.llm_response}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function EmbedsReference({ posts, media }: { posts: EmbeddablePost[]; media: EmbeddableMedia[] }) {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const copy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  return (
    <CollapsibleSection title="Embeds Reference">
      <div style={{ fontSize: '12px' }}>
        {posts.length > 0 && (
          <div style={{ marginBottom: '8px' }}>
            <div style={{ fontWeight: 600, marginBottom: '4px', color: '#6b7280' }}>Posts</div>
            {posts.slice(0, 10).map(p => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '2px' }}>
                <span style={{ color: '#374151', flex: 1 }}>{p.title}</span>
                <button
                  onClick={() => copy(`[${p.title}](${p.url})`, `post-${p.id}`)}
                  style={{ fontSize: '11px', padding: '1px 4px', border: '1px solid #d1d5db', borderRadius: '3px', background: 'white', cursor: 'pointer', whiteSpace: 'nowrap' }}
                >
                  {copiedId === `post-${p.id}` ? 'Copied' : 'Copy link'}
                </button>
              </div>
            ))}
          </div>
        )}
        {media.length > 0 && (
          <div>
            <div style={{ fontWeight: 600, marginBottom: '4px', color: '#6b7280' }}>Media</div>
            {media.slice(0, 10).map(m => (
              <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '2px' }}>
                <span style={{ color: '#374151', flex: 1 }}>{`{{media:${m.id}}}`}</span>
                <button
                  onClick={() => copy(`{{media:${m.id}}}`, `media-${m.id}`)}
                  style={{ fontSize: '11px', padding: '1px 4px', border: '1px solid #d1d5db', borderRadius: '3px', background: 'white', cursor: 'pointer', whiteSpace: 'nowrap' }}
                >
                  {copiedId === `media-${m.id}` ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function GenerationProgress({ run, statusUrl, csrfToken, onComplete }: {
  run: DigestRun;
  statusUrl: string;
  csrfToken: string;
  onComplete: (run: DigestRun) => void;
}) {
  const [status, setStatus] = useState(run);
  const intervalRef = useRef<number | null>(null);

  useEffect(() => {
    if (status.status !== 'generating') return;
    intervalRef.current = window.setInterval(async () => {
      const res = await apiFetch(statusUrl, csrfToken);
      const data = await res.json();
      const updated = { ...status, ...data };
      setStatus(updated);
      if (data.status !== 'generating') {
        if (intervalRef.current) clearInterval(intervalRef.current);
        onComplete(updated);
      }
    }, 2000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [status.status]);

  const pct = status.total_count > 0
    ? Math.round(((status.generated_count + status.skipped_count) / status.total_count) * 100)
    : 0;

  return (
    <div style={{ padding: '16px', background: '#fffbeb', borderRadius: '6px', marginBottom: '16px' }}>
      <div style={{ fontWeight: 600, marginBottom: '8px' }}>Generating emails...</div>
      <div style={{ background: '#e5e7eb', borderRadius: '4px', height: '8px', marginBottom: '8px' }}>
        <div style={{ background: '#d97706', borderRadius: '4px', height: '8px', width: `${pct}%`, transition: 'width 0.3s' }} />
      </div>
      <div style={{ fontSize: '13px', color: '#6b7280' }}>
        {status.generated_count + status.skipped_count} / {status.total_count} ({pct}%)
      </div>
    </div>
  );
}

// ─── Right Panel: User Context ──────────────────────────────────

function DigestUserContextPanel({ detail }: { detail: EmailDetail }) {
  return (
    <div style={{ padding: '12px' }}>
      {/* User header */}
      <div style={{ marginBottom: '10px', overflow: 'hidden' }}>
        <div style={{ fontSize: '14px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{detail.user_name}</div>
        <div style={{ fontSize: '12px', color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{detail.user_email}</div>
      </div>

      {/* Score + membership */}
      <div style={{ display: 'flex', gap: '6px', marginBottom: '10px', flexWrap: 'wrap' }}>
        {detail.affinity_score != null && (
          <span style={{
            fontSize: '12px', padding: '2px 8px', borderRadius: '3px',
            background: scoreColor(detail.affinity_score) + '18',
            color: scoreColor(detail.affinity_score), fontWeight: 600,
          }}>
            Score: {detail.affinity_score}
          </span>
        )}
        {detail.membership_status && (
          <span style={{ fontSize: '12px', padding: '2px 8px', borderRadius: '3px', background: '#f3f4f6', color: '#6b7280' }}>
            {detail.membership_status}
          </span>
        )}
      </div>

      {/* Social links */}
      {detail.social_connections?.length > 0 && (
        <div style={{ display: 'flex', gap: '6px', marginBottom: '10px', flexWrap: 'wrap' }}>
          {detail.social_connections.map((sc, i) => (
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
      {detail.admin_summary && (
        <div style={{ fontSize: '12px', color: '#374151', fontStyle: 'italic', marginBottom: '10px', padding: '8px', background: '#f9fafb', borderRadius: '4px' }}>
          {detail.admin_summary}
        </div>
      )}

      {/* Recent memories */}
      {detail.memories?.length > 0 && (
        <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: '8px' }}>
          <div style={{ fontSize: '11px', fontWeight: 600, color: '#9ca3af', marginBottom: '4px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Memories</div>
          {detail.memories.map((m, i) => (
            <div key={i} style={{ fontSize: '12px', marginBottom: '3px', display: 'flex', gap: '4px' }}>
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

function DigestReviewer({
  digestRun: initialRun,
  emailsUrl,
  statusUrl,
  sendQueuedUrl,
  regenerateUrl,
  embeddablePosts,
  embeddableMedia,
  csrfToken,
}: DigestReviewerProps) {
  const [run, setRun] = useState<DigestRun>(initialRun);
  const [emails, setEmails] = useState<EmailSummary[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<EmailDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const bodyFocusedRef = useRef(false);
  const [simulateReplyText, setSimulateReplyText] = useState('');
  const [simulateReplyStatus, setSimulateReplyStatus] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);

  // Debounced preview body
  const [debouncedBody, setDebouncedBody] = useState(editBody);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedBody(editBody), 150);
    return () => clearTimeout(timer);
  }, [editBody]);

  const previewHtml = useMemo(
    () => digestBodyToPreviewHtml(debouncedBody, embeddableMedia),
    [debouncedBody, embeddableMedia]
  );

  const showActionToast = (message: string) => {
    setActionToast(message);
    setTimeout(() => setActionToast(null), 2500);
  };

  // Update URL hash when selection changes
  useEffect(() => {
    if (selectedId) {
      window.location.hash = `email-${selectedId}`;
    }
  }, [selectedId]);

  // Read hash on mount to auto-select, and listen for hashchange
  useEffect(() => {
    const readHash = () => {
      const match = window.location.hash.match(/^#email-(\d+)$/);
      if (match) setSelectedId(Number(match[1]));
    };
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  // Load email list (refetch when run status changes, e.g. generation completes)
  useEffect(() => {
    apiFetch(emailsUrl, csrfToken).then(r => r.json()).then(data => {
      setEmails(data);
      if (data.length > 0) {
        // Only auto-select first email if no hash-based selection
        setSelectedId(prev => prev ?? data[0].id);
      }
    });
  }, [emailsUrl, run.status]);

  // Load detail when selection or run status changes
  useEffect(() => {
    if (!selectedId) return;
    setLoading(true);
    const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
    apiFetch(emailUrl, csrfToken).then(r => r.json()).then(data => {
      setDetail(data);
      setEditSubject(data.subject || '');
      setEditBody(data.body || '');
      setLoading(false);
      // Sync emails array if detail status differs (e.g. email generated
      // between initial list load and detail fetch during generation).
      // Never overwrite optimistic send states with stale backend responses.
      setEmails(prev => {
        const existing = prev.find(e => e.id === data.id);
        if (existing && existing.status !== data.status) {
          if (existing.status === 'sending' || existing.status === 'sent') return prev;
          return prev.map(e => e.id === data.id ? { ...e, status: data.status, subject: data.subject || e.subject } : e);
        }
        return prev;
      });
    }).catch(() => setLoading(false));
  }, [selectedId]);

  // Poll for status transitions (pending/generating → generated, sending → sent)
  useEffect(() => {
    if (!selectedId || !detail || !['generating', 'pending', 'sending'].includes(detail.status)) return;
    const interval = setInterval(() => {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
      apiFetch(emailUrl, csrfToken).then(r => r.json()).then(data => {
        if (!['generating', 'pending', 'sending'].includes(data.status)) {
          setDetail(data);
          setEditSubject(data.subject || '');
          setEditBody(data.body || '');
          updateEmailStatus(selectedId, data.status, data.subject);
          clearInterval(interval);
        }
      });
    }, 2000);
    return () => clearInterval(interval);
  }, [selectedId, detail?.status]);

  // Autosize textarea
  useEffect(() => {
    if (bodyRef.current) autosize(bodyRef.current);
    return () => { if (bodyRef.current) autosize.destroy(bodyRef.current); };
  }, [detail?.id]);

  // Update autosize when body changes
  useEffect(() => {
    if (bodyRef.current) autosize.update(bodyRef.current);
  }, [editBody]);

  const currentIndex = emails.findIndex(e => e.id === selectedId);
  const currentStatus = currentIndex >= 0 ? emails[currentIndex].status : null;
  const isSent = currentStatus === 'sent' || currentStatus === 'sending';

  // ─── Button state machine ─────────────────────────────────
  //
  // ┌─────────────┬────────────┬─────────┬──────┬────────┐
  // │ State       │ [x]        │ [a]     │ Send │ Regen  │
  // ├─────────────┼────────────┼─────────┼──────┼────────┤
  // │ pending     │  -         │   -     │  -   │  -     │
  // │ generating  │  -         │   -     │  -   │  -     │
  // │ generated   │  Skip      │  Queue  │ Send │  ↻     │
  // │ approved    │  Skip      │   -     │  -   │  ↻     │
  // │ skipped     │  Unskip    │  Queue  │  -   │  ↻     │
  // │ sending     │  -         │   -     │  -   │  -     │
  // │ sent        │  -         │   -     │  -   │  -     │
  // └─────────────┴────────────┴─────────┴──────┴────────┘
  //
  const isActionable = ['generated', 'approved', 'skipped'].includes(currentStatus || '');

  const navigatePrev = () => {
    if (currentIndex > 0) setSelectedId(emails[currentIndex - 1].id);
  };

  const navigateNext = () => {
    if (currentIndex < emails.length - 1) setSelectedId(emails[currentIndex + 1].id);
  };

  const findNextPending = () => {
    for (let i = currentIndex + 1; i < emails.length; i++) {
      if (emails[i].status === 'pending' || emails[i].status === 'generated') return emails[i].id;
    }
    for (let i = 0; i < currentIndex; i++) {
      if (emails[i].status === 'pending' || emails[i].status === 'generated') return emails[i].id;
    }
    return null;
  };

  const updateEmailStatus = (id: number, status: string, subject?: string, prevStatus?: string) => {
    setEmails(prev => prev.map(e => e.id === id ? { ...e, status, subject: subject || e.subject } : e));
    // Centralized approved_count tracking
    if (status === 'approved' && prevStatus !== 'approved') {
      setRun(prev => ({ ...prev, approved_count: prev.approved_count + 1 }));
    } else if (prevStatus === 'approved' && status !== 'approved') {
      setRun(prev => ({ ...prev, approved_count: Math.max(0, prev.approved_count - 1) }));
    }
  };

  const handleApprove = useCallback(async () => {
    if (!selectedId || !detail || loadingAction || !isActionable || currentStatus === 'approved') return;
    const approveId = selectedId;
    const prevSt = currentStatus || 'generated';
    // Optimistic advance
    updateEmailStatus(approveId, 'approved', editSubject, prevSt);
    showActionToast('Approved');
    const next = findNextPending();
    if (next) setSelectedId(next);

    setLoadingAction('approve');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${approveId}/approve.json`);
      const body: Record<string, string> = {};
      if (editSubject !== detail.generated_subject) body.final_subject = editSubject;
      if (editBody !== detail.generated_body) body.final_body = editBody;
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
    } catch {
      // Rollback on failure
      updateEmailStatus(approveId, detail.status);
      showActionToast('Error approving');
    } finally {
      setLoadingAction(null);
    }
  }, [selectedId, detail, loadingAction, isActionable, currentStatus, editSubject, editBody, csrfToken, emailsUrl]);

  const handleSkip = useCallback(async () => {
    if (!selectedId || loadingAction || !isActionable) return;
    const skipId = selectedId;
    const prevSt = currentStatus || 'generated';
    const isUnskip = prevSt === 'skipped';

    if (isUnskip) {
      // Unskip: skipped → generated (keep content, stay on current email)
      updateEmailStatus(skipId, 'generated', undefined, prevSt);
      showActionToast('Unskipped');
    } else {
      // Skip: generated/approved → skipped (advance to next)
      updateEmailStatus(skipId, 'skipped', undefined, prevSt);
      showActionToast('Skipped');
      const next = findNextPending();
      if (next) setSelectedId(next);
    }

    setLoadingAction('skip');
    try {
      const action = isUnskip ? 'unskip' : 'skip';
      const emailUrl = emailsUrl.replace('.json', `/${skipId}/${action}.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
    } catch {
      // Rollback on failure
      updateEmailStatus(skipId, prevSt);
      showActionToast(isUnskip ? 'Error unskipping' : 'Error skipping');
    } finally {
      setLoadingAction(null);
    }
  }, [selectedId, loadingAction, isActionable, currentStatus, emails, csrfToken, emailsUrl]);

  const handleSendSingle = async () => {
    if (!selectedId || !detail || loadingAction || !isActionable || currentStatus !== 'generated') return;
    setLoadingAction('send');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/send_single.json`);
      const body: Record<string, string> = {};
      if (editSubject !== detail.generated_subject) body.final_subject = editSubject;
      if (editBody !== detail.generated_body) body.final_body = editBody;
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      updateEmailStatus(selectedId, 'sending', editSubject);
      showActionToast('Sending');
    } finally {
      setLoadingAction(null);
    }
  };

  const handleRegenerate = useCallback(async () => {
    if (!selectedId || loadingAction || !isActionable) return;
    const prevSt = currentStatus || 'generated';
    setLoadingAction('regenerate');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/regenerate.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
      updateEmailStatus(selectedId, 'pending', undefined, prevSt);
      setEditSubject('');
      setEditBody('');
      setDetail(prev => prev ? { ...prev, generated_subject: null, generated_body: null, final_subject: null, final_body: null, subject: '', body: '', diff: null, status: 'pending' } : prev);
    } finally {
      setLoadingAction(null);
    }
  }, [selectedId, loadingAction, isActionable, currentStatus, csrfToken, emailsUrl]);

  const handleSendQueued = async () => {
    const count = approvedCount;
    if (!count || !confirm(`Send ${count} queued emails?`)) return;
    // Optimistic update FIRST — before the await, so UI updates immediately
    // and no stale detail fetch can overwrite the state
    setEmails(prev => prev.map(e => e.status === 'approved' ? { ...e, status: 'sending' } : e));
    setRun(prev => ({ ...prev, approved_count: 0 }));
    showActionToast(`Sending ${count} emails...`);
    setLoadingAction('sendQueued');
    try {
      await apiFetch(sendQueuedUrl, csrfToken, { method: 'POST' });
    } finally {
      setLoadingAction(null);
    }
  };

  const handleSimulateReply = async () => {
    if (!selectedId || !simulateReplyText.trim()) return;
    setSimulateReplyStatus('sending');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/simulate_reply.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify({ body: simulateReplyText }) });
      setSimulateReplyStatus('sent');
      setSimulateReplyText('');
      setTimeout(() => setSimulateReplyStatus(null), 3000);
    } catch {
      setSimulateReplyStatus('error');
      setTimeout(() => setSimulateReplyStatus(null), 3000);
    }
  };

  // ─── Keyboard shortcuts ─────────────────────────────────────
  //
  // ┌──────────────────┐
  // │   BROWSING       │ ← default state (no INPUT/TEXTAREA focused)
  // │                  │
  // │ j/k = navigate   │
  // │ a = approve      │
  // │ x = skip/unskip  │
  // │ e = focus editor │
  // │ r = regenerate   │
  // │ ←/→ = prev/next  │
  // └───────┬──────────┘
  //         │ press 'e' or click textarea/input
  //         ▼
  // ┌──────────────────┐
  // │   EDITING        │ ← activeElement is INPUT/TEXTAREA/SELECT
  // │                  │
  // │ Esc = blur       │
  // │ ⌘⏎ = approve    │
  // │ all other keys   │
  // │   = type normally│
  // │                  │
  // │ ⌘/ctrl/alt+key   │
  // │ = pass to browser│
  // └───────┬──────────┘
  //         │ Esc or blur
  //         ▼
  //      BROWSING
  //
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (loadingAction) return;

      const target = e.target as HTMLElement;
      const isEditing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';

      if (isEditing) {
        if (e.key === 'Escape') {
          e.preventDefault();
          (target as HTMLElement).blur();
        }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          handleApprove();
        }
        return;
      }

      // Cmd+Enter / Ctrl+Enter: approve from anywhere
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleApprove();
        return;
      }

      // Never intercept browser shortcuts (Cmd+R, Ctrl+R, etc.)
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          navigateNext();
          break;
        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          navigatePrev();
          break;
        case 'ArrowLeft':
          navigatePrev();
          break;
        case 'ArrowRight':
          navigateNext();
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
          if (isActionable && bodyRef.current) bodyRef.current.focus();
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [emails, selectedId, editSubject, editBody, loadingAction, isActionable, handleApprove, handleSkip, handleRegenerate]);

  const approvedCount = emails.filter(e => e.status === 'approved').length;
  const pendingCount = emails.filter(e => ['pending', 'generated'].includes(e.status)).length;
  const skippedCount = emails.filter(e => e.status === 'skipped').length;
  const sendingCount = emails.filter(e => e.status === 'sending').length;
  const sentCount = emails.filter(e => e.status === 'sent').length;

  // Poll email list while any are sending (to update left panel status dots)
  useEffect(() => {
    if (sendingCount === 0) return;
    const interval = setInterval(() => {
      apiFetch(emailsUrl, csrfToken).then(r => r.json()).then((data: EmailSummary[]) => {
        // Selective merge: only update sending → sent transitions
        setEmails(prev => prev.map(local => {
          const remote = data.find(d => d.id === local.id);
          if (remote && (local.status === 'sending' || local.status === 'approved') && remote.status === 'sent') {
            return { ...local, status: 'sent' };
          }
          return local;
        }));
        // If selected email just transitioned to sent, refetch detail
        const selectedRemote = data.find(d => d.id === selectedId);
        if (selectedRemote && selectedRemote.status === 'sent') {
          const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
          apiFetch(emailUrl, csrfToken).then(r => r.json()).then(setDetail);
        }
      });
    }, 3000);
    return () => clearInterval(interval);
  }, [sendingCount, selectedId, emailsUrl, csrfToken]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', fontFamily: 'system-ui, -apple-system, sans-serif', position: 'relative' }}>
      {actionToast && (
        <div style={{ position: 'fixed', bottom: 20, right: 20, background: '#166534', color: 'white', padding: '10px 20px', borderRadius: 6, fontSize: 14, zIndex: 9999, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 16 }}>&#10003;</span> {actionToast}
        </div>
      )}

      {/* Three-pane row */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        {/* Left pane: user list */}
        <div style={{ width: '240px', borderRight: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
          <div style={{ padding: '12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)' }}>
            <div style={{ fontSize: '14px', fontWeight: 600 }}>
              {run.frequency.charAt(0).toUpperCase() + run.frequency.slice(1)} Digest
            </div>
            <div style={{ fontSize: '12px', color: '#6b7280', marginTop: '2px' }}>
              {new Date(run.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
            </div>
            <div style={{ fontSize: '11px', color: '#9ca3af', marginTop: '4px' }}>
              {run.total_count} users | {approvedCount} queued | {skippedCount} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
            </div>
          </div>
          <UserList emails={emails} selectedId={selectedId} onSelect={setSelectedId} />
        </div>

        {/* Center pane: email editor */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
          {/* Top bar */}
          <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#fafafa', flexShrink: 0 }}>
            <div style={{ fontSize: '13px', color: '#6b7280' }}>
              {approvedCount} queued | {skippedCount} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={handleSendQueued}
                disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                style={{
                  padding: '6px 12px', fontSize: '13px', borderRadius: '4px', border: 'none',
                  cursor: approvedCount > 0 && loadingAction !== 'sendQueued' ? 'pointer' : 'default',
                  background: approvedCount > 0 ? '#059669' : '#d1d5db', color: 'white',
                  opacity: loadingAction === 'sendQueued' ? 0.6 : 1,
                }}
              >
                {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
              </button>
            </div>
          </div>

          {/* Generation progress */}
          {run.status === 'generating' && (
            <div style={{ padding: '16px' }}>
              <GenerationProgress run={run} statusUrl={statusUrl} csrfToken={csrfToken} onComplete={setRun} />
            </div>
          )}

          {/* Email detail */}
          {loading ? (
            <div style={{ padding: '24px', color: '#9ca3af' }}>Loading...</div>
          ) : detail ? (
            <>
            <div style={{ flex: 1, overflow: 'auto', padding: '16px' }}>
              {/* Header */}
              <div style={{ fontSize: '13px', color: '#6b7280', marginBottom: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div>
                  <div>To: {detail.user_email} <a href={`/admin/users/${detail.user_id}`} target="_blank" rel="noopener noreferrer" style={{ fontSize: '12px', color: '#3b82f6', textDecoration: 'none', marginLeft: '6px' }}>[View User]</a></div>
                  <div>From: garry@garryslist.org</div>
                </div>
                {isActionable && (
                  <button onClick={handleRegenerate} disabled={!isActionable || !!loadingAction} style={{ padding: '4px 10px', fontSize: '12px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: !isActionable || loadingAction ? 'default' : 'pointer', background: 'white', color: '#6b7280', opacity: loadingAction === 'regenerate' ? 0.6 : 1 }}>
                    {loadingAction === 'regenerate' ? 'Regenerating...' : '\u21BB Regenerate'}
                  </button>
                )}
              </div>

              {/* Generating indicator */}
              {(detail.status === 'pending' || detail.status === 'generating') && !editBody && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px', marginBottom: '12px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '6px', fontSize: '13px', color: '#1d4ed8' }}>
                  <span style={{ display: 'inline-block', width: '14px', height: '14px', border: '2px solid #93c5fd', borderTopColor: '#1d4ed8', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                  Generating email...
                  <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
                </div>
              )}

              {/* Subject */}
              <div style={{ marginBottom: '12px' }}>
                <label style={{ fontSize: '12px', color: '#6b7280', display: 'block', marginBottom: '2px' }}>Subject</label>
                <input
                  type="text"
                  value={editSubject}
                  onChange={e => setEditSubject(e.target.value)}
                  style={{ width: '100%', padding: '8px', border: '1px solid #d1d5db', borderRadius: '4px', fontSize: '14px', boxSizing: 'border-box', background: 'white' }}
                />
              </div>

              {/* Body: side-by-side editor + preview */}
              <div style={{ display: 'flex', gap: '16px', marginBottom: '12px' }}>
                {/* Markdown editor */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <label style={{ fontSize: '12px', color: '#6b7280', display: 'block', marginBottom: '2px' }}>Markdown</label>
                  <textarea
                    ref={bodyRef}
                    value={editBody}
                    onChange={e => setEditBody(e.target.value)}
                    onFocus={() => { bodyFocusedRef.current = true; }}
                    onBlur={() => { bodyFocusedRef.current = false; }}
                    style={{
                      width: '100%', padding: '8px', border: '1px solid #d1d5db', borderRadius: '4px',
                      fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
                      resize: 'none', minHeight: '200px', boxSizing: 'border-box', background: 'white',
                    }}
                  />
                </div>
                {/* Rendered preview (debounced) */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <label style={{ fontSize: '12px', color: '#6b7280', display: 'block', marginBottom: '2px' }}>Preview</label>
                  <div
                    style={{
                      padding: '8px', border: '1px solid #d1d5db', borderRadius: '4px',
                      fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
                      minHeight: '200px', background: 'white', overflowWrap: 'break-word', color: '#222',
                    }}
                    dangerouslySetInnerHTML={{ __html: previewHtml }}
                  />
                </div>
              </div>

              {/* Error */}
              {detail.error_message && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '4px', padding: '8px', fontSize: '13px', color: '#dc2626', marginBottom: '12px' }}>
                  {detail.error_message}
                </div>
              )}

              {/* Simulate Reply (dev-only, for sent/sending emails) */}
              {isSent && (
                <div style={{ marginBottom: '16px', padding: '12px', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '6px' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px', color: '#166534' }}>Simulate Reply</div>
                  <textarea
                    value={simulateReplyText}
                    onChange={e => setSimulateReplyText(e.target.value)}
                    placeholder="Type a simulated reply from this user..."
                    style={{ width: '100%', minHeight: '60px', padding: '8px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', resize: 'vertical', fontFamily: 'inherit' }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
                    <button
                      onClick={handleSimulateReply}
                      disabled={!simulateReplyText.trim() || simulateReplyStatus === 'sending'}
                      style={{ padding: '4px 12px', fontSize: '12px', border: 'none', borderRadius: '4px', cursor: simulateReplyText.trim() && simulateReplyStatus !== 'sending' ? 'pointer' : 'default', background: '#166534', color: 'white', opacity: !simulateReplyText.trim() || simulateReplyStatus === 'sending' ? 0.5 : 1 }}
                    >
                      {simulateReplyStatus === 'sending' ? 'Sending...' : 'Send Reply'}
                    </button>
                    {simulateReplyStatus === 'sent' && <span style={{ fontSize: '12px', color: '#166534' }}>Reply created! Check user's Emails tab.</span>}
                    {simulateReplyStatus === 'error' && <span style={{ fontSize: '12px', color: '#dc2626' }}>Failed to simulate reply</span>}
                  </div>
                </div>
              )}
            </div>

            {/* Actions - pinned at bottom of center pane */}
            <div style={{ display: 'flex', gap: '8px', padding: '8px 16px', flexWrap: 'wrap', flexShrink: 0, borderTop: '1px solid var(--fog-dark, #d1d5db)', background: '#fafafa' }}>
              <button onClick={handleSkip} disabled={!isActionable || !!loadingAction} style={{ padding: '6px 12px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: !isActionable || loadingAction ? 'default' : 'pointer', background: 'white', opacity: !isActionable || loadingAction === 'skip' ? 0.6 : 1 }}>
                {loadingAction === 'skip' ? (currentStatus === 'skipped' ? 'Unskipping...' : 'Skipping...') : currentStatus === 'skipped' ? '[x] Unskip' : '[x] Skip'}
              </button>
              <button onClick={handleApprove} disabled={!isActionable || currentStatus === 'approved' || !!loadingAction} style={{ padding: '6px 12px', fontSize: '13px', border: 'none', borderRadius: '4px', cursor: !isActionable || currentStatus === 'approved' || loadingAction ? 'default' : 'pointer', background: isActionable && currentStatus !== 'approved' ? '#2563eb' : '#9ca3af', color: 'white', opacity: loadingAction === 'approve' ? 0.6 : 1 }}>
                {loadingAction === 'approve' ? 'Approving...' : <>[a] Approve & Queue {'\u25B6'}</>}
              </button>
              <button onClick={handleSendSingle} disabled={!isActionable || currentStatus !== 'generated' || !!loadingAction} style={{ padding: '6px 12px', fontSize: '13px', border: 'none', borderRadius: '4px', cursor: !isActionable || currentStatus !== 'generated' || loadingAction ? 'default' : 'pointer', background: isActionable && currentStatus === 'generated' ? '#059669' : '#9ca3af', color: 'white', opacity: loadingAction === 'send' ? 0.6 : 1 }}>
                {isSent ? 'Sent' : loadingAction === 'send' ? 'Sending...' : 'Approve & Send'}
              </button>
              <div style={{ flex: 1 }} />
              <button
                onClick={handleSendQueued}
                disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                style={{
                  padding: '6px 12px', fontSize: '13px', borderRadius: '4px', border: 'none',
                  cursor: approvedCount > 0 && loadingAction !== 'sendQueued' ? 'pointer' : 'default',
                  background: approvedCount > 0 ? '#059669' : '#d1d5db', color: 'white',
                  opacity: loadingAction === 'sendQueued' ? 0.6 : 1,
                }}
              >
                {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
              </button>
            </div>
            </>
          ) : (
            <div style={{ padding: '24px', color: '#9ca3af' }}>Select a user to review their email</div>
          )}
        </div>

        {/* Right pane: user context + panels */}
        <div style={{ width: '280px', borderLeft: '1px solid var(--fog-dark, #d1d5db)', display: 'flex', flexDirection: 'column', overflow: 'auto', background: 'var(--fog-light, #f9fafb)', flexShrink: 0 }}>
          <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--fog-dark, #d1d5db)', fontSize: '13px', fontWeight: 600, color: '#6b7280' }}>
            User Context
          </div>
          {detail ? (
            <div style={{ flex: 1, overflowY: 'auto' }}>
              <DigestUserContextPanel detail={detail} />
              <div style={{ padding: '0 12px 12px' }}>
                <EmbedsReference posts={embeddablePosts} media={embeddableMedia} />
                <DiffPanel diff={detail.diff} />
                <AiLogsPanel detail={detail} />
                <UserContextPanel context={detail.user_context} />
              </div>
            </div>
          ) : (
            <div style={{ padding: '24px', color: '#9ca3af', fontSize: '13px', textAlign: 'center' }}>
              Select a user
            </div>
          )}
        </div>
      </div>

      {/* Status bar */}
      <div style={{
        padding: '4px 16px',
        background: 'var(--earth-dark, #374151)',
        color: 'rgba(255,255,255,0.7)',
        fontSize: '11px',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
      }}>
        {`j/k nav \u00B7 a approve \u00B7 x ${currentStatus === 'skipped' ? 'unskip' : 'skip'} \u00B7 e edit \u00B7 r regen \u00B7 \u2318\u23CE approve from editor`}
      </div>
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountDigestReviewer(elementId: string) {
  const el = document.getElementById(elementId);
  if (!el) return;

  const props: DigestReviewerProps = {
    digestRun: JSON.parse(el.dataset.digestRun || '{}'),
    emailsUrl: el.dataset.emailsUrl || '',
    statusUrl: el.dataset.statusUrl || '',
    sendQueuedUrl: el.dataset.sendQueuedUrl || '',
    regenerateUrl: el.dataset.regenerateUrl || '',
    embeddablePosts: JSON.parse(el.dataset.embeddablePosts || '[]'),
    embeddableMedia: JSON.parse(el.dataset.embeddableMedia || '[]'),
    csrfToken: el.dataset.csrfToken || '',
  };

  const root = createRoot(el);
  root.render(<DigestReviewer {...props} />);
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-react-component="DigestReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountDigestReviewer(el.id);
    }
  });
});

document.addEventListener('turbo:load', () => {
  document.querySelectorAll('[data-react-component="DigestReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountDigestReviewer(el.id);
    }
  });
});

export { DigestReviewer, mountDigestReviewer };
export type { DigestReviewerProps, DigestRun, EmailSummary, EmailDetail };
