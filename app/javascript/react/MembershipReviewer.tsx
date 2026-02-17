import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { apiFetch, scoreColor, scoreBadge, timeAgo } from './shared/helpers';

// ─── Types ──────────────────────────────────────────────────────

interface SocialConnection {
  provider: string;
  username: string | null;
  profile_url: string | null;
  verified: boolean;
}

interface ScreeningFlag {
  category: string;
  severity: string;
  detail: string;
}

interface Screening {
  affinity_score: number | null;
  affinity_reasoning: string | null;
  admin_summary: string | null;
  recommendation: string | null;
  flags: ScreeningFlag[] | null;
}

interface WelcomeEmail {
  id: number;
  status: string;
  subject: string | null;
  body: string | null;
  generated_subject: string | null;
  generated_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  edited: boolean;
  diff: string | null;
}

interface ApplicantUser {
  id: number;
  name: string | null;
  email: string;
  location: string | null;
  why_join: string | null;
  civic_issues: string | null;
  most_broken: string | null;
  influential_leader: string | null;
  grew_up: string | null;
  civic_anger_story: string | null;
}

interface MembershipData {
  id: number;
  user: ApplicantUser;
  applied_at: string | null;
  lifetime: boolean;
  screening: Screening | null;
  social_connections: SocialConnection[];
  welcome_email: WelcomeEmail | null;
}

interface MembershipReviewerProps {
  reviewUrl: string;
  csrfToken: string;
  initialId?: number;
}

