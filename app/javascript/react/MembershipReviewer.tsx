import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { apiFetch } from './shared/helpers';
import { useToast, Toast } from './shared/useToast';
import { ItemList, FilterTabs, SidebarSearch, LoadMoreButton } from './shared/ItemList';
import { useListNavigation } from './shared/useListNavigation';
import { useHashSelection } from './shared/useHashSelection';
import { useIsMobile } from './shared/useIsMobile';
import { MobileOverlay, MobileHeaderBar } from './shared/MobileLayout';
import { UserContextPanel } from './shared/UserContextPanel';
import { useInFlightActions } from './shared/useInFlightActions';
import DeliveryTimeline from './shared/DeliveryTimeline';
import type { SocialConnection, ScreeningFlag, Memory } from './shared/types';
import { ConversationThread, DecisionBar, OutreachEmailEditor, ScoreSparkline } from './membership_reviewer';
import type { OutreachData } from './membership_reviewer';

// ─── Types ──────────────────────────────────────────────────────

interface Screening {
  affinity_score: number | null;
  affinity_reasoning: string | null;
  admin_summary: string | null;
  recommendation: string | null;
  flags: ScreeningFlag[] | null;
}

interface DeliveryEvent {
  event_type: string;
  at: string;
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
  generated_at: string | null;
  approved_at: string | null;
  sent_at: string | null;
  error_message: string | null;
  sent_message_id: string | null;
  retry_count: number;
  delivery_events: DeliveryEvent[];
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
  status: string;
  skipped_at: string | null;
  user: ApplicantUser;
  applied_at: string | null;
  approved_at: string | null;
  approved_by: { id: number; name: string } | null;
  lifetime: boolean;
  memories: Memory[];
  screening: Screening | null;
  social_connections: SocialConnection[];
  welcome_email: WelcomeEmail | null;
  outreach?: OutreachData;
}

// Lightweight sidebar item from server (list endpoint)
interface ListItem {
  id: number;
  label: string;
  sub_label: string;
  status: string;
  score: number | null;
  outreach_step?: string | null;
}

// Server list response shape
interface ListResponse {
  items: ListItem[];
  counts: Record<string, number>;
  page: number;
  pages: number;
  has_more: boolean;
}

