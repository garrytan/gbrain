import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import autosize from 'autosize';
import { apiFetch, escapeHtml, digestBodyToPreviewHtml, statusIcon, statusColor } from './shared/helpers';
import { useToast, Toast } from './shared/useToast';
import { ItemList, FilterTabs, SidebarSearch } from './shared/ItemList';
import { UserContextPanel } from './shared/UserContextPanel';
import type { ScreeningFlag } from './shared/types';
import { useListNavigation } from './shared/useListNavigation';
import { useHashSelection } from './shared/useHashSelection';
import { useIsMobile } from './shared/useIsMobile';
import { MobileOverlay, MobileHeaderBar } from './shared/MobileLayout';
import DeliveryTimeline from './shared/DeliveryTimeline';
import type { DeliveryEvent } from './shared/DeliveryTimeline';
import SendingProgress from './shared/SendingProgress';

// ─── Types ──────────────────────────────────────────────────────

interface EventEmailRun {
  id: number;
  email_type: string;
  event_name: string;
  event_date: string;
  event_location: string;
  status: string;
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
  personal_references: Record<string, unknown> | null;
  membership_status: string | null;
  affinity_score: number | null;
  admin_summary: string | null;
  social_connections: { provider: string; username: string | null; profile_url: string | null; verified?: boolean }[];
  memories: { category: string; content: string }[];
  location?: string | null;
  applied_at?: string | null;
  approved_at?: string | null;
  lifetime?: boolean;
  recommendation?: string | null;
  affinity_reasoning?: string | null;
  flags?: ScreeningFlag[] | null;
  essays?: Record<string, string | null> | null;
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
  delivery_events?: DeliveryEvent[];
  rendered_preview_html?: string | null;
}

interface EventEmailReviewerProps {
  eventEmailRun: EventEmailRun;
  emailsUrl: string;
  statusUrl: string;
  sendQueuedUrl: string;
  retryFailedUrl: string;
  regenerateUrl: string;
  approveAllUrl: string;
  csrfToken: string;
}

// ─── Helpers ────────────────────────────────────────────────────

function emailTypeLabel(emailType: string): string {
  switch (emailType) {
    case 'initial_invite': return 'Initial Invite';
    case 'follow_up': return 'Follow-up';
    case 'you_should_meet': return 'You Should Meet';
    default: return emailType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }
}

