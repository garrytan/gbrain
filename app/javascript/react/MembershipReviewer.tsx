import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';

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

function scoreColor(score: number | null | undefined): string {
  if (score == null) return '#6b7280';
  if (score >= 50) return '#059669';
  if (score >= 20) return '#2563eb';
  if (score >= 0) return '#d97706';
  return '#dc2626';
}

function scoreBadge(score: number | null | undefined): string {
  if (score == null) return 'Unscored';
  if (score >= 50) return 'Strong';
  if (score >= 20) return 'Good';
  if (score >= 0) return 'Neutral';
  return 'Low';
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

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
    `<a href="${escapeHtml(url)}" style="color: #1a73e8;">${escapeHtml(url)}</a>`
  );
  // Inline URLs → clickable links
  html = html.replace(/(?<!href=")(?<!>)(https?:\/\/[^\s<]+)/g, (url) =>
    `<a href="${escapeHtml(url)}" style="color: #1a73e8;">${escapeHtml(url)}</a>`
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
    <div style={{ overflowY: 'auto', flex: 1, padding: '16px' }}>
      {/* Header */}
      <div style={{ marginBottom: '16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
          <span style={{ fontSize: '18px', fontWeight: 600 }}>{user.name || user.email}</span>
          {membership.lifetime && (
            <span style={{ fontSize: '11px', background: '#fbbf24', color: '#78350f', padding: '1px 6px', borderRadius: '3px', fontWeight: 600 }}>Lifetime</span>
          )}
        </div>
        <div style={{ fontSize: '13px', color: '#6b7280' }}>
          {user.location && <span>{user.location} · </span>}
          <span>{user.email}</span>
          {membership.applied_at && <span> · Applied {timeAgo(membership.applied_at)}</span>}
        </div>
      </div>

      {/* Score */}
      {screening && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
          <span style={{
            display: 'inline-block', padding: '2px 10px', borderRadius: '4px', fontSize: '13px', fontWeight: 600,
            background: scoreColor(score) + '18', color: scoreColor(score),
          }}>
            {score ?? '?'} - {scoreBadge(score)}
          </span>
          {screening.recommendation && (
            <span style={{ fontSize: '12px', color: '#6b7280' }}>{screening.recommendation}</span>
          )}
        </div>
      )}

      {/* Social links */}
      {social_connections.length > 0 && (
        <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
          {social_connections.map((sc, i) => (
            <a
              key={i}
              href={sc.profile_url || '#'}
              target="_blank"
              rel="noopener noreferrer"
              style={{ fontSize: '12px', color: '#2563eb', textDecoration: 'none' }}
            >
              {sc.provider === 'x' ? `@${sc.username}` : sc.provider}
              {sc.verified && ' \u2713'}
            </a>
          ))}
        </div>
      )}

      {/* Admin summary */}
      {screening?.admin_summary && (
        <div style={{ fontSize: '13px', color: '#374151', fontStyle: 'italic', marginBottom: '16px', padding: '8px', background: '#f9fafb', borderRadius: '4px' }}>
          "{screening.admin_summary}"
        </div>
      )}

      {/* Flags */}
      {screening?.flags && screening.flags.length > 0 && (
        <div style={{ marginBottom: '16px' }}>
          {screening.flags.map((flag, i) => {
            const isPositive = flag.severity === 'positive';
            const bg = isPositive ? '#f0fdf4' : flag.severity === 'high' ? '#fef2f2' : '#fffbeb';
            const color = isPositive ? '#059669' : flag.severity === 'high' ? '#dc2626' : '#d97706';
            return (
              <span key={i} style={{ display: 'inline-block', fontSize: '11px', padding: '2px 6px', borderRadius: '3px', background: bg, color, marginRight: '4px', marginBottom: '2px' }}>
                {flag.detail || flag.category}
              </span>
            );
          })}
        </div>
      )}

      {/* Essays */}
      <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: '12px' }}>
        <div style={{ fontSize: '13px', fontWeight: 600, color: '#6b7280', marginBottom: '8px' }}>Essays</div>
        {[
          ['Why join', user.why_join],
          ['Civic issues', user.civic_issues],
          ['Most broken', user.most_broken],
          ['Influential leader', user.influential_leader],
          ['Grew up', user.grew_up],
          ['Civic anger story', user.civic_anger_story],
        ].filter(([, val]) => val).map(([label, val]) => (
          <div key={label as string} style={{ marginBottom: '8px' }}>
            <div style={{ fontSize: '11px', fontWeight: 600, color: '#9ca3af', textTransform: 'uppercase', marginBottom: '2px' }}>{label}</div>
            <div style={{ fontSize: '13px', color: '#374151', lineHeight: '1.4' }}>{val}</div>
          </div>
        ))}
      </div>

      {/* Screening reasoning */}
      {screening?.affinity_reasoning && (
        <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: '12px', marginTop: '12px' }}>
          <div style={{ fontSize: '13px', fontWeight: 600, color: '#6b7280', marginBottom: '8px' }}>Screening Reasoning</div>
          <div style={{ fontSize: '13px', color: '#374151', lineHeight: '1.4' }}>{screening.affinity_reasoning}</div>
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
      <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af' }}>
        <div style={{ fontSize: '14px', marginBottom: '8px' }}>No welcome email generated</div>
        <button
          onClick={onRegenerate}
          disabled={!!loadingAction}
          style={{ padding: '6px 12px', fontSize: '13px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: 'pointer', background: 'white' }}
        >
          Generate Welcome Email
        </button>
      </div>
    );
  }

  if (welcomeEmail.status === 'generating' || welcomeEmail.status === 'pending') {
    return (
      <div style={{ padding: '24px', textAlign: 'center' }}>
        <div style={{ fontSize: '14px', color: '#d97706', marginBottom: '8px' }}>Generating welcome email...</div>
        <div style={{ width: '40px', height: '40px', border: '3px solid #e5e7eb', borderTopColor: '#d97706', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto' }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        {generatingElapsed > 30 && (
          <div style={{ marginTop: '16px' }}>
            <div style={{ fontSize: '12px', color: '#9ca3af', marginBottom: '8px' }}>Taking longer than expected</div>
            <button
              onClick={onRegenerate}
              disabled={!!loadingAction}
              style={{ padding: '4px 10px', fontSize: '12px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: 'pointer', background: 'white', color: '#6b7280' }}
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
    <div style={{ padding: '12px', overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {/* Header with badges and actions */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {isEdited && (
            <span style={{ fontSize: '11px', background: '#dbeafe', color: '#1d4ed8', padding: '1px 6px', borderRadius: '3px', fontWeight: 600 }}>Edited</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '4px' }}>
          {isEdited && (
            <button
              onClick={onResetEdits}
              style={{ padding: '3px 8px', fontSize: '11px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: 'pointer', background: 'white', color: '#6b7280' }}
            >
              Reset
            </button>
          )}
          <button
            onClick={onRegenerate}
            disabled={!!loadingAction}
            style={{
              padding: '3px 8px', fontSize: '11px', border: '1px solid #d1d5db', borderRadius: '4px',
              cursor: loadingAction ? 'default' : 'pointer', background: 'white', color: '#6b7280',
              opacity: loadingAction === 'regenerate' ? 0.6 : 1,
            }}
          >
            {loadingAction === 'regenerate' ? 'Regenerating...' : '\u21BB Regenerate'}
          </button>
        </div>
      </div>

      {/* Subject input */}
      <div>
        <label style={{ fontSize: '11px', color: '#6b7280', display: 'block', marginBottom: '2px' }}>Subject</label>
        <input
          type="text"
          value={editSubject}
          onChange={e => onEditSubject(e.target.value)}
          style={{ width: '100%', padding: '6px 8px', border: '1px solid #d1d5db', borderRadius: '4px', fontSize: '13px', boxSizing: 'border-box', background: 'white' }}
        />
      </div>

      {/* Body textarea */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
        <label style={{ fontSize: '11px', color: '#6b7280', display: 'block', marginBottom: '2px' }}>Body</label>
        <textarea
          ref={bodyRef}
          value={editBody}
          onChange={e => onEditBody(e.target.value)}
          style={{
            width: '100%', padding: '8px', border: '1px solid #d1d5db', borderRadius: '4px',
            fontSize: '13px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
            resize: 'none', minHeight: '300px', boxSizing: 'border-box', background: 'white', flex: 1,
          }}
        />
      </div>
    </div>
  );
}

function WelcomeEmailPreview({ editSubject, editBody }: { editSubject: string; editBody: string }) {
  return (
    <div style={{ padding: '12px', overflowY: 'auto', flex: 1 }}>
      {editSubject && (
        <div style={{ fontSize: '14px', fontWeight: 600, marginBottom: '12px', color: '#1f2937' }}>
          {editSubject}
        </div>
      )}
      <div
        style={{
          fontSize: '14px', fontFamily: 'Arial, Helvetica, sans-serif', lineHeight: '1.5',
          color: '#222', overflowWrap: 'break-word',
        }}
        dangerouslySetInnerHTML={{ __html: bodyToPreviewHtml(editBody) }}
      />
    </div>
  );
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

  // Ref-based guard prevents double-tap races where React hasn't re-rendered
  // yet so the closure's loadingAction is still null on the second press.
  const actionInFlightRef = useRef(false);

  // Welcome email must be fully generated before approve-and-send is allowed.
  // This prevents sending stale/empty content when navigating to an applicant
  // whose email is still generating (classic race after rapid a-key presses).
  const emailReady = current?.welcome_email?.status === 'generated';

  // Ref mirror so the keyboard handler can check emailReady without stale closures.
  const emailReadyRef = useRef(emailReady);
  emailReadyRef.current = emailReady;

  const handleApproveAndSend = useCallback(async () => {
    if (!current || loadingAction || actionInFlightRef.current) return;
    if (current.welcome_email?.status !== 'generated') {
      showToast('Welcome email not ready yet');
      return;
    }
    actionInFlightRef.current = true;
    const id = current.id;
    // Snapshot the welcome email ID and edit state NOW, before any state changes.
    // This binds the approve request to the exact email the admin was viewing.
    const welcomeEmailId = current.welcome_email?.id ?? null;
    const snapshotEditBody = editBody;
    const snapshotEditSubject = editSubject;
    const snapshotGeneratedBody = current.welcome_email?.generated_body || '';
    const snapshotGeneratedSubject = current.welcome_email?.generated_subject || '';
    setLoadingAction('approve');
    showToast('Approved & sending welcome');
    removeAndAdvance(id);

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/approve.json`);
      const body: Record<string, any> = { send_welcome: true };
      // Send the specific welcome_email_id so the server doesn't guess via .last
      if (welcomeEmailId) {
        body.welcome_email_id = welcomeEmailId;
      }
      // Include edits if body was changed from generated
      if (current.welcome_email && snapshotEditBody !== snapshotGeneratedBody) {
        body.final_body = snapshotEditBody;
      }
      if (current.welcome_email && snapshotEditSubject !== snapshotGeneratedSubject) {
        body.final_subject = snapshotEditSubject;
      }
      await apiFetch(url, csrfToken, { method: 'POST', body: JSON.stringify(body) });
    } catch {
      showToast('Error approving');
    } finally {
      setLoadingAction(null);
      actionInFlightRef.current = false;
    }
  }, [current, loadingAction, reviewUrl, csrfToken, editSubject, editBody]);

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

  // Keyboard shortcuts — use refs to always call latest handler versions.
  // Without refs, stale closures can cause cross-person data contamination
  // (e.g., sending person A's editBody to person B's approve endpoint)
  // because editBody syncs in a separate render from currentIndex changes.
  const handlersRef = useRef({ handleApproveAndSend, handleApproveOnly, handleReject, handleRegenerateWelcome });
  handlersRef.current = { handleApproveAndSend, handleApproveOnly, handleReject, handleRegenerateWelcome };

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
          handlersRef.current.handleApproveAndSend();
          break;
        case 's':
          e.preventDefault();
          handlersRef.current.handleApproveOnly();
          break;
        case 'x':
          e.preventDefault();
          handlersRef.current.handleReject();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [memberships.length, loadingAction]);

  const ungeneratedCount = memberships.filter(m => !m.welcome_email).length;
  const totalCount = memberships.length;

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
    return <div style={{ padding: '24px', color: '#9ca3af', textAlign: 'center' }}>Loading applications...</div>;
  }

  if (memberships.length === 0) {
    return (
      <div style={{ padding: '48px', textAlign: 'center' }}>
        <div style={{ fontSize: '16px', color: '#6b7280', marginBottom: '8px' }}>No applications to review</div>
        <div style={{ fontSize: '13px', color: '#9ca3af' }}>All caught up!</div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 140px)', fontFamily: 'system-ui, -apple-system, sans-serif', position: 'relative' }}>
      {/* Batch actions bar */}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '8px 12px', borderBottom: '1px solid #e5e7eb', background: '#fafafa', flexShrink: 0 }}>
        {ungeneratedCount > 0 && (
          <button
            onClick={handleBatchGenerate}
            disabled={!!loadingAction}
            style={{
              padding: '5px 12px', fontSize: '12px', border: '1px solid #d1d5db', borderRadius: '4px',
              cursor: loadingAction ? 'default' : 'pointer', background: 'white', fontWeight: 500,
              opacity: loadingAction === 'batch_generate' ? 0.6 : 1,
            }}
          >
            {loadingAction === 'batch_generate' ? 'Generating...' : `Generate Ungenerated (${ungeneratedCount})`}
          </button>
        )}
        <button
          onClick={handleBatchRegenerate}
          disabled={!!loadingAction}
          style={{
            padding: '5px 12px', fontSize: '12px', border: '1px solid #d1d5db', borderRadius: '4px',
            cursor: loadingAction ? 'default' : 'pointer', background: 'white', fontWeight: 500,
            opacity: loadingAction === 'batch_regenerate' ? 0.6 : 1,
          }}
        >
          {loadingAction === 'batch_regenerate' ? 'Regenerating...' : `Regenerate All (${totalCount})`}
        </button>
      </div>

      {/* 3-column layout */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
      {/* Toast */}
      {actionToast && (
        <div style={{ position: 'fixed', bottom: 20, right: 20, background: '#166534', color: 'white', padding: '10px 20px', borderRadius: 6, fontSize: 14, zIndex: 9999, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 16 }}>&#10003;</span> {actionToast}
        </div>
      )}

      {/* Left: Applicant detail (1/3) */}
      <div style={{ flex: 1, borderRight: '1px solid #d1d5db', display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
        {/* Top bar */}
        <div style={{ padding: '8px 12px', borderBottom: '1px solid #e5e7eb', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#fafafa', flexShrink: 0 }}>
          <div style={{ fontSize: '13px', color: '#6b7280' }}>
            {currentIndex + 1} of {memberships.length} applied
          </div>
          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <button
              onClick={() => setCurrentIndex(prev => Math.max(0, prev - 1))}
              disabled={currentIndex <= 0}
              style={{ padding: '3px 6px', fontSize: '11px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: currentIndex > 0 ? 'pointer' : 'default', background: 'white', opacity: currentIndex <= 0 ? 0.4 : 1 }}
            >
              ←
            </button>
            <button
              onClick={() => setCurrentIndex(prev => Math.min(memberships.length - 1, prev + 1))}
              disabled={currentIndex >= memberships.length - 1}
              style={{ padding: '3px 6px', fontSize: '11px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: currentIndex < memberships.length - 1 ? 'pointer' : 'default', background: 'white', opacity: currentIndex >= memberships.length - 1 ? 0.4 : 1 }}
            >
              →
            </button>
          </div>
        </div>

        <ApplicantPanel membership={current} />

        {/* Action bar */}
        <div style={{ padding: '8px 12px', borderTop: '1px solid #e5e7eb', display: 'flex', gap: '6px', alignItems: 'center', background: '#fafafa', flexShrink: 0, flexWrap: 'wrap' }}>
          <button
            onClick={handleApproveAndSend}
            disabled={!!loadingAction || !emailReady}
            style={{ padding: '5px 10px', fontSize: '12px', border: 'none', borderRadius: '4px', cursor: (loadingAction || !emailReady) ? 'default' : 'pointer', background: emailReady ? '#059669' : '#9ca3af', color: 'white', fontWeight: 500, opacity: emailReady ? 1 : 0.6 }}
          >
            {emailReady ? '[a] Approve & Send' : '[a] Waiting for email...'}
          </button>
          <button
            onClick={handleApproveOnly}
            disabled={!!loadingAction}
            style={{ padding: '5px 10px', fontSize: '12px', border: '1px solid #d1d5db', borderRadius: '4px', cursor: loadingAction ? 'default' : 'pointer', background: 'white', fontWeight: 500 }}
          >
            [s] Approve
          </button>
          <button
            onClick={handleReject}
            disabled={!!loadingAction}
            style={{ padding: '5px 10px', fontSize: '12px', border: 'none', borderRadius: '4px', cursor: loadingAction ? 'default' : 'pointer', background: '#dc2626', color: 'white', fontWeight: 500 }}
          >
            [x] Reject
          </button>
        </div>
      </div>

      {/* Center: Welcome email editor (1/3) */}
      <div style={{ flex: 1, borderRight: '1px solid #d1d5db', display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
        <div style={{ padding: '8px 12px', borderBottom: '1px solid #e5e7eb', fontSize: '13px', fontWeight: 600, color: '#6b7280', flexShrink: 0 }}>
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
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
        <div style={{ padding: '8px 12px', borderBottom: '1px solid #e5e7eb', fontSize: '13px', fontWeight: 600, color: '#6b7280', flexShrink: 0 }}>
          Preview
        </div>
        {current.welcome_email && current.welcome_email.status !== 'generating' && current.welcome_email.status !== 'pending' ? (
          <WelcomeEmailPreview editSubject={editSubject} editBody={editBody} />
        ) : (
          <div style={{ padding: '24px', textAlign: 'center', color: '#9ca3af', fontSize: '13px' }}>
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