interface MembershipReviewerProps {
  reviewUrl: string;
  detailUrl: string;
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
  html = html.replace(/(?<!\/)(?<!\w)garryslist\.org(\/\S*)?/g, (match) => `https://${match}`);
  html = html.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  html = html.replace(/^(https?:\/\/\S+)$/gm, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  html = html.replace(/(?<!href=")(?<!>)(https?:\/\/[^\s<]+)/g, (url) =>
    `<a href="${escapeHtml(url)}" class="text-blue-600">${escapeHtml(url)}</a>`
  );
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/__([^_]+)__/g, '<u>$1</u>');
  html = html.replace(/\n\n/g, '<br><br>');
  html = html.replace(/\n/g, '<br>');
  return html;
}

/** Derive display status from email state + server-persisted skip state */
function getDisplayStatus(m: MembershipData): string {
  if (m.status === 'rejected') return 'rejected';
  if (m.skipped_at) return 'skipped';
  if (m.welcome_email?.status === 'bounced') return 'bounced';
  if (!m.welcome_email) return 'pending';
  return m.welcome_email.status;
}

function outreachBadge(step?: string | null): { text: string; color: string } | null {
  switch (step) {
    case 'step_1': return { text: 'S1', color: '#2563eb' };
    case 'step_2': return { text: 'S2', color: '#7c3aed' };
    case 'step_2b': return { text: 'S2b', color: '#7c3aed' };
    default: return null;
  }
}

// ─── Sub-Components ─────────────────────────────────────────────


function StatusPane({ welcomeEmail, membership }: { welcomeEmail: WelcomeEmail | null; membership: MembershipData }) {
  const [expanded, setExpanded] = useState(false);

  if (!welcomeEmail) return null;

  const hasError = welcomeEmail.error_message || welcomeEmail.status === 'failed' || welcomeEmail.status === 'bounced';
  const isRetrying = welcomeEmail.status === 'sending' && welcomeEmail.retry_count > 0;
  const hasBounceEvents = (welcomeEmail.delivery_events || []).some(e => e.event_type === 'bounced' || e.event_type === 'complained');
  const autoExpand = hasError || isRetrying || hasBounceEvents;
  const isExpanded = expanded || autoExpand;

  const events = welcomeEmail.delivery_events || [];
  const delivered = events.find(e => e.event_type === 'delivered');
  const opened = events.find(e => e.event_type === 'opened');
  const clicked = events.filter(e => e.event_type === 'clicked');
  const bounced = events.find(e => e.event_type === 'bounced');

  // Build collapsed summary
  const summaryParts: string[] = [];
  if (welcomeEmail.approved_at) summaryParts.push('Approved');
  if (welcomeEmail.status === 'sent' || welcomeEmail.sent_at) summaryParts.push('Sent');
  if (delivered) summaryParts.push('Delivered');
  if (opened) summaryParts.push('Opened');
  if (clicked.length > 0) summaryParts.push(`Clicked ${clicked.length}x`);
  if (bounced) summaryParts.push('Bounced');
  if (welcomeEmail.status === 'failed') summaryParts.push('Failed');
  if (welcomeEmail.status === 'sending') summaryParts.push(isRetrying ? `Sending (retry ${welcomeEmail.retry_count})` : 'Sending');

  const summaryIcon = hasError || bounced ? '\u2717' : '\u2713';
  const summaryColor = hasError || bounced ? 'text-red-600' : 'text-emerald-600';

  if (!isExpanded) {
    return (
      <div
        className="px-4 py-1.5 border-b border-[var(--fog-dark,#d1d5db)] bg-[#fafafa] flex items-center gap-2 cursor-pointer shrink-0"
        onClick={() => setExpanded(true)}
        data-testid="status-pane-collapsed"
      >
        <span className="text-[13px] text-gray-400">{'\u24D8'}</span>
        <span className={`text-[13px] ${summaryColor}`}>
          {summaryIcon} {summaryParts.join(' \u00B7 ') || 'No status'}
        </span>
      </div>
    );
  }

  const formatTime = (iso: string | null) => {
    if (!iso) return null;
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' +
           d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  return (
    <div
      className={`px-4 py-2 border-b shrink-0 ${hasError ? 'border-red-200 bg-red-50/50' : 'border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]'}`}
      data-testid="status-pane-expanded"
    >
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[13px] text-gray-400">{'\u24D8'} Status</span>
        {!autoExpand && (
          <button onClick={() => setExpanded(false)} className="text-gray-400 text-xs cursor-pointer bg-transparent border-0">
            {'\u00D7'}
          </button>
        )}
      </div>
      <div className="grid grid-cols-[80px_1fr] gap-y-1 text-[13px]">
        {/* Membership */}
        <span className="text-gray-400">Membership</span>
        <span>
          {membership.status === 'approved'
            ? <span className="text-emerald-600">
                {'\u2713'} Approved
                {membership.approved_by && <span className="text-gray-500"> by {membership.approved_by.name}</span>}
                {membership.approved_at ? ' ' + formatTime(membership.approved_at) : ''}
              </span>
            : <span className="text-gray-400">{membership.status}</span>}
        </span>

        {/* Email */}
        <span className="text-gray-400">Email</span>
        <span>
          {welcomeEmail.status === 'failed'
            ? <span className="text-red-600">{'\u2717'} Failed {formatTime(welcomeEmail.sent_at)}</span>
            : welcomeEmail.status === 'sent'
              ? <span className="text-emerald-600">{'\u2713'} Sent {formatTime(welcomeEmail.sent_at)}</span>
              : welcomeEmail.status === 'sending'
                ? <span className="text-amber-600">{isRetrying ? `Sending (retry ${welcomeEmail.retry_count})` : 'Sending...'}</span>
                : <span className="text-gray-400">{welcomeEmail.status}</span>}
        </span>

        {/* Retries (only if any) */}
        {welcomeEmail.retry_count > 0 && (
          <>
            <span className="text-gray-400">Retries</span>
            <span>
              {Array.from({ length: Math.min(welcomeEmail.retry_count, 5) }, (_, i) => (
                <span key={i} className="text-amber-500">{'\u25CF'}</span>
              ))}
              {' '}{welcomeEmail.retry_count}/5
              {welcomeEmail.status === 'failed' && ' exhausted'}
            </span>
          </>
        )}

        {/* Error */}
        {welcomeEmail.error_message && (
          <>
            <span className="text-gray-400">Error</span>
            <span className="text-red-600 text-xs break-all">{welcomeEmail.error_message}</span>
          </>
        )}

        {/* Delivery */}
        <span className="text-gray-400">Delivery</span>
        <DeliveryTimeline events={events} />
      </div>
    </div>
  );
}

function WelcomeEmailEditor({ welcomeEmail, onRegenerate, loadingAction, editSubject, editBody, onEditSubject, onEditBody, onResetEdits, autosaveStatus }: {
  welcomeEmail: WelcomeEmail | null;
  onRegenerate: () => void;
  loadingAction: string | null;
  editSubject: string;
  editBody: string;
  onEditSubject: (val: string) => void;
  onEditBody: (val: string) => void;
  onResetEdits: () => void;
  autosaveStatus: 'idle' | 'saving' | 'saved';
}) {
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [generatingElapsed, setGeneratingElapsed] = useState(0);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.style.height = 'auto';
      bodyRef.current.style.height = bodyRef.current.scrollHeight + 'px';
    }
  }, [editBody]);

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
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-1.5">
          {isEdited && (
            <span className="text-xs bg-blue-100 text-blue-700 px-1.5 py-px rounded font-semibold">Edited</span>
          )}
          {autosaveStatus === 'saving' && <span className="text-[11px] text-gray-400">Saving...</span>}
          {autosaveStatus === 'saved' && <span className="text-[11px] text-emerald-500">Saved</span>}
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
        </div>
      </div>

      <div>
        <label className="text-xs text-gray-500 block mb-0.5">Subject</label>
        <input
          type="text"
          value={editSubject}
          onChange={e => onEditSubject(e.target.value)}
          className="w-full px-2 py-1.5 border border-gray-300 rounded text-sm bg-white"
        />
      </div>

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

// ─── Main Component ─────────────────────────────────────────────

// ─── State Machine ──────────────────────────────────────────
//
//                    WELCOME EMAIL LIFECYCLE
//
//   (no email) ──→ generating ──→ generated ──┬──→ approved ──→ sending ──→ sent
//                                   ↑         │
//                             [r] regen    [x] skip
//                                   ↑         │
//                                 skipped ←───┘
//                               [x] unskip
//
//                           MEMBERSHIP DECISION
//
//                [s] approve (no welcome) ──→ removed from list
//                [Reject] (confirm dialog) ──→ removed from list
//
// ┌─────────────┬────────────┬───────────┬───────────┬────────┐
// │ Email State │ [x]        │ [a] Queue │ [s]       │ [r]    │
// ├─────────────┼────────────┼───────────┼───────────┼────────┤
// │ no email    │  Skip  ▶   │  -        │ Approve ▶ │  Gen   │
// │ generating  │  Skip  ▶   │  -        │ Approve ▶ │  -     │
// │ generated   │  Skip  ▶   │  Queue ▶  │ Approve ▶ │  ↻     │
// │ approved    │  Skip  ▶   │  -        │  -        │  ↻     │
// │ skipped     │  Unskip    │  Queue ▶  │ Approve ▶ │  ↻     │
// │ sending     │  -         │  -        │  -        │  -     │
// │ sent        │  -         │  -        │  -        │  -     │
// └─────────────┴────────────┴───────────┴───────────┴────────┘
//
// ▶ = auto-advance to next unreviewed applicant
// [x] Skip = "come back later" (soft, reversible, UI-only)
// Reject = "denied" (permanent, with confirmation)
// Batch: "Send All Queued (N)" sends all approved welcome emails
//
// Keys: j/k nav · a queue · s approve · x skip · r regen · ⌘⏎