// ─── Helpers ────────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function bodyToPreviewHtml(body: string): string {
  if (!body) return '';
  let html = escapeHtml(body);
  html = html.replace(/\s*—\s*/g, ', ');
  // Normalize bare garryslist.org URLs (without https://) so link conversion works
  html = html.replace(/(?<!\/)(?<!\w)garryslist\.org(\/\S*)?/g, (match) => `https://${match}`);
  html = html.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Bare URLs on their own line → clickable links
  html = html.replace(/^(https?:\/\/\S+)$/gm, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  // Inline URLs → clickable links
  html = html.replace(/(?<!href=")(?<!>)(https?:\/\/[^\s<]+)/g, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/__([^_]+)__/g, '<u>$1</u>');
  html = html.replace(/\n\n/g, '<br><br>');
  html = html.replace(/\n/g, '<br>');
  return html;
}

// ─── Sub-Components ─────────────────────────────────────────────

function ApplicantPanel({ membership }: { membership: MembershipData }) {
  const { user, screening, social_connections } = membership;
  const score = screening?.affinity_score;

  return (
    <div className="overflow-y-auto flex-1 p-4">
      {/* Header */}
      <div className="mb-4">
        <div className="flex items-center gap-2 mb-1">
          <span className="text-lg font-semibold">{user.name || user.email}</span>
          {membership.lifetime && (
            <span className="text-xs bg-amber-400 text-amber-900 px-1.5 py-px rounded font-semibold">Lifetime</span>
          )}
        </div>
        <div className="text-sm text-gray-500">
          {user.location && <span>{user.location} · </span>}
          <span>{user.email}</span>
          {membership.applied_at && <span> · Applied {timeAgo(membership.applied_at)}</span>}
        </div>
      </div>

      {/* Score */}
      {screening && (
        <div className="flex items-center gap-2 mb-4">
          <span className="inline-block px-2.5 py-0.5 rounded text-sm font-semibold" style={{
            background: scoreColor(score) + '18', color: scoreColor(score),
          }}>
            {score ?? '?'} - {scoreBadge(score)}
          </span>
          {screening.recommendation && (
            <span className="text-xs text-gray-500">{screening.recommendation}</span>
          )}
        </div>
      )}

      {/* Social links */}
      {social_connections.length > 0 && (
        <div className="flex gap-2 mb-4 flex-wrap">
          {social_connections.map((sc, i) => (
            <a
              key={i}
              href={sc.profile_url || '#'}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-blue-600 no-underline"
            >
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
              {sc.verified && ' \u2713'}
            </a>
          ))}
        </div>
      )}

      {/* Admin summary */}
      {screening?.admin_summary && (
        <div className="text-sm text-gray-700 italic mb-4 p-2 bg-gray-50 rounded">
          "{screening.admin_summary}"
        </div>
      )}

      {/* Flags */}
      {screening?.flags && screening.flags.length > 0 && (
        <div className="mb-4">
          {screening.flags.map((flag, i) => {
            const isPositive = flag.severity === 'positive';
            const bg = isPositive ? '#f0fdf4' : flag.severity === 'high' ? '#fef2f2' : '#fffbeb';
            const color = isPositive ? '#059669' : flag.severity === 'high' ? '#dc2626' : '#d97706';
            return (
              <span key={i} className="inline-block text-xs px-1.5 py-0.5 rounded mr-1 mb-0.5" style={{ background: bg, color }}>
                {flag.detail || flag.category}
              </span>
            );
          })}
        </div>
      )}

      {/* Essays */}
      <div className="border-t border-gray-200 pt-3">
        <div className="text-sm font-semibold text-gray-500 mb-2">Essays</div>
        {[
          ['Why join', user.why_join],
          ['Civic issues', user.civic_issues],
          ['Most broken', user.most_broken],
          ['Influential leader', user.influential_leader],
          ['Grew up', user.grew_up],
          ['Civic anger story', user.civic_anger_story],
        ].filter(([, val]) => val).map(([label, val]) => (
          <div key={label as string} className="mb-2">
            <div className="text-xs font-semibold text-gray-400 uppercase mb-0.5">{label}</div>
            <div className="text-sm text-gray-700 leading-snug">{val}</div>
          </div>
        ))}
      </div>

      {/* Screening reasoning */}
      {screening?.affinity_reasoning && (
        <div className="border-t border-gray-200 pt-3 mt-3">
          <div className="text-sm font-semibold text-gray-500 mb-2">Screening Reasoning</div>
          <div className="text-sm text-gray-700 leading-snug">{screening.affinity_reasoning}</div>
        </div>
      )}
    </div>
  );
}

function WelcomeEmailEditor({ welcomeEmail, onRegenerate, loadingAction, editSubject, editBody, onEditSubject, onEditBody, onResetEdits }: {
  welcomeEmail: WelcomeEmail | null;
  onRegenerate: () => void;
  loadingAction: string | null;
  editSubject: string;
  editBody: string;
  onEditSubject: (val: string) => void;
  onEditBody: (val: string) => void;
  onResetEdits: () => void;
}) {
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [generatingElapsed, setGeneratingElapsed] = useState(0);

  // Auto-grow textarea
  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.style.height = 'auto';
      bodyRef.current.style.height = bodyRef.current.scrollHeight + 'px';
    }
  }, [editBody]);

  // Track how long we've been showing the generating spinner
  useEffect(() => {
    if (!welcomeEmail || (welcomeEmail.status !== 'generating' && welcomeEmail.status !== 'pending')) {
      setGeneratingElapsed(0);
      return;
    }
    setGeneratingElapsed(0);
    const timer = window.setInterval(() => setGeneratingElapsed(prev => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [welcomeEmail?.id, welcomeEmail?.status]);

  if (!welcomeEmail) {
    return (
      <div className="p-6 text-center text-gray-400">
        <div className="text-sm mb-2">No welcome email generated</div>
        <button
          onClick={onRegenerate}
          disabled={!!loadingAction}
          className="px-3 py-1.5 text-sm border border-gray-300 rounded cursor-pointer bg-white"
        >
          Generate Welcome Email
        </button>
      </div>
    );
  }

  if (welcomeEmail.status === 'generating' || welcomeEmail.status === 'pending') {
    return (
      <div className="p-6 text-center">
        <div className="text-sm text-amber-600 mb-2">Generating welcome email...</div>
        <div className="w-10 h-10 border-[3px] border-gray-200 border-t-amber-600 rounded-full animate-spin mx-auto" />
        {generatingElapsed > 30 && (
          <div className="mt-4">
            <div className="text-xs text-gray-400 mb-2">Taking longer than expected</div>
            <button
              onClick={onRegenerate}
              disabled={!!loadingAction}
              className="px-2.5 py-1 text-xs border border-gray-300 rounded cursor-pointer bg-white text-gray-500"
            >
              {loadingAction === 'regenerate' ? 'Regenerating...' : 'Try Again'}
            </button>
          </div>
        )}
      </div>
    );
  }

  const isEdited = editSubject !== (welcomeEmail.generated_subject || '') || editBody !== (welcomeEmail.generated_body || '');

  return (
    <div className="p-3 overflow-y-auto flex-1 flex flex-col gap-2">
      {/* Header with badges and actions */}
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-1.5">
          {isEdited && (
            <span className="text-xs bg-blue-100 text-blue-700 px-1.5 py-px rounded font-semibold">Edited</span>
          )}
        </div>
        <div className="flex gap-1">
          {isEdited && (
            <button
              onClick={onResetEdits}
              className="px-2 py-0.5 text-xs border border-gray-300 rounded cursor-pointer bg-white text-gray-500"
            >
              Reset
            </button>
          )}
          <button
            onClick={onRegenerate}
            disabled={!!loadingAction}
            className={`px-2 py-0.5 text-xs border border-gray-300 rounded bg-white text-gray-500 ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'regenerate' ? 'opacity-60' : ''}`}
          >
            {loadingAction === 'regenerate' ? 'Regenerating...' : '\u21BB Regenerate'}
          </button>
        </div>
      </div>

      {/* Subject input */}
      <div>
        <label className="text-xs text-gray-500 block mb-0.5">Subject</label>
        <input
          type="text"
          value={editSubject}
          onChange={e => onEditSubject(e.target.value)}
          className="w-full px-2 py-1.5 border border-gray-300 rounded text-sm bg-white"
        />
      </div>

      {/* Body textarea */}
      <div className="flex-1 flex flex-col">
        <label className="text-xs text-gray-500 block mb-0.5">Body</label>
        <textarea
          ref={bodyRef}
          value={editBody}
          onChange={e => onEditBody(e.target.value)}
          className="w-full p-2 border border-gray-300 rounded text-sm font-sans leading-normal resize-none min-h-[300px] bg-white flex-1"
        />
      </div>
    </div>
  );
}

function WelcomeEmailPreview({ editSubject, editBody }: { editSubject: string; editBody: string }) {
  return (
    <div className="p-3 overflow-y-auto flex-1">
      {editSubject && (
        <div className="text-sm font-semibold mb-3 text-gray-800">
          {editSubject}
        </div>
      )}
      <div
        className="text-sm font-sans leading-normal text-gray-900 break-words"
        dangerouslySetInnerHTML={{ __html: bodyToPreviewHtml(editBody) }}
      />
    </div>
  );
}

// ─── Welcome Email Status Helpers ────────────────────────────────

function welcomeStatusDot(status: string | undefined): string {
  switch (status) {
    case 'generating':
    case 'pending': return '\u25D0'; // half circle (yellow)
    case 'generated': return '\u25CB'; // open circle
    case 'approved': return '\u25CF'; // filled circle (green)
    case 'sending': return '\u25D0'; // half circle (blue)
    case 'sent': return '\u2713'; // checkmark
    default: return '';
  }
}

function welcomeStatusColor(status: string | undefined): string {
  switch (status) {
    case 'generating':
    case 'pending': return '#d97706';
    case 'generated': return '#6b7280';
    case 'approved': return '#059669';
    case 'sending': return '#2563eb';
    case 'sent': return '#9ca3af';
    default: return '#6b7280';
  }
}

// ─── Main Component ─────────────────────────────────────────────

function MembershipReviewer({ reviewUrl, csrfToken, initialId }: MembershipReviewerProps) {
  const [memberships, setMemberships] = useState<MembershipData[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const pollingRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setActionToast(msg);
    setTimeout(() => setActionToast(null), 2500);
  }, []);

  // Update URL hash when navigating (creates history entries for back/forward)
  useEffect(() => {
    const current = memberships[currentIndex];
    if (current) {
      window.location.hash = `m${current.id}`;
    }
  }, [currentIndex, memberships]);

  // Read hash on mount + listen for back/forward navigation
  useEffect(() => {
    const readHash = () => {
      const match = window.location.hash.match(/^#m(\d+)$/);
      if (match) {
        const id = Number(match[1]);
        setCurrentIndex(prev => {
          const idx = memberships.findIndex(m => m.id === id);
          return idx >= 0 ? idx : prev;
        });
      }
    };
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, [memberships]);

  // Load all applied memberships
  useEffect(() => {
    apiFetch(reviewUrl, csrfToken)
      .then(r => r.json())
      .then((data: MembershipData[]) => {
        setMemberships(data);
        // Restore position: check initialId prop, then URL hash
        const hashId = window.location.hash.match(/^#m(\d+)$/)?.[1];
        const targetId = initialId || (hashId ? Number(hashId) : null);
        if (targetId) {
          const idx = data.findIndex(m => m.id === targetId);
          if (idx >= 0) setCurrentIndex(idx);
        }
        setLoading(false);
      });
  }, [reviewUrl]);

  const current = memberships[currentIndex];

  // ─── Welcome email state machine ──────────────────────────
  //
  // ┌─────────────┬─────────────────┬────────┬──────────────────────┐
  // │ State       │ [a] Queue       │ [r]    │ Send All Queued      │
  // ├─────────────┼─────────────────┼────────┼──────────────────────┤
  // │ no email    │  -              │  -     │  -                   │
  // │ generating  │  -              │  -     │  -                   │
  // │ generated   │  Approve&Queue  │  ↻     │  -                   │
  // │ approved    │  (already done) │  ↻     │  ✓ (batch button)    │
  // │ sending     │  -              │  -     │  -                   │
  // │ sent        │  -              │  -     │  -                   │
  // └─────────────┴─────────────────┴────────┴──────────────────────┘

  // Derived counts
  const approvedCount = memberships.filter(m => m.welcome_email?.status === 'approved').length;
  const sendingCount = memberships.filter(m => m.welcome_email?.status === 'sending').length;
  const sentCount = memberships.filter(m => m.welcome_email?.status === 'sent').length;
  const ungeneratedCount = memberships.filter(m => !m.welcome_email).length;
  const toReviewCount = memberships.filter(m => {
    const s = m.welcome_email?.status;
    return !s || s === 'generating' || s === 'pending' || s === 'generated';
  }).length;
  const totalCount = memberships.length;

  // Sync edit state when current applicant changes
  useEffect(() => {
    if (current?.welcome_email) {
      setEditSubject(current.welcome_email.final_subject || current.welcome_email.generated_subject || '');
      setEditBody(current.welcome_email.final_body || current.welcome_email.generated_body || '');
    } else {
      setEditSubject('');
      setEditBody('');
    }
  }, [current?.id, current?.welcome_email?.id, current?.welcome_email?.status]);

  // Poll for welcome email generation
  useEffect(() => {
    if (!current?.welcome_email) return;
    if (current.welcome_email.status !== 'generating' && current.welcome_email.status !== 'pending') return;

    pollingRef.current = window.setInterval(() => {
      apiFetch(reviewUrl, csrfToken)
        .then(r => r.json())
        .then((data: MembershipData[]) => {
          const updated = data.find(m => m.id === current.id);
          if (updated?.welcome_email && updated.welcome_email.status !== 'generating' && updated.welcome_email.status !== 'pending') {
            setMemberships(prev => prev.map(m => m.id === current.id ? { ...m, welcome_email: updated.welcome_email } : m));
            if (pollingRef.current) clearInterval(pollingRef.current);
          }
        });
    }, 3000);

    return () => { if (pollingRef.current) clearInterval(pollingRef.current); };
  }, [current?.id, current?.welcome_email?.status]);

  // Poll email list while any are sending (to update sending → sent)
  useEffect(() => {
    if (sendingCount === 0) return;
    const interval = setInterval(() => {
      apiFetch(reviewUrl, csrfToken)
        .then(r => r.json())
        .then((data: MembershipData[]) => {
          // Selective merge: only update sending → sent transitions
          setMemberships(prev => prev.map(local => {
            const remote = data.find(d => d.id === local.id);
            if (remote?.welcome_email && local.welcome_email?.status === 'sending' && remote.welcome_email.status === 'sent') {
              return { ...local, welcome_email: { ...local.welcome_email!, status: 'sent' } };
            }
            return local;
          }));
        });
    }, 3000);
    return () => clearInterval(interval);
  }, [sendingCount, reviewUrl, csrfToken]);

  const handleResetEdits = useCallback(() => {
    if (!current?.welcome_email) return;
    setEditSubject(current.welcome_email.generated_subject || '');
    setEditBody(current.welcome_email.generated_body || '');
  }, [current]);

  const removeAndAdvance = useCallback((membershipId: number) => {
    setMemberships(prev => {
      const next = prev.filter(m => m.id !== membershipId);
      if (next.length === 0) return next;
      setCurrentIndex(idx => Math.min(idx, next.length - 1));
      return next;
    });
  }, []);

  // Advance to next applicant whose welcome email is NOT approved/sending/sent
  const advanceToNextPending = useCallback(() => {
    setCurrentIndex(prev => {
      for (let i = 1; i < memberships.length; i++) {
        const idx = (prev + i) % memberships.length;
        const status = memberships[idx].welcome_email?.status;
        if (!status || !['approved', 'sending', 'sent'].includes(status)) return idx;
      }
      return prev; // all queued — stay put
    });
  }, [memberships]);

  // Ref-based guard prevents double-tap races where React hasn't re-rendered
  // yet so the closure's loadingAction is still null on the second press.
  const actionInFlightRef = useRef(false);

  // Welcome email must be fully generated before approve-and-queue is allowed.
  const emailReady = current?.welcome_email?.status === 'generated';

  // Ref mirror so the keyboard handler can check emailReady without stale closures.
  const emailReadyRef = useRef(emailReady);
  emailReadyRef.current = emailReady;

  const handleApproveAndQueue = useCallback(async () => {
    if (!current || loadingAction || actionInFlightRef.current) return;
    if (current.welcome_email?.status !== 'generated') {
      showToast('Welcome email not ready yet');
      return;
    }
    actionInFlightRef.current = true;
    const id = current.id;
    const welcomeEmailId = current.welcome_email?.id ?? null;
    const snapshotEditBody = editBody;
    const snapshotEditSubject = editSubject;
    const snapshotGeneratedBody = current.welcome_email?.generated_body || '';
    const snapshotGeneratedSubject = current.welcome_email?.generated_subject || '';

    // Optimistic update: mark welcome email as approved in local state
    setMemberships(prev => prev.map(m =>
      m.id === id && m.welcome_email
        ? { ...m, welcome_email: { ...m.welcome_email!, status: 'approved' } }
        : m
    ));
    setLoadingAction('approve');
    showToast('Queued for sending');
    advanceToNextPending();

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/approve.json`);
      const body: Record<string, any> = { queue_welcome: true };
      if (welcomeEmailId) body.welcome_email_id = welcomeEmailId;
      if (current.welcome_email && snapshotEditBody !== snapshotGeneratedBody) {
        body.final_body = snapshotEditBody;
      }
      if (current.welcome_email && snapshotEditSubject !== snapshotGeneratedSubject) {
        body.final_subject = snapshotEditSubject;
      }
      await apiFetch(url, csrfToken, { method: 'POST', body: JSON.stringify(body) });
    } catch {
      // Rollback on failure
      setMemberships(prev => prev.map(m =>
        m.id === id && m.welcome_email
          ? { ...m, welcome_email: { ...m.welcome_email!, status: 'generated' } }
          : m
      ));
      showToast('Error approving');
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  }, [current, loadingAction, reviewUrl, csrfToken, editSubject, editBody, advanceToNextPending]);

  const handleApproveOnly = useCallback(async () => {
    if (!current || loadingAction) return;
    const id = current.id;
    setLoadingAction('approve');
    showToast('Approved (no welcome)');
    removeAndAdvance(id);

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/approve.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
    } catch {
      showToast('Error approving');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken]);

  const handleReject = useCallback(async () => {
    if (!current || loadingAction) return;
    if (!confirm(`Reject ${current.user.name || current.user.email}?`)) return;
    const id = current.id;
    setLoadingAction('reject');
    showToast('Rejected');
    removeAndAdvance(id);

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/reject.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
    } catch {
      showToast('Error rejecting');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken]);

  const handleRegenerateWelcome = useCallback(async () => {
    if (!current || loadingAction) return;
    setLoadingAction('regenerate');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/regenerate_welcome.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      setMemberships(prev => prev.map(m =>
        m.id === current.id
          ? { ...m, welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null } }
          : m
      ));
      setEditSubject('');
      setEditBody('');
    } catch {
      showToast('Error regenerating');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken]);

  const handleSendQueued = useCallback(async () => {
    const count = approvedCount;
    if (!count || !confirm(`Send ${count} welcome emails?`)) return;
    // Optimistic update FIRST — before the await
    setMemberships(prev => prev.map(m =>
      m.welcome_email?.status === 'approved'
        ? { ...m, welcome_email: { ...m.welcome_email!, status: 'sending' } }
        : m
    ));
    setLoadingAction('sendQueued');
    showToast(`Sending ${count} welcome emails...`);
    try {
      const url = reviewUrl.replace('/review.json', '/send_queued_welcomes.json');
      await apiFetch(url, csrfToken, { method: 'POST' });
    } finally {
      setLoadingAction(null);
    }
  }, [approvedCount, reviewUrl, csrfToken]);

  // Keyboard shortcuts — use refs to always call latest handler versions.
  const handlersRef = useRef({ handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome });
  handlersRef.current = { handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (loadingAction) return;

      switch (e.key) {
        case 'ArrowLeft':
        case 'k':
          e.preventDefault();
          setCurrentIndex(prev => Math.max(0, prev - 1));
          break;
        case 'ArrowRight':
        case 'j':
          e.preventDefault();
          setCurrentIndex(prev => Math.min(memberships.length - 1, prev + 1));
          break;
        case 'a':
          e.preventDefault();
          if (!emailReadyRef.current) return;
          handlersRef.current.handleApproveAndQueue();
          break;
        case 's':
          e.preventDefault();
          handlersRef.current.handleApproveOnly();
          break;
        case 'x':
          e.preventDefault();
          // Skip: advance to next applicant without taking action
          setCurrentIndex(prev => {
            if (memberships.length <= 1) return prev;
            return (prev + 1) % memberships.length;
          });
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [memberships.length, loadingAction]);

  const handleBatchGenerate = useCallback(async () => {
    if (loadingAction) return;
    if (!confirm(`Generate welcome emails for ${ungeneratedCount} applicants who don't have one yet?`)) return;
    setLoadingAction('batch_generate');
    try {
      const url = reviewUrl.replace('/review.json', '/batch_generate_welcome.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Queued ${data.queued} welcome emails`);
      // Optimistically set generating state for memberships without welcome emails
      setMemberships(prev => prev.map(m =>
        !m.welcome_email
          ? { ...m, welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null } }
          : m
      ));
    } catch {
      showToast('Error starting batch generate');
    } finally {
      setLoadingAction(null);
    }
  }, [loadingAction, ungeneratedCount, reviewUrl, csrfToken]);

  const handleBatchRegenerate = useCallback(async () => {
    if (loadingAction) return;
    if (!confirm(`Regenerate ALL ${totalCount} welcome emails? This will replace any existing drafts.`)) return;
    setLoadingAction('batch_regenerate');
    try {
      const url = reviewUrl.replace('/review.json', '/batch_regenerate_welcome.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Queued ${data.queued} welcome emails`);
      // Set all to generating state
      setMemberships(prev => prev.map(m => ({
        ...m,
        welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null },
      })));
      setEditSubject('');
      setEditBody('');
    } catch {
      showToast('Error starting batch regenerate');
    } finally {
      setLoadingAction(null);
    }
  }, [loadingAction, totalCount, reviewUrl, csrfToken]);

  if (loading) {
    return <div className="p-6 text-gray-400 text-center">Loading applications...</div>;
  }

  if (memberships.length === 0) {
    return (
      <div className="p-12 text-center">
        <div className="text-base text-gray-500 mb-2">No applications to review</div>
        <div className="text-sm text-gray-400">All caught up!</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-[calc(100vh-140px)] font-sans relative">
      {/* Batch actions bar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-200 bg-gray-50 shrink-0">
        <div className="text-[11px] text-gray-400 flex-1">
          {approvedCount > 0 && `${approvedCount} queued`}
          {approvedCount > 0 && sentCount > 0 && ' | '}
          {sentCount > 0 && `${sentCount} sent`}
          {(approvedCount > 0 || sentCount > 0) && toReviewCount > 0 && ' | '}
          {toReviewCount > 0 && `${toReviewCount} to review`}
          {sendingCount > 0 && ` | ${sendingCount} sending`}
        </div>
        <div className="flex gap-2">
          {ungeneratedCount > 0 && (
            <button
              onClick={handleBatchGenerate}
              disabled={!!loadingAction}
              className={`px-3 py-1 text-xs border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_generate' ? 'opacity-60' : ''}`}
            >
              {loadingAction === 'batch_generate' ? 'Generating...' : `Generate Ungenerated (${ungeneratedCount})`}
            </button>
          )}
          <button
            onClick={handleBatchRegenerate}
            disabled={!!loadingAction}
            className={`px-3 py-1 text-xs border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_regenerate' ? 'opacity-60' : ''}`}
          >
            {loadingAction === 'batch_regenerate' ? 'Regenerating...' : `Regenerate All (${totalCount})`}
          </button>
          <button
            onClick={handleSendQueued}
            disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
            className={`px-3 py-1 text-xs border-0 rounded font-medium text-white ${
              approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
            }`}
            style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
          >
            {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
          </button>
        </div>
      </div>

      {/* 3-column layout */}
      <div className="flex flex-1 overflow-hidden">
      {/* Toast */}
      {actionToast && (
        <div className="fixed bottom-5 right-5 bg-green-800 text-white px-5 py-2.5 rounded-md text-sm z-[9999] flex items-center gap-2">
          <span className="text-base">&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Applicant detail (1/3) */}
      <div className="flex-1 border-r border-gray-300 flex flex-col overflow-hidden min-w-0">
        {/* Top bar */}
        <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between bg-gray-50 shrink-0">
          <div className="text-sm text-gray-500 flex items-center gap-2">
            <span>{currentIndex + 1} of {memberships.length} applied</span>
            {current?.welcome_email && (
              <span style={{ color: welcomeStatusColor(current.welcome_email.status) }}>
                {welcomeStatusDot(current.welcome_email.status)} {current.welcome_email.status}
              </span>
            )}
          </div>
          <div className="flex gap-1 items-center">
            <button
              onClick={() => setCurrentIndex(prev => Math.max(0, prev - 1))}
              disabled={currentIndex <= 0}
              className={`px-1.5 py-0.5 text-xs border border-gray-300 rounded bg-white ${currentIndex > 0 ? 'cursor-pointer' : 'cursor-default'} ${currentIndex <= 0 ? 'opacity-40' : ''}`}
            >
              ←
            </button>
            <button
              onClick={() => setCurrentIndex(prev => Math.min(memberships.length - 1, prev + 1))}
              disabled={currentIndex >= memberships.length - 1}
              className={`px-1.5 py-0.5 text-xs border border-gray-300 rounded bg-white ${currentIndex < memberships.length - 1 ? 'cursor-pointer' : 'cursor-default'} ${currentIndex >= memberships.length - 1 ? 'opacity-40' : ''}`}
            >
              →
            </button>
          </div>
        </div>

        <ApplicantPanel membership={current} />

        {/* Action bar */}
        <div className="px-3 py-2 border-t border-gray-200 flex gap-1.5 items-center bg-gray-50 shrink-0 flex-wrap">
          <button
            onClick={handleApproveAndQueue}
            disabled={!!loadingAction || !emailReady}
            className={`px-2.5 py-1 text-xs border-0 rounded text-white font-medium ${emailReady ? 'bg-emerald-600' : 'bg-gray-400 opacity-60'} ${(loadingAction || !emailReady) ? 'cursor-default' : 'cursor-pointer'}`}
          >
            {emailReady ? '[a] Approve & Queue' : '[a] Waiting for email...'}
          </button>
          <button
            onClick={handleApproveOnly}
            disabled={!!loadingAction}
            className={`px-2.5 py-1 text-xs border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            [s] Approve
          </button>
          <button
            onClick={() => setCurrentIndex(prev => memberships.length <= 1 ? prev : (prev + 1) % memberships.length)}
            disabled={!!loadingAction}
            className={`px-2.5 py-1 text-xs border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            [x] Skip
          </button>
          <button
            onClick={handleReject}
            disabled={!!loadingAction}
            className={`px-2.5 py-1 text-xs border-0 rounded bg-red-600 text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            Reject
          </button>
        </div>
      </div>

      {/* Center: Welcome email editor (1/3) */}
      <div className="flex-1 border-r border-gray-300 flex flex-col overflow-hidden min-w-0">
        <div className="px-3 py-2 border-b border-gray-200 text-sm font-semibold text-gray-500 shrink-0">
          Markdown
        </div>
        <WelcomeEmailEditor
          welcomeEmail={current.welcome_email}
          onRegenerate={handleRegenerateWelcome}
          loadingAction={loadingAction}
          editSubject={editSubject}
          editBody={editBody}
          onEditSubject={setEditSubject}
          onEditBody={setEditBody}
          onResetEdits={handleResetEdits}
        />
      </div>

      {/* Right: Welcome email preview (1/3) */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        <div className="px-3 py-2 border-b border-gray-200 text-sm font-semibold text-gray-500 shrink-0">
          Preview
        </div>
        {current.welcome_email && current.welcome_email.status !== 'generating' && current.welcome_email.status !== 'pending' ? (
          <WelcomeEmailPreview editSubject={editSubject} editBody={editBody} />
        ) : (
          <div className="p-6 text-center text-gray-400 text-sm">
            {current.welcome_email ? 'Generating...' : 'No email to preview'}
          </div>
        )}
      </div>
      </div>{/* end 3-column layout */}
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountMembershipReviewer(el: Element) {
  if (el.hasAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const props: MembershipReviewerProps = {
    reviewUrl: (el as HTMLElement).dataset.reviewUrl || '',
    csrfToken: (el as HTMLElement).dataset.csrfToken || '',
    initialId: (el as HTMLElement).dataset.initialId ? Number((el as HTMLElement).dataset.initialId) : undefined,
  };

  const root = createRoot(el);
  root.render(<MembershipReviewer {...props} />);
}

function initMembershipReviewer() {
  document.querySelectorAll('[data-react-component="MembershipReviewer"]').forEach(mountMembershipReviewer);
}

document.addEventListener('DOMContentLoaded', initMembershipReviewer);
document.addEventListener('turbo:load', initMembershipReviewer);

export { MembershipReviewer, mountMembershipReviewer };
export type { MembershipReviewerProps, MembershipData };