function formatEventDate(dateStr: string): string {
  const date = new Date(dateStr);
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// (statusIcon, statusColor imported from ./shared/helpers)

// ─── Sub-Components ─────────────────────────────────────────────

function CollapsibleSection({ title, defaultOpen = false, children }: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-t border-[var(--fog-light,#e5e7eb)] mt-3">
      <button
        onClick={() => setOpen(!open)}
        className="w-full text-left py-2 border-0 bg-transparent cursor-pointer text-[13px] font-semibold text-[var(--text-secondary,#6b7280)]"
      >
        {open ? '\u25BC' : '\u25B6'} {title}
      </button>
      {open && <div className="pb-2">{children}</div>}
    </div>
  );
}

function UserContextDebugPanel({ context }: { context: Record<string, unknown> }) {
  if (!context || Object.keys(context).length === 0) return null;

  const renderValue = (val: unknown): string => {
    if (val === null || val === undefined) return '-';
    if (typeof val === 'boolean') return val ? 'Yes' : 'No';
    const str = Array.isArray(val)
      ? val.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(', ')
      : typeof val === 'object' ? JSON.stringify(val, null, 2)
      : String(val);
    return str.length > 200 ? str.slice(0, 200) + '\u2026' : str;
  };

  return (
    <CollapsibleSection title="User Context">
      <div className="text-xs font-mono break-all overflow-hidden">
        {Object.entries(context).map(([key, val]) => (
          <div key={key} className="mb-1">
            <span className="text-gray-500">{key}:</span>{' '}
            <span className="text-gray-800">{renderValue(val)}</span>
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
      <pre className="text-xs font-mono whitespace-pre-wrap bg-[#fafafa] p-2 rounded m-0">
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
      <div className="text-xs">
        <div className="flex gap-4 mb-2 text-gray-500">
          <span>Model: {detail.llm_model || '-'}</span>
          <span>{detail.input_tokens || 0} in / {detail.output_tokens || 0} out</span>
          {detail.llm_duration_ms && <span>{(detail.llm_duration_ms / 1000).toFixed(1)}s</span>}
          {cost && <span>${cost}</span>}
        </div>
        {detail.llm_prompt && (
          <div>
            <button
              onClick={() => setShowPrompt(!showPrompt)}
              className="border-0 bg-transparent cursor-pointer text-xs text-blue-600 p-0"
            >
              {showPrompt ? '\u25BC' : '\u25B6'} Full Prompt
            </button>
            {showPrompt && (
              <div className="relative">
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_prompt || '')}
                  className="absolute top-1 right-1 text-[11px] px-1.5 py-0.5 border border-gray-300 rounded-sm bg-white cursor-pointer"
                >
                  Copy
                </button>
                <pre className="text-[11px] font-mono whitespace-pre-wrap bg-gray-50 p-2 rounded max-h-[300px] overflow-y-auto my-1">
                  {detail.llm_prompt}
                </pre>
              </div>
            )}
          </div>
        )}
        {detail.llm_response && (
          <div className="mt-1">
            <button
              onClick={() => setShowResponse(!showResponse)}
              className="border-0 bg-transparent cursor-pointer text-xs text-blue-600 p-0"
            >
              {showResponse ? '\u25BC' : '\u25B6'} Full Response
            </button>
            {showResponse && (
              <div className="relative">
                <button
                  onClick={() => navigator.clipboard.writeText(detail.llm_response || '')}
                  className="absolute top-1 right-1 text-[11px] px-1.5 py-0.5 border border-gray-300 rounded-sm bg-white cursor-pointer"
                >
                  Copy
                </button>
                <pre className="text-[11px] font-mono whitespace-pre-wrap bg-gray-50 p-2 rounded max-h-[300px] overflow-y-auto my-1">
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

function GenerationProgress({ run, statusUrl, csrfToken, onComplete }: {
  run: EventEmailRun;
  statusUrl: string;
  csrfToken: string;
  onComplete: (run: EventEmailRun) => void;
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

  const processed = status.generated_count + status.skipped_count;
  const pct = status.total_count > 0
    ? Math.round((processed / status.total_count) * 100)
    : 0;

  return (
    <div className="p-4 bg-amber-50 rounded-md mb-4">
      <div className="font-semibold mb-2">Generating emails...</div>
      <div className="bg-gray-200 rounded h-2 mb-2">
        <div className="bg-amber-600 rounded h-2 transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[13px] text-gray-500">
        {processed} / {status.total_count} ({pct}%)
        {status.generated_count > 0 && <span> · {status.generated_count} generated</span>}
        {status.skipped_count > 0 && <span> · {status.skipped_count} skipped</span>}
        {(status.failed_count || 0) > 0 && <span className="text-red-600"> · {status.failed_count} failed</span>}
      </div>
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

function EventEmailReviewer({
  eventEmailRun: initialRun,
  emailsUrl,
  statusUrl,
  sendQueuedUrl,
  retryFailedUrl,
  regenerateUrl,
  approveAllUrl,
  csrfToken,
}: EventEmailReviewerProps) {
  const [run, setRun] = useState<EventEmailRun>(initialRun);
  const [emails, setEmails] = useState<EmailSummary[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<EmailDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const actionInFlightRef = useRef(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const bodyFocusedRef = useRef(false);
  const [simulateReplyText, setSimulateReplyText] = useState('');
  const [simulateReplyStatus, setSimulateReplyStatus] = useState<string | null>(null);
  const [digestFilter, setDigestFilter] = useState<string>('to_review');
  const digestFilterRef = useRef(digestFilter);
  digestFilterRef.current = digestFilter;
  const [digestSearch, setDigestSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [counts, setCounts] = useState<Record<string, number>>({ to_review: 0, skipped: 0, sent: 0, all: 0, send_failed: 0, generation_failed: 0 });
  const { toast: actionToast, showToast: showActionToast } = useToast();

  // Debounced search (300ms) — triggers server re-fetch
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(digestSearch), 300);
    return () => clearTimeout(timer);
  }, [digestSearch]);

  // Debounced preview body
  const [debouncedBody, setDebouncedBody] = useState(editBody);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedBody(editBody), 150);
    return () => clearTimeout(timer);
  }, [editBody]);

  // YSM emails use server-rendered preview (includes structured group/member sections from the mailer template).
  // Other email types use client-side rendering since the body IS the whole email.
  const previewHtml = useMemo(
    () => detail?.rendered_preview_html || (digestBodyToPreviewHtml(debouncedBody, []) + '<p style="font-size:11px;color:#a0a0a0;margin-top:24px">To unsubscribe from all emails, click <a href="https://garryslist.org/account" style="color:#4A90D9;text-decoration:underline">here</a></p>'),
    [debouncedBody, detail?.rendered_preview_html]
  );

  // Sync selected email <-> URL hash (e.g. #email-42)
  useHashSelection('email', selectedId, setSelectedId);

  // Build list URL with server-side filter/search params
  const listUrl = useMemo(() => {
    const url = new URL(emailsUrl, window.location.origin);
    url.searchParams.set('filter', digestFilter);
    if (debouncedSearch) url.searchParams.set('q', debouncedSearch);
    return url.pathname + url.search;
  }, [emailsUrl, digestFilter, debouncedSearch]);

  // Refetch counts from server (called after actions)
  const refetchCounts = useCallback(() => {
    const url = new URL(emailsUrl, window.location.origin);
    url.searchParams.set('filter', 'all');
    apiFetch(url.pathname + url.search, csrfToken).then(r => r.json()).then(data => {
      if (data.counts) setCounts(data.counts);
    }).catch(() => {});
  }, [emailsUrl, csrfToken]);

  // Load email list with server-side filtering (refetch on filter/search/run status change).
  // Skip refetch when entering 'sending' — SendingProgress handles list updates via its own polling,
  // and refetching here would clobber the optimistic approved→sending update.
  useEffect(() => {
    if (run.status === 'sending') return;
    apiFetch(listUrl, csrfToken).then(r => r.json()).then(data => {
      const items = data.items || data;
      setEmails(items);
      if (data.counts) setCounts(data.counts);
      if (items.length > 0) {
        // Only auto-select first email if no hash-based selection
        setSelectedId(prev => prev ?? items[0].id);
      }
    });
  }, [listUrl, run.status, refreshKey]);

  // Load detail when selection or run status changes
  useEffect(() => {
    if (!selectedId) return;
    setLoading(true);
    const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
    apiFetch(emailUrl, csrfToken).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then(data => {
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
    }).catch((err) => {
      console.error('[EventEmailReviewer] Detail fetch failed:', err);
      setLoading(false);
    });
  }, [selectedId]);

  // Poll for status transitions (pending/generating -> generated, sending -> sent)
  useEffect(() => {
    if (!selectedId || !detail || !['generating', 'pending', 'sending'].includes(detail.status)) return;
    const interval = setInterval(() => {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
      apiFetch(emailUrl, csrfToken).then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }).then(data => {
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

  const { navigateNext, navigatePrev, removeItem } = useListNavigation(emails, selectedId, setSelectedId);

  // ─── State Machine ──────────────────────────────────────────
  //
  //                    EVENT EMAIL LIFECYCLE
  //
  //   pending ──> generating ──> generated ──┬──> approved ──> sending ──> sent
  //                   |              |        |
  //                   v        [r] regen   [x] skip
  //                 failed ──>       |        |
  //              [r] regen         skipped <───┘
  //              [x] skip        [x] unskip
  //
  const isActionable = ['generated', 'approved', 'skipped', 'failed'].includes(currentStatus || '');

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
    // Refetch server-side counts after status change
    refetchCounts();
  };

  const handleApprove = useCallback(async () => {
    if (!selectedId || !detail || actionInFlightRef.current || !isActionable || currentStatus === 'approved' || currentStatus === 'failed') return;
    actionInFlightRef.current = true;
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
      refetchCounts();
    } catch {
      // Rollback on failure
      updateEmailStatus(approveId, detail.status);
      showActionToast('Error approving');
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  }, [selectedId, detail, isActionable, currentStatus, editSubject, editBody, csrfToken, emailsUrl, refetchCounts]);

  const handleSkip = useCallback(async () => {
    if (!selectedId || actionInFlightRef.current || !isActionable) return;
    actionInFlightRef.current = true;
    const skipId = selectedId;
    const prevSt = currentStatus || 'generated';
    const isUnskip = prevSt === 'skipped';

    if (isUnskip) {
      // Unskip: skipped -> generated (keep content, stay on current email)
      updateEmailStatus(skipId, 'generated', undefined, prevSt);
      showActionToast('Unskipped');
    } else {
      // Skip: generated/approved/failed -> skipped (advance to next)
      if (digestFilter === 'to_review') {
        removeItem(skipId, setEmails);
        refetchCounts();
      } else {
        updateEmailStatus(skipId, 'skipped', undefined, prevSt);
        const next = findNextPending();
        if (next) setSelectedId(next);
      }
      // Clear stale error banner when skipping a failed email
      if (prevSt === 'failed') {
        setDetail(prev => prev ? { ...prev, error_message: null, status: 'skipped' } : prev);
      }
      showActionToast('Skipped');
    }

    setLoadingAction('skip');
    try {
      const action = isUnskip ? 'unskip' : 'skip';
      const emailUrl = emailsUrl.replace('.json', `/${skipId}/${action}.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Rollback on failure
      if (!isUnskip && digestFilter === 'to_review') {
        setRefreshKey(k => k + 1); // Trigger refetch to restore
      } else {
        updateEmailStatus(skipId, prevSt);
      }
      showActionToast(isUnskip ? 'Error unskipping' : 'Error skipping');
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  }, [selectedId, isActionable, currentStatus, digestFilter, removeItem, emails, csrfToken, emailsUrl, refetchCounts]);

  const handleSendSingle = async () => {
    if (!selectedId || !detail || actionInFlightRef.current || !isActionable || currentStatus !== 'generated') return;
    actionInFlightRef.current = true;
    setLoadingAction('send');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/send_single.json`);
      const body: Record<string, string> = {};
      if (editSubject !== detail.generated_subject) body.final_subject = editSubject;
      if (editBody !== detail.generated_body) body.final_body = editBody;
      await apiFetch(emailUrl, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      updateEmailStatus(selectedId, 'sending', editSubject);
      setDetail(prev => prev ? { ...prev, status: 'sending' } : prev);
      showActionToast('Sending');
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  };

  const handleRegenerate = useCallback(async () => {
    if (!selectedId || actionInFlightRef.current || !isActionable) return;
    actionInFlightRef.current = true;
    const prevSt = currentStatus || 'generated';
    setLoadingAction('regenerate');
    try {
      const emailUrl = emailsUrl.replace('.json', `/${selectedId}/regenerate.json`);
      await apiFetch(emailUrl, csrfToken, { method: 'POST' });
      updateEmailStatus(selectedId, 'pending', undefined, prevSt);
      setEditSubject('');
      setEditBody('');
      setDetail(prev => prev ? { ...prev, generated_subject: null, generated_body: null, final_subject: null, final_body: null, subject: '', body: '', diff: null, error_message: null, status: 'pending' } : prev);
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  }, [selectedId, isActionable, currentStatus, csrfToken, emailsUrl]);

  const handleBulkRegenerate = async () => {
    if (!confirm('Regenerate all emails in this run? This will re-generate every email.')) return;
    setLoadingAction('bulkRegenerate');
    try {
      await apiFetch(regenerateUrl, csrfToken, { method: 'POST', body: JSON.stringify({ scope: 'all' }) });
      setRun(prev => ({ ...prev, status: 'generating' }));
      setRefreshKey(k => k + 1);
      showActionToast('Regenerating all emails...');
    } catch {
      showActionToast('Error starting regeneration');
    } finally {
      setLoadingAction(null);
    }
  };

  const sendInFlightRef = useRef(false);

  const handleSendQueued = async () => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;

    const count = approvedCount;
    if (!count || !confirm(`Send ${count} queued emails?`)) {
      sendInFlightRef.current = false;
      return;
    }
    // Optimistic update FIRST — before the await, so UI updates immediately
    // and no stale detail fetch can overwrite the state
    setEmails(prev => prev.map(e => e.status === 'approved' ? { ...e, status: 'sending' } : e));
    setRun(prev => ({ ...prev, approved_count: 0 }));
    showActionToast(`Sending ${count} emails...`);
    setLoadingAction('sendQueued');
    try {
      const res = await apiFetch(sendQueuedUrl, csrfToken, { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Server error (${res.status})`);
      }
      setRun(prev => ({ ...prev, status: 'sending' }));
    } catch (e) {
      // Revert optimistic update
      setEmails(prev => prev.map(em => em.status === 'sending' ? { ...em, status: 'approved' } : em));
      setRun(prev => ({ ...prev, approved_count: count }));
      showActionToast(`Error: ${e instanceof Error ? e.message : 'Failed to send'}`);
    } finally {
      setLoadingAction(null);
      sendInFlightRef.current = false;
    }
  };

  const handleApproveAll = async () => {
    const count = generatedCount;
    if (!count) return;
    // Optimistic update
    setEmails(prev => prev.map(e => e.status === 'generated' ? { ...e, status: 'approved' } : e));
    setRun(prev => ({ ...prev, approved_count: prev.approved_count + count }));
    showActionToast(`Queued ${count} emails`);
    setLoadingAction('approveAll');
    try {
      await apiFetch(approveAllUrl, csrfToken, { method: 'POST' });
    } catch {
      // Rollback on failure
      setEmails(prev => prev.map(e => e.status === 'approved' ? { ...e, status: 'generated' } : e));
      setRun(prev => ({ ...prev, approved_count: Math.max(0, prev.approved_count - count) }));
      showActionToast('Error queueing all');
    } finally {
      setLoadingAction(null);
    }
  };

  const handleRetryFailed = async () => {
    const sendFailedCount = counts.send_failed || 0;
    if (!sendFailedCount || !confirm(`This will SEND ${sendFailedCount} emails to real users.\n\nThese are emails that were generated successfully but failed during delivery.\n\nContinue?`)) return;
    setLoadingAction('retryFailed');
    showActionToast(`Resending ${sendFailedCount} failed emails...`);
    try {
      const res = await apiFetch(retryFailedUrl, csrfToken, { method: 'POST' });
      const data = await res.json();
      showActionToast(`Sent ${data.sent}${data.failed ? `, ${data.failed} failed` : ''}`);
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
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (actionInFlightRef.current) return;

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
          if (isActionable && currentStatus !== 'failed' && bodyRef.current) bodyRef.current.focus();
          break;
        case 'r':
          e.preventDefault();
          handleRegenerate();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [emails, selectedId, editSubject, editBody, isActionable, handleApprove, handleSkip, handleRegenerate]);

  // Derive local counts for status-specific UI elements (approved queue, sending spinner)
  const approvedCount = emails.filter(e => e.status === 'approved').length;
  const pendingCount = emails.filter(e => ['pending', 'generated'].includes(e.status)).length;
  const generatedCount = emails.filter(e => e.status === 'generated').length;
  const sendingCount = emails.filter(e => e.status === 'sending').length;
  const failedCount = emails.filter(e => e.status === 'failed').length;

  // Poll email list while any are sending (to update left panel status dots).
  // Disabled when run.status === 'sending' — SendingProgress handles polling then.
  useEffect(() => {
    if (sendingCount === 0 || run.status === 'sending') return;
    const interval = setInterval(() => {
      apiFetch(listUrl, csrfToken).then(r => r.json()).then((resp) => {
        const data: EmailSummary[] = resp.items || resp;
        if (resp.counts) setCounts(resp.counts);
        // Selective merge: update sending/approved → terminal transitions
        if (digestFilterRef.current === 'to_review') {
          // Remove done items from to_review filter.
          // Note: sent emails are excluded by the to_review server filter,
          // so they'll be missing from `data` rather than having status 'sent'.
          setEmails(prev => {
            const toRemove = new Set<number>();
            prev.forEach(local => {
              if (local.status === 'sending' || local.status === 'approved') {
                const remote = data.find((d: EmailSummary) => d.id === local.id);
                if (!remote || remote.status === 'sent') {
                  toRemove.add(local.id);
                }
              }
            });
            if (toRemove.size > 0) {
              const filtered = prev.filter(e => !toRemove.has(e.id));
              if (filtered.length === 0) {
                setSelectedId(null);
              } else if (toRemove.has(selectedId!)) {
                setSelectedId(filtered[0].id);
              }
              return filtered;
            }
            return prev;
          });
        } else {
          setEmails(prev => prev.map(local => {
            const remote = data.find((d: EmailSummary) => d.id === local.id);
            if (local.status === 'sending' || local.status === 'approved') {
              if (!remote) return { ...local, status: 'sent' };
              if (remote.status === 'sent') return { ...local, status: 'sent' };
            }
            return local;
          }));
        }
        // If selected email just transitioned to sent, refetch detail
        const selectedRemote = data.find(d => d.id === selectedId);
        if (selectedRemote && selectedRemote.status === 'sent') {
          const emailUrl = emailsUrl.replace('.json', `/${selectedId}.json`);
          apiFetch(emailUrl, csrfToken).then(r => r.json()).then(setDetail);
        }
      });
    }, 3000);
    return () => clearInterval(interval);
  }, [sendingCount, run.status, selectedId, listUrl, csrfToken]);

  // Mobile layout state
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const handleSidebarSelect = useCallback((id: number) => {
    setSelectedId(id);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // ─── Extracted content (rendered once, placed in desktop panel or mobile overlay) ───

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--fog-light,#f9fafb)]">
      <div className="p-3 border-b border-[var(--fog-dark,#d1d5db)]">
        <div className="text-sm font-semibold">
          {emailTypeLabel(run.email_type)}
        </div>
        <div className="text-xs text-gray-500 mt-0.5">
          {run.event_name} &middot; {formatEventDate(run.event_date)}
        </div>
        <FilterTabs
          active={digestFilter}
          onChange={setDigestFilter}
          tabs={[
            { key: 'to_review', label: 'To Review' },
            { key: 'skipped', label: 'Skipped' },
            { key: 'sent', label: 'Sent' },
            { key: 'all', label: 'All' },
          ]}
        />
        <div className="text-[11px] text-gray-400 mt-1 mb-1.5">
          {run.total_count} users | {approvedCount} queued | {counts.skipped || 0} skipped | {pendingCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{(counts.sent || 0) > 0 ? ` | ${counts.sent} sent` : ''}{(counts.send_failed || 0) > 0 ? ` | ${counts.send_failed} send failed` : ''}{(counts.generation_failed || 0) > 0 ? ` | ${counts.generation_failed} gen failed` : ''}
        </div>
        <SidebarSearch value={digestSearch} onChange={setDigestSearch} placeholder="Search by name or email..." />
      </div>
      <ItemList
        items={emails.map(e => ({ id: e.id, label: e.user_name, subLabel: e.user_email, status: e.status }))}
        selectedId={selectedId}
        onSelect={handleSidebarSelect}
      />
    </div>
  );

  const contextContent = detail ? (
    <div className="flex-1 overflow-y-auto">
      <UserContextPanel
        name={detail.user_name}
        email={detail.user_email}
        userId={detail.user_id}
        affinityScore={detail.affinity_score}
        adminSummary={detail.admin_summary}
        membershipStatus={detail.membership_status}
        location={detail.location}
        appliedAt={detail.applied_at}
        approvedAt={detail.approved_at}
        lifetime={detail.lifetime}
        recommendation={detail.recommendation}
        affinityReasoning={detail.affinity_reasoning}
        flags={detail.flags}
        essays={detail.essays}
        socialConnections={detail.social_connections || []}
        memories={detail.memories || []}
        csrfToken={csrfToken}
      />
      <div className="px-3 pb-3">
        <DiffPanel diff={detail.diff} />
        <AiLogsPanel detail={detail} />
        <UserContextDebugPanel context={detail.user_context} />
      </div>
    </div>
  ) : (
    <div className="p-6 text-gray-400 text-[13px] text-center">Select a user</div>
  );

  return (
    <div className="flex flex-col h-full font-sans relative">
      <Toast message={actionToast} />

      {/* Mobile header bar */}
      {isMobile && (
        <MobileHeaderBar
          title={detail ? detail.user_name : 'Event Email'}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenInfo={() => setInfoOpen(true)}
        />
      )}

      {/* Three-pane row */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left pane: user list (desktop only) */}
        {!isMobile && (
          <div className="w-60 border-r border-[var(--fog-dark,#d1d5db)] flex flex-col shrink-0">
            {sidebarContent}
          </div>
        )}

        {/* Center pane: email editor */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          {/* Top bar */}
          <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
            <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
              Event Email &middot; {emailTypeLabel(run.email_type)} &middot; {run.event_name} &middot; {formatEventDate(run.event_date)}
            </div>
            <div className={`flex ${isMobile ? 'gap-1.5' : 'gap-2'}`}>
              {generatedCount > 0 && (
                <button
                  onClick={handleApproveAll}
                  disabled={loadingAction === 'approveAll'}
                  className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white bg-blue-600 cursor-pointer`}
                  style={{ opacity: loadingAction === 'approveAll' ? 0.6 : 1 }}
                >
                  {loadingAction === 'approveAll' ? 'Queueing...' : `Queue All (${generatedCount})`}
                </button>
              )}
              <button
                onClick={handleBulkRegenerate}
                disabled={!!loadingAction}
                className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border border-gray-300 bg-white text-gray-700 cursor-pointer`}
                style={{ opacity: loadingAction === 'bulkRegenerate' ? 0.6 : 1 }}
                data-testid="bulk-regenerate-btn"
              >
                {loadingAction === 'bulkRegenerate' ? 'Regenerating...' : 'Regenerate All'}
              </button>
              <button
                onClick={handleSendQueued}
                disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white ${
                  approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                }`}
                style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
              >
                {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
              </button>
              {(counts.send_failed || 0) > 0 && (
                <button
                  onClick={handleRetryFailed}
                  disabled={loadingAction === 'retryFailed'}
                  className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white bg-amber-600 cursor-pointer`}
                  style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                >
                  {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${counts.send_failed} Failed`}
                </button>
              )}
            </div>
          </div>

          {/* Generation progress */}
          {run.status === 'generating' && (
            <div className="p-4">
              <GenerationProgress run={run} statusUrl={statusUrl} csrfToken={csrfToken} onComplete={setRun} />
            </div>
          )}

          {/* Sending progress */}
          {run.status === 'sending' && (
            <div className="p-4">
              <SendingProgress
                run={run}
                statusUrl={statusUrl}
                listUrl={listUrl}
                csrfToken={csrfToken}
                onComplete={setRun}
                onEmailsUpdate={(items, counts) => {
                  setEmails(items as EmailSummary[]);
                  if (counts) setCounts(counts);
                }}
              />
            </div>
          )}

          {/* Email detail */}
          {loading ? (
            <div className="p-6 text-gray-400">Loading...</div>
          ) : detail ? (
            <>
            <div className="flex-1 overflow-auto p-4 relative">
              {/* Sending overlay */}
              {currentStatus === 'sending' && (
                <div className="absolute inset-0 bg-white/70 flex items-center justify-center z-10">
                  <div className="text-center">
                    <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-emerald-600 rounded-full animate-spin mb-2" />
                    <div className="text-sm text-gray-600 font-medium">Sending...</div>
                  </div>
                </div>
              )}
              {/* Header */}
              <div className="text-[13px] text-gray-500 mb-3 flex justify-between items-start">
                <div>
                  <div>To: {detail.user_email} <a href={`/admin/users/${detail.user_id}`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 no-underline ml-1.5">[View User]</a></div>
                  <div>From: garry@garryslist.org</div>
                </div>
                {isActionable && (
                  <button
                    onClick={handleRegenerate}
                    disabled={!isActionable || !!loadingAction}
                    className="px-2.5 py-1 text-xs border border-gray-300 rounded bg-white text-gray-500"
                    style={{
                      cursor: !isActionable || loadingAction ? 'default' : 'pointer',
                      opacity: loadingAction === 'regenerate' ? 0.6 : 1,
                    }}
                  >
                    {loadingAction === 'regenerate' ? 'Regenerating...' : '\u21BB Regenerate'}
                  </button>
                )}
              </div>

              {/* Delivery timeline for sent emails */}
              {detail.delivery_events && detail.delivery_events.length > 0 && (
                <div className="mb-3">
                  <DeliveryTimeline events={detail.delivery_events} />
                </div>
              )}

              {/* Generating indicator */}
              {(detail.status === 'pending' || detail.status === 'generating') && !editBody && (
                <div className="flex items-center gap-2 p-3 mb-3 bg-blue-50 border border-blue-200 rounded-md text-[13px] text-blue-700">
                  <span className="inline-block w-3.5 h-3.5 border-2 border-blue-300 border-t-blue-700 rounded-full animate-spin" />
                  Generating email...
                </div>
              )}

              {/* Subject */}
              <div className="mb-3">
                <label className="text-xs text-gray-500 block mb-0.5">Subject</label>
                <input
                  type="text"
                  value={editSubject}
                  onChange={e => setEditSubject(e.target.value)}
                  className="w-full p-2 border border-gray-300 rounded text-sm box-border bg-white"
                />
              </div>

              {/* Body: side-by-side editor + preview */}
              <div className={`flex gap-4 mb-3${isMobile ? ' flex-col' : ''}`}>
                {/* Markdown editor */}
                <div className="flex-1 min-w-0">
                  {!isMobile && <label className="text-xs text-gray-500 block mb-0.5">Markdown</label>}
                  <textarea
                    ref={bodyRef}
                    value={editBody}
                    onChange={e => setEditBody(e.target.value)}
                    onFocus={() => { bodyFocusedRef.current = true; }}
                    onBlur={() => { bodyFocusedRef.current = false; }}
                    className="w-full p-2 border border-gray-300 rounded text-sm font-[Arial,Helvetica,sans-serif] leading-normal resize-none min-h-[200px] box-border bg-white"
                  />
                  {isMobile && (
                    <button
                      onClick={() => setPreviewOpen(true)}
                      className="mt-2 px-3 py-1.5 text-[13px] border border-gray-300 rounded bg-white text-gray-600 cursor-pointer"
                      data-testid="mobile-preview-btn"
                    >
                      Preview
                    </button>
                  )}
                </div>
                {/* Rendered preview (debounced) — desktop only */}
                {!isMobile && (
                  <div className="flex-1 min-w-0">
                    <label className="text-xs text-gray-500 block mb-0.5">Preview</label>
                    <div
                      className="p-2 border border-gray-300 rounded text-sm font-[Arial,Helvetica,sans-serif] leading-normal min-h-[200px] bg-white break-words text-[#222]"
                      dangerouslySetInnerHTML={{ __html: previewHtml }}
                    />
                  </div>
                )}
              </div>

              {/* Error */}
              {detail.error_message && (
                <div className="bg-red-50 border border-red-200 rounded p-2 text-[13px] text-red-600 mb-3">
                  {detail.error_message}
                </div>
              )}

              {/* Simulate Reply (dev-only, for sent/sending emails) */}
              {isSent && (
                <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-md">
                  <div className="text-xs font-semibold mb-1.5 text-green-800">Simulate Reply</div>
                  <textarea
                    value={simulateReplyText}
                    onChange={e => setSimulateReplyText(e.target.value)}
                    placeholder="Type a simulated reply from this user..."
                    className="w-full min-h-[60px] p-2 text-[13px] border border-gray-300 rounded resize-y font-[inherit]"
                  />
                  <div className="flex items-center gap-2 mt-1.5">
                    <button
                      onClick={handleSimulateReply}
                      disabled={!simulateReplyText.trim() || simulateReplyStatus === 'sending'}
                      className="px-3 py-1 text-xs border-0 rounded bg-green-800 text-white"
                      style={{
                        cursor: simulateReplyText.trim() && simulateReplyStatus !== 'sending' ? 'pointer' : 'default',
                        opacity: !simulateReplyText.trim() || simulateReplyStatus === 'sending' ? 0.5 : 1,
                      }}
                    >
                      {simulateReplyStatus === 'sending' ? 'Sending...' : 'Send Reply'}
                    </button>
                    {simulateReplyStatus === 'sent' && <span className="text-xs text-green-800">Reply created! Check user's Emails tab.</span>}
                    {simulateReplyStatus === 'error' && <span className="text-xs text-red-600">Failed to simulate reply</span>}
                  </div>
                </div>
              )}
            </div>

            {/* Actions - pinned at bottom of center pane */}
            {(() => {
              const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
              const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';
              return (
              <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                <button
                  onClick={handleSkip}
                  disabled={!isActionable || !!loadingAction}
                  className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white`}
                  style={{
                    cursor: !isActionable || loadingAction ? 'default' : 'pointer',
                    opacity: !isActionable || loadingAction === 'skip' ? 0.6 : 1,
                  }}
                >
                  {loadingAction === 'skip' ? (currentStatus === 'skipped' ? 'Unskipping...' : 'Skipping...') : currentStatus === 'skipped' ? '[x] Unskip' : '[x] Skip'}
                </button>
                <button
                  onClick={handleApprove}
                  disabled={!isActionable || currentStatus === 'approved' || currentStatus === 'failed' || !!loadingAction}
                  className={`${btnPad} ${btnText} border-0 rounded text-white ${
                    isActionable && currentStatus !== 'approved' && currentStatus !== 'failed' ? 'bg-blue-600 cursor-pointer' : 'bg-gray-400 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'approve' ? 0.6 : 1 }}
                >
                  {loadingAction === 'approve' ? 'Approving...' : <>{isMobile ? '' : '[a] '}Approve & Queue {'\u25B6'}</>}
                </button>
                <button
                  onClick={handleSendSingle}
                  disabled={!isActionable || currentStatus !== 'generated' || !!loadingAction}
                  className={`${btnPad} ${btnText} border-0 rounded text-white ${
                    isActionable && currentStatus === 'generated' ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-400 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'send' ? 0.6 : 1 }}
                >
                  {isSent ? 'Sent' : loadingAction === 'send' ? 'Sending...' : 'Approve & Send'}
                </button>
                {!isMobile && (
                  <>
                    <div className="flex-1" />
                    {generatedCount > 0 && (
                      <button
                        onClick={handleApproveAll}
                        disabled={loadingAction === 'approveAll'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white bg-blue-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'approveAll' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'approveAll' ? 'Queueing...' : `Queue All (${generatedCount})`}
                      </button>
                    )}
                    <button
                      onClick={handleSendQueued}
                      disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                      className={`${btnPad} ${btnText} rounded border-0 text-white ${
                        approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                      }`}
                      style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                    </button>
                    {(counts.send_failed || 0) > 0 && (
                      <button
                        onClick={handleRetryFailed}
                        disabled={loadingAction === 'retryFailed'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white bg-amber-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'retryFailed' ? 'Resending...' : `Resend ${counts.send_failed} Failed`}
                      </button>
                    )}
                  </>
                )}
              </div>
              );
            })()}
            </>
          ) : (
            <div className="p-6 text-gray-400">Select a user to review their email</div>
          )}
        </div>

        {/* Right pane: user context + panels (desktop only) */}
        {!isMobile && (
          <div className="w-[280px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-auto bg-[var(--fog-light,#f9fafb)] shrink-0">
            <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
              User Context
            </div>
            {contextContent}
          </div>
        )}
      </div>

      {/* Status bar (desktop only) */}
      {!isMobile && (
        <div className="px-4 py-1 bg-[var(--earth-dark,#374151)] text-white/70 text-[11px] shrink-0 flex items-center gap-1">
          {`j/k nav \u00B7 a approve \u00B7 x ${currentStatus === 'skipped' ? 'unskip' : 'skip'} \u00B7 e edit \u00B7 r regen \u00B7 \u2318\u23CE approve from editor`}
        </div>
      )}

      {/* Mobile overlays */}
      {isMobile && (
        <>
          <MobileOverlay open={sidebarOpen} onClose={() => setSidebarOpen(false)} mode="drawer" title="Event Email">
            {sidebarContent}
          </MobileOverlay>
          <MobileOverlay open={infoOpen} onClose={() => setInfoOpen(false)} mode="fullscreen" title="User Context">
            {contextContent}
          </MobileOverlay>
          <MobileOverlay open={previewOpen} onClose={() => setPreviewOpen(false)} mode="fullscreen" title="Preview">
            {previewHtml ? (
              <div
                className="p-4 text-sm font-[Arial,Helvetica,sans-serif] leading-normal text-[#222] break-words"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            ) : (
              <div className="p-4 text-gray-400 text-[13px]">(empty)</div>
            )}
          </MobileOverlay>
        </>
      )}
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountEventEmailReviewer(elementId: string) {
  const el = document.getElementById(elementId);
  if (!el) return;

  const props: EventEmailReviewerProps = {
    eventEmailRun: JSON.parse(el.dataset.eventEmailRun || '{}'),
    emailsUrl: el.dataset.emailsUrl || '',
    statusUrl: el.dataset.statusUrl || '',
    sendQueuedUrl: el.dataset.sendQueuedUrl || '',
    retryFailedUrl: el.dataset.retryFailedUrl || '',
    regenerateUrl: el.dataset.regenerateUrl || '',
    approveAllUrl: el.dataset.approveAllUrl || '',
    csrfToken: el.dataset.csrfToken || '',
  };

  mountReactComponent(el, <EventEmailReviewer {...props} />, 'EventEmailReviewer');
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-react-component="EventEmailReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountEventEmailReviewer(el.id);
    }
  });
});

document.addEventListener('turbo:load', () => {
  document.querySelectorAll('[data-react-component="EventEmailReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountEventEmailReviewer(el.id);
    }
  });
});

export { EventEmailReviewer, mountEventEmailReviewer };
export type { EventEmailReviewerProps, EventEmailRun, EmailSummary, EmailDetail };