function MembershipReviewer({ reviewUrl, detailUrl, csrfToken, initialId }: MembershipReviewerProps) {
  // ─── Server-side list + detail state ─────────────────────────
  // Sidebar: lightweight items from server with filter/search/pagination
  // Detail: full MembershipData for selected item, fetched on selection
  const [listItems, setListItems] = useState<ListItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({ to_review: 0, skipped: 0, sent: 0, all: 0 });
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const [detail, setDetail] = useState<MembershipData | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const { toast: actionToast, showToast } = useToast();
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const pollingRef = useRef<number | null>(null);
  const [activeFilter, setActiveFilter] = useState<string>('to_review');
  const activeFilterRef = useRef(activeFilter);
  activeFilterRef.current = activeFilter;
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [autosaveStatus, setAutosaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const autosaveTimerRef = useRef<number | null>(null);
  const autosaveAbortRef = useRef<AbortController | null>(null);

  // Debounced search (300ms) — triggers server re-fetch
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchText), 300);
    return () => clearTimeout(timer);
  }, [searchText]);

  // Status helper (for detail object)
  const getStatus = useCallback((m: MembershipData) => getDisplayStatus(m), []);

  // Sync selected membership ↔ URL hash (e.g. #membership-123)
  const hashMembershipId = useHashSelection('membership', selectedId, setSelectedId);

  // Build list URL with server-side filter/search/page params
  const listUrl = useMemo(() => {
    const url = new URL(reviewUrl, window.location.origin);
    url.searchParams.set('filter', activeFilter);
    if (debouncedSearch) url.searchParams.set('q', debouncedSearch);
    url.searchParams.set('page', String(page));
    return url.pathname + url.search;
  }, [reviewUrl, activeFilter, debouncedSearch, page]);

  // Reset page when filter/search changes
  useEffect(() => { setPage(1); }, [activeFilter, debouncedSearch]);

  // Refetch counts from server (called after actions)
  const refetchCounts = useCallback(() => {
    const url = new URL(reviewUrl, window.location.origin);
    url.searchParams.set('filter', 'all');
    url.searchParams.set('page', '1');
    apiFetch(url.pathname + url.search, csrfToken).then(r => r.json()).then((data: ListResponse) => {
      if (data.counts) setCounts(data.counts);
    }).catch(() => {});
  }, [reviewUrl, csrfToken]);

  // Force re-fetch list and counts (used after batch actions)
  const refreshList = useCallback(() => {
    setPage(1);
    setRefreshKey(k => k + 1);
  }, []);

  // Load sidebar list with server-side filtering
  useEffect(() => {
    const isFirstPage = page === 1;
    if (!isFirstPage) setLoadingMore(true);
    apiFetch(listUrl, csrfToken)
      .then(r => r.json())
      .then((data: ListResponse) => {
        if (isFirstPage) {
          setListItems(data.items);
        } else {
          // "Load more" — append to existing items
          setListItems(prev => [...prev, ...data.items]);
        }
        setCounts(data.counts);
        setHasMore(data.has_more);
        setLoadingMore(false);

        if (isFirstPage && data.items.length > 0) {
          const targetId = initialId || hashMembershipId;
          if (targetId) {
            const found = data.items.find(i => i.id === targetId);
            if (found) { setSelectedId(found.id); setLoading(false); return; }
          }
          // Deep-link: if hash ID not in page 1, fetch its detail directly
          if (targetId && !data.items.find(i => i.id === targetId)) {
            const detUrl = detailUrl.replace(':id', String(targetId));
            apiFetch(detUrl, csrfToken).then(r => r.json()).then((d: MembershipData) => {
              // Prepend to list as synthetic entry
              setListItems(prev => [{ id: d.id, label: d.user.name || d.user.email, sub_label: d.user.email, status: getDisplayStatus(d), score: d.screening?.affinity_score ?? null }, ...prev]);
              setSelectedId(d.id);
              setDetail(d);
              setLoading(false);
            }).catch(() => {
              setSelectedId(data.items[0]?.id ?? null);
              setLoading(false);
            });
            return;
          }
          setSelectedId(prev => prev ?? data.items[0].id);
        }
        setLoading(false);
      });
  }, [listUrl, refreshKey]);

  // Fetch detail when selection changes
  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    const detUrl = detailUrl.replace(':id', String(selectedId));
    apiFetch(detUrl, csrfToken).then(r => r.json()).then((data: MembershipData) => {
      setDetail(data);
      // Sync list item status if it differs
      setListItems(prev => prev.map(item =>
        item.id === data.id ? { ...item, status: getDisplayStatus(data) } : item
      ));
    }).catch(() => {});
  }, [selectedId, detailUrl, csrfToken]);

  const current = detail;
  const currentStatus = current ? getStatus(current) : null;
  const emailStatus = current?.welcome_email?.status;

  // Use server-side counts for batch action buttons and display
  const approvedCount = counts.queued || 0;
  const sendingCount = counts.sending || 0;
  const failedCount = counts.failed || 0;
  const bouncedCount = counts.bounced || 0;
  const ungeneratedCount = counts.ungenerated || 0;
  const toReviewCount = counts.to_review || 0;
  const sentCount = (counts.sent || 0) - sendingCount;
  const skippedCount = counts.skipped_only || 0;

  // Server-side filtering: listItems are already filtered by the server.
  // j/k navigation walks the server-filtered list.
  const { navigateNext, navigatePrev, removeItem } = useListNavigation(listItems, selectedId, setSelectedId);

  // Button availability
  const emailReady = emailStatus === 'generated';
  const canQueue = emailReady || (currentStatus === 'skipped' && emailStatus === 'generated');
  const canSkip = currentStatus != null && !['sending', 'sent', 'bounced'].includes(currentStatus) && !current?.skipped_at;
  const canUnskip = !!current?.skipped_at;
  const canRegen = current != null && emailStatus != null && !['sending', 'sent'].includes(emailStatus);

  // Helper: update a list item's status locally + refetch server counts
  const updateListItemStatus = useCallback((id: number, status: string) => {
    setListItems(prev => prev.map(i => i.id === id ? { ...i, status } : i));
    refetchCounts();
  }, [refetchCounts]);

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

  // Debounced autosave for welcome email edits (1.5s after typing stops)
  useEffect(() => {
    if (!current?.welcome_email || current.welcome_email.status !== 'generated') return;
    const generatedSubject = current.welcome_email.generated_subject || '';
    const generatedBody = current.welcome_email.generated_body || '';
    const isEdited = editSubject !== generatedSubject || editBody !== generatedBody;
    if (!isEdited) { setAutosaveStatus('idle'); return; }

    // Clear previous timer
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);

    autosaveTimerRef.current = window.setTimeout(async () => {
      // Cancel previous in-flight save
      if (autosaveAbortRef.current) autosaveAbortRef.current.abort();
      const abort = new AbortController();
      autosaveAbortRef.current = abort;

      setAutosaveStatus('saving');
      try {
        const url = reviewUrl.replace('/review.json', `/${current.id}/save_welcome_edits.json`);
        const res = await apiFetch(url, csrfToken, {
          method: 'PATCH',
          body: JSON.stringify({
            welcome_email_id: current.welcome_email!.id,
            final_subject: editSubject,
            final_body: editBody,
          }),
          signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          const data = await res.json();
          setAutosaveStatus('saved');
          // Update local edited flag on detail
          setDetail(prev => prev && prev.welcome_email
            ? { ...prev, welcome_email: { ...prev.welcome_email!, edited: data.edited, final_subject: editSubject, final_body: editBody } }
            : prev
          );
          // Clear "Saved" after 2s
          setTimeout(() => setAutosaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
        }
      } catch (e: any) {
        if (e.name !== 'AbortError') setAutosaveStatus('idle');
      }
    }, 1500);

    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    };
  }, [editSubject, editBody, current?.id, current?.welcome_email?.id, current?.welcome_email?.status, reviewUrl, csrfToken]);

  // Cancel autosave on navigation
  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      if (autosaveAbortRef.current) autosaveAbortRef.current.abort();
      setAutosaveStatus('idle');
    };
  }, [current?.id]);

  // Poll detail endpoint for status transitions (generating → generated, sending → sent)
  useEffect(() => {
    if (!current?.welcome_email) return;
    const status = current.welcome_email.status;
    if (!['generating', 'pending', 'sending'].includes(status)) return;

    pollingRef.current = window.setInterval(() => {
      const detUrl = detailUrl.replace(':id', String(current.id));
      apiFetch(detUrl, csrfToken)
        .then(r => r.json())
        .then((data: MembershipData) => {
          if (data.welcome_email && !['generating', 'pending', 'sending'].includes(data.welcome_email.status)) {
            setDetail(data);
            const newStatus = getDisplayStatus(data);
            // Remove sent items from to_review filter; keep in other filters
            if (newStatus === 'sent' && activeFilterRef.current === 'to_review') {
              removeItem(data.id, setListItems);
              refetchCounts();
            } else {
              updateListItemStatus(data.id, newStatus);
            }
            if (pollingRef.current) clearInterval(pollingRef.current);
          }
        });
    }, 3000);

    return () => { if (pollingRef.current) clearInterval(pollingRef.current); };
  }, [current?.id, current?.welcome_email?.status, detailUrl, csrfToken]);

  const handleResetEdits = useCallback(() => {
    if (!current?.welcome_email) return;
    setEditSubject(current.welcome_email.generated_subject || '');
    setEditBody(current.welcome_email.generated_body || '');
  }, [current]);

  const removeAndAdvance = useCallback((membershipId: number) => {
    removeItem(membershipId, setListItems);
    refetchCounts();
  }, [removeItem, refetchCounts]);

  // Find next applicant needing review (wraps around)
  const findNextToReview = useCallback(() => {
    const idx = listItems.findIndex(i => i.id === selectedId);
    for (let k = 1; k < listItems.length; k++) {
      const next = (idx + k) % listItems.length;
      const item = listItems[next];
      if (!['approved', 'sending', 'sent', 'skipped', 'bounced'].includes(item.status)) return item.id;
    }
    return null;
  }, [listItems, selectedId]);

  // Per-item in-flight guard prevents double-tap races without blocking navigation
  const { isInFlight, markInFlight, clearInFlight } = useInFlightActions();
  const emailReadyRef = useRef(emailReady);
  emailReadyRef.current = emailReady;

  const handleApproveAndQueue = useCallback(async () => {
    if (!current || loadingAction) return;
    if (current.welcome_email?.status !== 'generated') {
      showToast('Welcome email not ready yet');
      return;
    }
    if (isInFlight(current.id)) return;
    markInFlight(current.id);
    const capturedId = current.id;
    const welcomeEmailId = current.welcome_email?.id ?? null;
    const snapshotEditBody = editBody;
    const snapshotEditSubject = editSubject;
    const snapshotGeneratedBody = current.welcome_email?.generated_body || '';
    const snapshotGeneratedSubject = current.welcome_email?.generated_subject || '';

    // Cancel any pending autosave
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    if (autosaveAbortRef.current) autosaveAbortRef.current.abort();

    // Optimistic: mark email as approved, clear skip
    updateListItemStatus(capturedId, 'approved');
    setDetail(prev => prev && prev.welcome_email
      ? { ...prev, skipped_at: null, welcome_email: { ...prev.welcome_email!, status: 'approved' } }
      : prev
    );
    showToast('Queued for sending');
    const next = findNextToReview();
    if (next) setSelectedId(next);

    try {
      const url = reviewUrl.replace('/review.json', `/${capturedId}/approve.json`);
      const body: Record<string, any> = { queue_welcome: true };
      if (welcomeEmailId) body.welcome_email_id = welcomeEmailId;
      if (current.welcome_email && snapshotEditBody !== snapshotGeneratedBody) body.final_body = snapshotEditBody;
      if (current.welcome_email && snapshotEditSubject !== snapshotGeneratedSubject) body.final_subject = snapshotEditSubject;
      await apiFetch(url, csrfToken, { method: 'POST', body: JSON.stringify(body) });
      refetchCounts();
    } catch {
      updateListItemStatus(capturedId, 'generated');
      setDetail(prev => prev && prev.welcome_email
        ? { ...prev, welcome_email: { ...prev.welcome_email!, status: 'generated' } }
        : prev
      );
      showToast('Error approving');
    } finally {
      clearInFlight(capturedId);
    }
  }, [current, loadingAction, reviewUrl, csrfToken, editSubject, editBody, findNextToReview, refetchCounts]);

  const handleApproveOnly = useCallback(async () => {
    if (!current || loadingAction) return;
    const id = current.id;
    setLoadingAction('approve');
    showToast('Approved (no welcome)');
    removeAndAdvance(id);

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/approve.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      showToast('Error approving');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken, refetchCounts]);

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
      refetchCounts();
    } catch {
      showToast('Error rejecting');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken, refetchCounts]);

  const handleUnreject = useCallback(async () => {
    if (!current || loadingAction) return;
    const id = current.id;
    setLoadingAction('unreject');
    // Optimistic update: move back to applied
    updateListItemStatus(id, 'pending');
    setDetail(prev => prev ? { ...prev, status: 'applied' } : prev);
    showToast('Moved back to review queue');

    try {
      const url = reviewUrl.replace('/review.json', `/${id}/unreject.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Revert on failure
      updateListItemStatus(id, 'rejected');
      setDetail(prev => prev ? { ...prev, status: 'rejected' } : prev);
      showToast('Error unrejecting');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, csrfToken, refetchCounts]);

  const handleSkip = useCallback(async () => {
    if (!current || !canSkip) return;
    const id = current.id;
    // Optimistic update
    if (activeFilter === 'to_review') {
      removeAndAdvance(id);
    } else {
      updateListItemStatus(id, 'skipped');
      const next = findNextToReview();
      if (next) setSelectedId(next);
    }
    setDetail(prev => prev ? { ...prev, skipped_at: new Date().toISOString() } : prev);
    showToast('Skipped');
    try {
      const url = reviewUrl.replace('/review.json', `/${id}/skip.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Revert on failure — if removed, refetch to restore
      if (activeFilter === 'to_review') {
        setPage(1); // Trigger refetch
      } else {
        updateListItemStatus(id, 'pending');
      }
      setDetail(prev => prev ? { ...prev, skipped_at: null } : prev);
      showToast('Error skipping');
    }
  }, [current, canSkip, activeFilter, removeAndAdvance, findNextToReview, reviewUrl, csrfToken, refetchCounts]);

  const handleUnskip = useCallback(async () => {
    if (!current || !canUnskip) return;
    const id = current.id;
    // Optimistic update
    updateListItemStatus(id, 'pending');
    setDetail(prev => prev ? { ...prev, skipped_at: null } : prev);
    showToast('Unskipped');
    try {
      const url = reviewUrl.replace('/review.json', `/${id}/unskip.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Revert on failure
      updateListItemStatus(id, 'skipped');
      setDetail(prev => prev ? { ...prev, skipped_at: new Date().toISOString() } : prev);
      showToast('Error unskipping');
    }
  }, [current, canUnskip, reviewUrl, csrfToken, refetchCounts]);

  const handleSkipOrUnskip = useCallback(() => {
    if (current?.skipped_at) handleUnskip();
    else handleSkip();
  }, [current?.skipped_at, handleSkip, handleUnskip]);

  const handleRegenerateWelcome = useCallback(async () => {
    if (!current || loadingAction) return;
    setLoadingAction('regenerate');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/regenerate_welcome.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      updateListItemStatus(current.id, 'generating');
      setDetail(prev => prev && prev.id === current.id
        ? { ...prev, welcome_email: { id: 0, status: 'generating', subject: null, body: null, generated_subject: null, generated_body: null, final_subject: null, final_body: null, edited: false, diff: null, generated_at: null, approved_at: null, sent_at: null, error_message: null, sent_message_id: null, retry_count: 0, delivery_events: [] } }
        : prev
      );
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
    // Optimistic: mark approved items as sending in visible list
    setListItems(prev => prev.map(i =>
      i.status === 'approved' ? { ...i, status: 'sending' } : i
    ));
    setLoadingAction('sendQueued');
    showToast(`Sending ${count} welcome emails...`);
    try {
      const url = reviewUrl.replace('/review.json', '/send_queued_welcomes.json');
      await apiFetch(url, csrfToken, { method: 'POST' });
      setSelectedId(null);  // Clear selection so refresh triggers auto-select
      refreshList();
    } catch (err) {
      console.error('[handleSendQueued] send_queued_welcomes failed:', err);
      showToast('Error sending queued emails');
      refreshList();
    } finally {
      setLoadingAction(null);
    }
  }, [approvedCount, reviewUrl, csrfToken, refreshList]);

  const handleRetryFailed = useCallback(async () => {
    if (!failedCount || !confirm(`Retry ${failedCount} failed welcome emails?`)) return;
    setLoadingAction('retryFailed');
    showToast(`Retrying ${failedCount} failed emails...`);
    try {
      const url = reviewUrl.replace('/review.json', '/retry_failed_welcomes.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Sent ${data.sent}${data.failed ? `, ${data.failed} failed` : ''}`);
    } finally {
      setLoadingAction(null);
    }
  }, [failedCount, reviewUrl, csrfToken]);

  const handleRetryStuckSending = useCallback(async () => {
    if (!sendingCount || !confirm(`Retry ${sendingCount} stuck sending emails?`)) return;
    setLoadingAction('retryStuck');
    showToast(`Retrying ${sendingCount} stuck emails...`);
    try {
      const url = reviewUrl.replace('/review.json', '/retry_stuck_sending.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      const parts = [];
      if (data.sent > 0) parts.push(`${data.sent} sent`);
      if (data.already_delivered > 0) parts.push(`${data.already_delivered} already delivered`);
      if (data.failed > 0) parts.push(`${data.failed} failed`);
      showToast(parts.join(', ') || 'No stuck emails found');
      refreshList();
    } catch {
      showToast('Error retrying stuck emails');
    } finally {
      setLoadingAction(null);
    }
  }, [sendingCount, reviewUrl, csrfToken, refreshList]);

  const handleBatchGenerate = useCallback(async () => {
    if (loadingAction) return;
    if (!ungeneratedCount || !confirm(`Generate welcome emails for ${ungeneratedCount} applicants who don't have one yet?`)) return;
    setLoadingAction('batch_generate');
    try {
      const url = reviewUrl.replace('/review.json', '/batch_generate_welcome.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Queued ${data.queued} welcome emails`);
      refreshList();
    } catch {
      showToast('Error starting batch generate');
    } finally {
      setLoadingAction(null);
    }
  }, [loadingAction, ungeneratedCount, reviewUrl, csrfToken, refreshList]);

  const handleBatchRegenerate = useCallback(async () => {
    if (loadingAction) return;
    const total = counts.all || 0;
    if (!confirm(`Regenerate ALL ${total} welcome emails? This will replace any existing drafts.`)) return;
    setLoadingAction('batch_regenerate');
    try {
      const url = reviewUrl.replace('/review.json', '/batch_regenerate_welcome.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Queued ${data.queued} welcome emails`);
      refreshList();
      setEditSubject('');
      setEditBody('');
    } catch {
      showToast('Error starting batch regenerate');
    } finally {
      setLoadingAction(null);
    }
  }, [loadingAction, counts.all, reviewUrl, csrfToken, refreshList]);

  // Keyboard shortcuts
  const handlersRef = useRef({ handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome, handleSkipOrUnskip });
  handlersRef.current = { handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome, handleSkipOrUnskip };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') {
        if (e.key === 'Escape') { e.preventDefault(); (target as HTMLElement).blur(); }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handlersRef.current.handleApproveAndQueue(); }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const isNavKey = ['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key);
      if (!isNavKey && (loadingAction || (current && isInFlight(current.id)))) return;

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
          handlersRef.current.handleSkipOrUnskip();
          break;
        case 'r':
          e.preventDefault();
          handlersRef.current.handleRegenerateWelcome();
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigateNext, navigatePrev, loadingAction]);

  // Mobile layout state (hooks must be before early returns)
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const handleSidebarSelect = useCallback((id: number) => {
    setSelectedId(id);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const mobilePreviewHtml = useMemo(() => {
    if (!editBody) return '';
    return bodyToPreviewHtml(editBody);
  }, [editBody]);

  if (loading) {
    return <div className="p-6 text-gray-400 text-center">Loading applications...</div>;
  }

  // Full-screen empty state only when "all" filter is truly empty (no applications at all).
  // For other filters, fall through to normal layout so user can switch filters.
  if (listItems.length === 0 && !loading && activeFilter === 'all') {
    return (
      <div className="flex flex-col h-full font-sans items-center justify-center">
        <div className="text-base text-gray-500 mb-2">No applications to review</div>
        <div className="text-[13px] text-gray-400">All caught up!</div>
      </div>
    );
  }

  const emailEditorReady = current?.welcome_email && !['generating', 'pending'].includes(current.welcome_email.status);

  // ─── Extracted content (rendered once, placed in desktop panel or mobile overlay) ───

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--fog-light,#f9fafb)]">
      <div className="p-3 border-b border-[var(--fog-dark,#d1d5db)]">
        <FilterTabs
          active={activeFilter}
          onChange={setActiveFilter}
          tabs={[{ key: 'to_review', label: 'To Review' }, { key: 'skipped', label: 'Skipped' }, { key: 'sent', label: 'Sent' }, { key: 'all', label: 'All' }]}
        />
        <div className="text-[11px] text-gray-400 mt-1 mb-1.5">
          {approvedCount > 0 && `${approvedCount} queued | `}{skippedCount > 0 && `${skippedCount} skipped | `}{bouncedCount > 0 && `${bouncedCount} bounced | `}{toReviewCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
        </div>
        <SidebarSearch value={searchText} onChange={setSearchText} placeholder="Search by name or email..." />
      </div>
      <ItemList
        items={listItems.map(i => {
          const badge = outreachBadge(i.outreach_step);
          const scoreText = i.score != null ? String(i.score) : undefined;
          const scoreClr = i.score != null ? (i.score >= 50 ? '#059669' : i.score >= 20 ? '#2563eb' : i.score >= 0 ? '#d97706' : '#dc2626') : undefined;
          return { id: i.id, label: i.label, subLabel: i.sub_label, status: i.status, badge: badge?.text, badgeColor: badge?.color, trailingText: scoreText, trailingColor: scoreClr };
        })}
        selectedId={selectedId}
        onSelect={handleSidebarSelect}
      />
      <LoadMoreButton hasMore={hasMore} loading={loadingMore} onClick={() => setPage(p => p + 1)} />
    </div>
  );

  const contextContent = current ? (
    <UserContextPanel
      name={current.user.name || current.user.email}
      email={current.user.email}
      userId={current.user.id}
      affinityScore={current.screening?.affinity_score ?? null}
      adminSummary={current.screening?.admin_summary ?? null}
      location={current.user.location}
      appliedAt={current.applied_at}
      approvedAt={current.approved_at}
      approvedBy={current.approved_by}
      lifetime={current.lifetime}
      recommendation={current.screening?.recommendation}
      affinityReasoning={current.screening?.affinity_reasoning}
      flags={current.screening?.flags}
      essays={{
        why_join: current.user.why_join,
        civic_issues: current.user.civic_issues,
        most_broken: current.user.most_broken,
        influential_leader: current.user.influential_leader,
        grew_up: current.user.grew_up,
        civic_anger_story: current.user.civic_anger_story,
      }}
      socialConnections={current.social_connections}
      memories={current.memories || []}
      csrfToken={csrfToken}
    />
  ) : (
    <div className="p-6 text-gray-400 text-[13px] text-center">Select an applicant</div>
  );

  return (
    <div className="flex flex-col h-full font-sans relative">
      <Toast message={actionToast} />

      {/* Mobile header bar */}
      {isMobile && (
        <MobileHeaderBar
          title={current ? (current.user.name || current.user.email) : 'Applications'}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenInfo={() => setInfoOpen(true)}
        />
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left: Applicant list (desktop only) */}
        {!isMobile && (
          <div className="w-60 border-r border-[var(--fog-dark,#d1d5db)] flex flex-col shrink-0">
            {sidebarContent}
          </div>
        )}

        {/* Center: Email editor + action bar */}
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          {current ? (
            <>
              {/* Top bar with batch actions */}
              <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
                <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
                  {approvedCount > 0 && `${approvedCount} queued | `}{skippedCount > 0 && `${skippedCount} skipped | `}{bouncedCount > 0 && `${bouncedCount} bounced | `}{toReviewCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
                </div>
                <div className={`flex ${isMobile ? 'gap-1.5' : 'gap-2'} flex-wrap`}>
                  {ungeneratedCount > 0 && (
                    <button
                      onClick={handleBatchGenerate}
                      disabled={!!loadingAction}
                      className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_generate' ? 'opacity-60' : ''}`}
                    >
                      {loadingAction === 'batch_generate' ? 'Generating...' : `Generate (${ungeneratedCount})`}
                    </button>
                  )}
                  <button
                    onClick={handleBatchRegenerate}
                    disabled={!!loadingAction}
                    className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_regenerate' ? 'opacity-60' : ''}`}
                  >
                    {loadingAction === 'batch_regenerate' ? 'Regenerating...' : `Regen All (${counts.all || 0})`}
                  </button>
                  {sendingCount > 0 && (
                    <button
                      onClick={handleRetryStuckSending}
                      disabled={loadingAction === 'retryStuck'}
                      className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border border-amber-600 text-amber-700 font-medium bg-amber-50 cursor-pointer`}
                      style={{ opacity: loadingAction === 'retryStuck' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'retryStuck' ? 'Retrying...' : `Retry ${sendingCount} Sending`}
                    </button>
                  )}
                  <button
                    onClick={handleSendQueued}
                    disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                    className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white font-medium ${
                      approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                    }`}
                    style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                  >
                    {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                  </button>
                  {failedCount > 0 && (
                    <button
                      onClick={handleRetryFailed}
                      disabled={loadingAction === 'retryFailed'}
                      className={`${isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]'} rounded border-0 text-white font-medium bg-amber-600 cursor-pointer`}
                      style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'retryFailed' ? 'Retrying...' : `Retry ${failedCount} Failed`}
                    </button>
                  )}
                </div>
              </div>

              {/* Decision bar (visible for outreach applicants) */}
              {current.status === 'applied' && current.outreach?.conversation_id && (
                <DecisionBar
                  csrfToken={csrfToken}
                  membershipId={current.id}
                  decideUrl={detailUrl.replace('/review_detail', '/decide')}
                  onDecided={(status) => {
                    setDetail(prev => prev ? { ...prev, status } : prev);
                    setRefreshKey(k => k + 1);
                  }}
                />
              )}

              {/* Outreach section */}
              {current.outreach && (
                <div className="px-3 py-2 space-y-3 border-b border-gray-200">
                  {/* Score sparkline */}
                  {current.screening && (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-gray-500 font-medium">Score:</span>
                      <ScoreSparkline
                        scoreHistory={current.outreach.score_history || []}
                        currentScore={current.screening.affinity_score}
                      />
                    </div>
                  )}

                  {/* Conversation thread */}
                  <ConversationThread messages={current.outreach.conversation_thread || []} />

                  {/* Outreach email editor */}
                  <OutreachEmailEditor
                    draft={current.outreach.current_draft}
                    membershipId={current.id}
                    csrfToken={csrfToken}
                    generateUrl={detailUrl.replace('/review_detail', '/generate_outreach')}
                    sendUrl={detailUrl.replace('/review_detail', '/send_outreach')}
                    pingUrl={detailUrl.replace('/review_detail', '/send_ping')}
                    currentStep={current.outreach.step}
                    pingAllowed={!current.outreach.ping_sent_at}
                    onGenerated={() => setTimeout(() => {
                      const detUrl = detailUrl.replace(':id', String(current.id));
                      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
                    }, 2000)}
                    onSent={() => {
                      const detUrl = detailUrl.replace(':id', String(current.id));
                      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
                      setRefreshKey(k => k + 1);
                    }}
                  />
                </div>
              )}

              {/* Status pane */}
              <StatusPane welcomeEmail={current.welcome_email} membership={current} />

              {/* Email editor: side-by-side markdown + preview */}
              <div className="flex-1 flex overflow-hidden relative">
                {/* Sending overlay */}
                {currentStatus === 'sending' && (
                  <div className="absolute inset-0 bg-white/70 flex items-center justify-center z-10">
                    <div className="text-center">
                      <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-emerald-600 rounded-full animate-spin mb-2" />
                      <div className="text-sm text-gray-600 font-medium">Sending...</div>
                    </div>
                  </div>
                )}
                <div className={`flex-1 flex flex-col overflow-hidden min-w-0${!isMobile ? ' border-r border-gray-300' : ''}`}>
                  {!isMobile && (
                    <div className="px-3 py-2 border-b border-gray-200 text-[13px] font-semibold text-gray-500 shrink-0">
                      Markdown
                    </div>
                  )}
                  <WelcomeEmailEditor
                    welcomeEmail={current.welcome_email}
                    onRegenerate={handleRegenerateWelcome}
                    loadingAction={loadingAction}
                    editSubject={editSubject}
                    editBody={editBody}
                    onEditSubject={setEditSubject}
                    onEditBody={setEditBody}
                    onResetEdits={handleResetEdits}
                    autosaveStatus={autosaveStatus}
                  />
                  {isMobile && (
                    <button
                      onClick={() => setPreviewOpen(true)}
                      className="mx-2 mb-2 px-3 py-1.5 text-[13px] border border-gray-300 rounded bg-white text-gray-600 cursor-pointer shrink-0"
                      data-testid="mobile-preview-btn"
                    >
                      Preview
                    </button>
                  )}
                </div>
                {!isMobile && (
                  <div className="flex-1 flex flex-col overflow-hidden min-w-0">
                    <div className="px-3 py-2 border-b border-gray-200 text-[13px] font-semibold text-gray-500 shrink-0">
                      Preview
                    </div>
                    {emailEditorReady ? (
                      <WelcomeEmailPreview editSubject={editSubject} editBody={editBody} />
                    ) : (
                      <div className="p-6 text-center text-gray-400 text-sm">
                        {current.welcome_email ? 'Generating...' : 'No email to preview'}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Action bar */}
              {(() => {
                const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
                const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';
                return (
              <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
                {current?.status === 'rejected' ? (
                  <>
                    {/* Unreject — only action for rejected memberships */}
                    <button
                      onClick={handleUnreject}
                      disabled={!!loadingAction}
                      className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                    >
                      {loadingAction === 'unreject' ? 'Unrejecting...' : 'Unreject'}
                    </button>
                  </>
                ) : (
                  <>
                {/* [x] Skip / Unskip */}
                <button
                  onClick={handleSkipOrUnskip}
                  disabled={(!canSkip && !canUnskip) || !!loadingAction}
                  className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                  style={{ cursor: (!canSkip && !canUnskip) || loadingAction ? 'default' : 'pointer', opacity: (!canSkip && !canUnskip) ? 0.4 : 1 }}
                >
                  {current?.skipped_at ? `${isMobile ? '' : '[x] '}Unskip` : `${isMobile ? '' : '[x] '}Skip`}
                </button>

                {/* [a] Approve & Queue (blue) */}
                <button
                  onClick={handleApproveAndQueue}
                  disabled={!!loadingAction || !canQueue}
                  className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                    canQueue ? 'bg-blue-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                  }`}
                  style={{ opacity: loadingAction === 'approve' ? 0.6 : 1 }}
                >
                  {canQueue ? `${isMobile ? '' : '[a] '}Approve & Queue` : `${isMobile ? '' : '[a] '}Waiting for email...`}
                </button>

                {/* [s] Approve (no welcome) */}
                <button
                  onClick={handleApproveOnly}
                  disabled={!!loadingAction}
                  className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  {isMobile ? 'Approve' : '[s] Approve'}
                </button>

                {/* Reject (red) */}
                <button
                  onClick={handleReject}
                  disabled={!!loadingAction}
                  className={`${btnPad} ${btnText} border-0 rounded bg-red-600 text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  Reject
                </button>

                {/* [r] Regenerate */}
                {canRegen && (
                  <button
                    onClick={handleRegenerateWelcome}
                    disabled={!!loadingAction}
                    className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
                    style={{ cursor: loadingAction ? 'default' : 'pointer' }}
                  >
                    {loadingAction === 'regenerate' ? 'Regenerating...' : isMobile ? 'Regen' : '[r] Regenerate'}
                  </button>
                )}
                  </>
                )}

                {!isMobile && (
                  <>
                    <div className="flex-1" />

                    {/* Send All Queued (green) */}
                    <button
                      onClick={handleSendQueued}
                      disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
                      className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
                        approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
                      }`}
                      style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
                    >
                      {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
                    </button>
                    {failedCount > 0 && (
                      <button
                        onClick={handleRetryFailed}
                        disabled={loadingAction === 'retryFailed'}
                        className={`${btnPad} ${btnText} rounded border-0 text-white font-medium bg-amber-600 cursor-pointer`}
                        style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
                      >
                        {loadingAction === 'retryFailed' ? 'Retrying...' : `Retry ${failedCount} Failed`}
                      </button>
                    )}
                  </>
                )}
              </div>
                );
              })()}
            </>
          ) : (
            <div className="p-6 text-gray-400 text-center">Select an applicant to review</div>
          )}
        </div>

        {/* Right: Applicant context (desktop only) */}
        {!isMobile && (
          <div data-testid="context-panel" className="w-[280px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-auto bg-[var(--fog-light,#f9fafb)] shrink-0">
            <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
              Applicant Context
            </div>
            {contextContent}
          </div>
        )}
      </div>

      {/* Status bar (desktop only) */}
      {!isMobile && (
        <div className="px-4 py-1 bg-[var(--earth-dark,#374151)] text-white/70 text-[11px] shrink-0 flex items-center gap-1">
          {`j/k nav \u00B7 a queue \u00B7 s approve \u00B7 x ${current?.skipped_at ? 'unskip' : 'skip'} \u00B7 r regen \u00B7 \u2318\u23CE approve from editor`}
        </div>
      )}

      {/* Mobile overlays */}
      {isMobile && (
        <>
          <MobileOverlay open={sidebarOpen} onClose={() => setSidebarOpen(false)} mode="drawer" title="Applications">
            {sidebarContent}
          </MobileOverlay>
          <MobileOverlay open={infoOpen} onClose={() => setInfoOpen(false)} mode="fullscreen" title="Applicant Context">
            {contextContent}
          </MobileOverlay>
          <MobileOverlay open={previewOpen} onClose={() => setPreviewOpen(false)} mode="fullscreen" title="Preview">
            {mobilePreviewHtml ? (
              <div
                className="p-4 text-[13px] font-[Arial,Helvetica,sans-serif] leading-[1.5] text-[#222]"
                dangerouslySetInnerHTML={{ __html: mobilePreviewHtml }}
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

function mountMembershipReviewer(el: Element) {
  if (el.hasAttribute('data-react-mounted')) return;
  el.setAttribute('data-react-mounted', 'true');

  const props: MembershipReviewerProps = {
    reviewUrl: (el as HTMLElement).dataset.reviewUrl || '',
    detailUrl: (el as HTMLElement).dataset.detailUrl || '',
    csrfToken: (el as HTMLElement).dataset.csrfToken || '',
    initialId: (el as HTMLElement).dataset.initialId ? Number((el as HTMLElement).dataset.initialId) : undefined,
  };

  mountReactComponent(el as HTMLElement, <MembershipReviewer {...props} />, 'MembershipReviewer');
}

function initMembershipReviewer() {
  document.querySelectorAll('[data-react-component="MembershipReviewer"]').forEach(mountMembershipReviewer);
}

document.addEventListener('DOMContentLoaded', initMembershipReviewer);
document.addEventListener('turbo:load', initMembershipReviewer);

export { MembershipReviewer, mountMembershipReviewer };
export type { MembershipReviewerProps, MembershipData };
