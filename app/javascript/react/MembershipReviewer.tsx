import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { apiFetch } from './shared/helpers';
import { useToast, Toast } from './shared/useToast';
import { ItemList, FilterDropdown, SidebarSearch, LoadMoreButton } from './shared/ItemList';
import { useListNavigation } from './shared/useListNavigation';
import { useHashSelection } from './shared/useHashSelection';
import { useIsMobile } from './shared/useIsMobile';
import { MobileOverlay, MobileHeaderBar } from './shared/MobileLayout';
import { UserContextPanel } from './shared/UserContextPanel';
import { useInFlightActions } from './shared/useInFlightActions';
import { OutreachTabBar, deriveTabStates, suggestActiveTab, getNextStep } from './membership_reviewer/OutreachTabBar';
import type { TabKey } from './membership_reviewer/OutreachTabBar';
import { OutreachResponsePane } from './membership_reviewer/OutreachResponsePane';
import { ConversationView } from './membership_reviewer/ConversationView';
import type { OutreachDraftByStep } from './membership_reviewer/OutreachTypes';
import type { MembershipData, ListItem, ListResponse, MembershipReviewerProps } from './membership_reviewer/ReviewerTypes';
import { StatusPane } from './membership_reviewer/StatusPane';
import { WelcomeEmailEditor } from './membership_reviewer/WelcomeEmailEditor';
import { WelcomeEmailPreview, bodyToPreviewHtml } from './membership_reviewer/WelcomeEmailPreview';
import { BatchBar } from './membership_reviewer/BatchBar';
import { ReviewActionBar } from './membership_reviewer/ReviewActionBar';
import { useKeyboardShortcuts, type KeyboardHandlers } from './membership_reviewer/useKeyboardShortcuts';
import { HelpOverlay } from './membership_reviewer/HelpOverlay';
import { useAdjacentPreFetch } from './membership_reviewer/useAdjacentPreFetch';

// Types imported from ReviewerTypes

// ─── Helpers ────────────────────────────────────────────────────

/** Derive display status from email state + server-persisted skip state */
function getDisplayStatus(m: MembershipData): string {
  if (m.status === 'archived') return 'archived';
  if (m.status === 'blocked') return 'blocked';
  if (m.status === 'rejected') return 'rejected';
  if (m.skipped_at) return 'skipped';
  if (m.welcome_email?.status === 'bounced') return 'bounced';
  if (!m.welcome_email) return 'pending';
  return m.welcome_email.status;
}

/** Relative time ago from ISO string: "now", "3m", "2hr", "5d", "2mo" */
function timeAgo(isoString?: string | null): string {
  if (!isoString) return '';
  const diff = Date.now() - new Date(isoString).getTime();
  if (diff < 0 || diff < 60_000) return 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}hr`;
  if (diff < 2_592_000_000) return `${Math.floor(diff / 86_400_000)}d`;
  return `${Math.floor(diff / 2_592_000_000)}mo`;
}

function outreachBadge(step?: string | null): { text: string; color: string } | null {
  if (!step) return null;
  const match = step.match(/^step_(\d+)$/);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  // Cycle through colors for higher steps
  const colors = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626'];
  return { text: `S${n}`, color: colors[(n - 1) % colors.length] };
}

// ─── Extracted Profile Dossier ──────────────────────────────────

const EXTRACTABLE_FIELDS = ['civic_issues', 'occupation', 'location', 'grew_up', 'civic_anger_story', 'most_broken', 'influential_leader', 'why_join'];
const FIELD_LABELS: Record<string, string> = {
  civic_issues: 'Civic Issues', occupation: 'Occupation', location: 'Location',
  grew_up: 'Grew Up', civic_anger_story: 'Civic Anger Story',
  most_broken: 'Most Broken', influential_leader: 'Influential Leader', why_join: 'Why Join',
};

/** Get the display value from a field entry, handling both rich format {value: "x"} and legacy flat strings "x" */
function fieldValue(entry: unknown): string | null {
  if (!entry) return null;
  if (typeof entry === 'string') return entry || null;
  if (typeof entry === 'object' && entry !== null && 'value' in entry) return (entry as { value: string }).value || null;
  return null;
}

function ExtractedProfileSection({ data }: { data: Record<string, unknown> | null }) {
  const safeData = data || {};
  const filledCount = EXTRACTABLE_FIELDS.filter(f => fieldValue(safeData[f])).length;
  const pct = Math.round((filledCount / EXTRACTABLE_FIELDS.length) * 100);

  // Get conversation tone value (handles both formats)
  const toneEntry = safeData.conversation_tone;
  const toneValue = fieldValue(toneEntry);

  return (
    <div className="border-t border-gray-200 pt-2 mb-2.5">
      <div className="flex items-center gap-2 mb-1.5">
        <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide">Conversation Profile</span>
        <span className="text-[10px] text-gray-400">{filledCount}/{EXTRACTABLE_FIELDS.length}</span>
      </div>
      <div className="w-full h-1.5 bg-gray-200 rounded-full mb-2 overflow-hidden">
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{ width: `${pct}%`, background: pct >= 75 ? '#059669' : pct >= 50 ? '#d97706' : '#6b7280' }}
        />
      </div>
      {filledCount === 0 && (
        <div className="text-[11px] text-gray-400 italic mb-1.5">Awaiting conversation data</div>
      )}
      {EXTRACTABLE_FIELDS.map(field => {
        const val = fieldValue(safeData[field]);
        if (!val) return null;
        return (
          <div key={field} className="mb-1.5">
            <div className="text-[10px] font-semibold text-gray-400 uppercase mb-0.5">{FIELD_LABELS[field] || field}</div>
            <div className="text-xs text-gray-700 leading-snug">
              {val}
              <span className="text-[9px] text-gray-300 ml-1 italic">from conversation</span>
            </div>
          </div>
        );
      })}
      <ToneBadge tone={toneValue} />
    </div>
  );
}

/** Renders conversation tone with sentiment-aware styling, separate from the civic progress bar. */
function ToneBadge({ tone }: { tone?: string | null }) {
  if (!tone) return null;
  const lower = tone.toLowerCase();
  const isHostile = /hostile|abusive|profanity|dismissive|threatening|insult|vulgar|aggressive|fuck|shit/.test(lower);
  const isFriendly = /friendly|enthusiastic|warm|positive|engaged|eager|polite|respectful/.test(lower);

  let bgClass = 'bg-gray-100 text-gray-600';
  if (isHostile) bgClass = 'bg-red-50 text-red-700 border border-red-200';
  else if (isFriendly) bgClass = 'bg-green-50 text-green-700 border border-green-200';

  return (
    <div className="mt-1.5">
      <div className="text-[10px] font-semibold text-gray-400 uppercase mb-0.5">Tone</div>
      <div className={`text-xs px-2 py-1 rounded inline-block ${bgClass}`}>{tone}</div>
    </div>
  );
}

// Sub-components extracted to membership_reviewer/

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
  // Desktop v2 only: the welcome editor is visible alongside the outreach editor,
  // so it needs its own state (editSubject/editBody is claimed by whichever tab
  // is "active" in the v1/mobile tab-based flow). Without this, both desktop
  // panes render the same text whenever the conversation tab is "active."
  const [welcomeEditSubject, setWelcomeEditSubject] = useState('');
  const [welcomeEditBody, setWelcomeEditBody] = useState('');
  const welcomeAutosaveTimerRef = useRef<number | null>(null);
  const welcomeAutosaveAbortRef = useRef<AbortController | null>(null);
  const pollingRef = useRef<number | null>(null);
  const [activeFilter, setActiveFilter] = useState<string>('to_review');
  const activeFilterRef = useRef(activeFilter);
  activeFilterRef.current = activeFilter;
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [autosaveStatus, setAutosaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [reviewedCount, setReviewedCount] = useState(0);
  const autosaveTimerRef = useRef<number | null>(null);
  const autosaveAbortRef = useRef<AbortController | null>(null);
  // Post-simulate-reply: optimistic insert + polling for async pipeline results
  const [simulateProcessing, setSimulateProcessing] = useState(false);
  const simulatePollRef = useRef<number | null>(null);
  // Suppress auto-generation after explicit delete (reset on applicant change)
  const suppressAutoGenerateRef = useRef(false);
  const simulatePollBaselineRef = useRef<{ profile: string; memories: string; score: string; screening: string; drafts: string } | null>(null);

  // v2 outreach tab state: 'conversation' or 'decision'
  const [activeOutreachTab, setActiveOutreachTab] = useState<TabKey>('conversation');
  // Remember last active tab per membership ID across navigation/remounts via sessionStorage
  const getTabMemory = useCallback((id: number): TabKey | null => {
    try { return sessionStorage.getItem(`outreach-tab-${id}`) as TabKey | null; } catch { return null; }
  }, []);
  const setTabMemory = useCallback((id: number, tab: TabKey) => {
    try { sessionStorage.setItem(`outreach-tab-${id}`, tab); } catch {}
  }, []);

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

  // Reset page + progress counter when filter/search changes
  useEffect(() => { setPage(1); setReviewedCount(0); }, [activeFilter, debouncedSearch]);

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
          setSelectedId(prev => {
            if (prev !== null) return prev;
            // Skip items that are already sent/sending/approved/bounced — pick first actionable item
            const first = data.items.find(i => !['approved', 'sending', 'sent', 'bounced'].includes(i.status));
            return first?.id ?? data.items[0]?.id ?? null;
          });
        }
        setLoading(false);
      });
  }, [listUrl, refreshKey]);

  // Pre-fetch adjacent applicants for instant j/k navigation
  const prefetchCache = useAdjacentPreFetch(listItems, selectedId, detail, detailUrl, csrfToken);

  // Fetch detail when selection changes (checks pre-fetch cache first)
  useEffect(() => {
    suppressAutoGenerateRef.current = false; // Reset on applicant change
    if (!selectedId) { setDetail(null); return; }
    // Use pre-fetched data if available
    const cached = prefetchCache.get(selectedId);
    if (cached) {
      setDetail(cached);
      setListItems(prev => prev.map(item =>
        item.id === cached.id ? { ...item, status: getDisplayStatus(cached) } : item
      ));
      prefetchCache.delete(selectedId);
      return;
    }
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

  // v2 = conversational outreach (membership_version 2), v1 = welcome email flow (version 1)
  const isV2 = current?.membership_version === 2;
  const outreachTabs = useMemo(() => {
    if (!isV2 || !current?.outreach) return [];
    return deriveTabStates(
      current.outreach.drafts || [],
      current.outreach.conversation_thread || [],
      current.outreach.score_history
    );
  }, [isV2, current?.outreach?.drafts, current?.outreach?.conversation_thread, current?.outreach?.score_history]);

  // Derive the active outreach step from suggestActiveTab (not the displayed tab key)
  const suggestedTabKey = useMemo(() => suggestActiveTab(outreachTabs), [outreachTabs]);
  const suggestedTab = useMemo(() => outreachTabs.find(t => t.key === suggestedTabKey), [outreachTabs, suggestedTabKey]);
  const activeOutreachStep: string | null = useMemo(() => {
    if (activeOutreachTab === 'decision') return null;
    // When viewing a sent email with reply or awaiting reply,
    // the next action generates the FOLLOW-UP step, not the current one.
    if (suggestedTab?.state === 'has_reply' || suggestedTab?.state === 'waiting') {
      return getNextStep(current?.outreach?.drafts || []);
    }
    return suggestedTab?.generatesStep || 'step_1';
  }, [activeOutreachTab, suggestedTab, current?.outreach?.drafts]);
  const activeOutreachDraft: OutreachDraftByStep | null = useMemo(() => {
    if (!isV2 || !current?.outreach || activeOutreachTab === 'decision') return null;
    return current.outreach.drafts?.find(d => d.step === activeOutreachStep) || null;
  }, [isV2, current?.outreach?.drafts, activeOutreachStep, activeOutreachTab]);

  const [welcomeShowCorrections, setWelcomeShowCorrections] = useState(false);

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
  // Restore remembered tab or default to 'conversation'
  useEffect(() => {
    if (isV2 && current?.id) {
      const remembered = getTabMemory(current.id);
      setActiveOutreachTab(remembered || 'conversation');
    }
    setEditSubject('');
    setEditBody('');
    setWelcomeEditSubject('');
    setWelcomeEditBody('');
  }, [current?.id, isV2]);

  // Desktop v2 only: keep the welcome editor's state in sync with welcome_email
  // independently of activeOutreachTab, so the right pane isn't clobbered when
  // the left pane's conversation tab populates editSubject/editBody.
  useEffect(() => {
    if (current?.welcome_email) {
      setWelcomeEditSubject(current.welcome_email.final_subject || current.welcome_email.generated_subject || '');
      setWelcomeEditBody(current.welcome_email.final_body || current.welcome_email.generated_body || '');
    } else {
      setWelcomeEditSubject('');
      setWelcomeEditBody('');
    }
  }, [current?.id, current?.welcome_email?.id, current?.welcome_email?.status, current?.welcome_email?.generated_subject, current?.welcome_email?.generated_body, current?.welcome_email?.final_subject, current?.welcome_email?.final_body]);

  // Sync editor fields when drafts/welcome email status changes (without resetting tab)
  useEffect(() => {
    if (isV2) {
      if (activeOutreachTab === 'decision') {
        // Decision tab: populate from welcome email
        if (current?.welcome_email) {
          setEditSubject(current.welcome_email.final_subject || current.welcome_email.generated_subject || '');
          setEditBody(current.welcome_email.final_body || current.welcome_email.generated_body || '');
        }
      } else if (outreachTabs.length > 0) {
        // Conversation tab: populate from suggested draft
        const suggested = suggestActiveTab(outreachTabs);
        const suggestedTab = outreachTabs.find(t => t.key === suggested);
        const step = suggestedTab?.generatesStep || null;
        const draft = step ? current?.outreach?.drafts?.find(d => d.step === step) : null;
        if (draft) {
          setEditSubject(draft.final_subject || draft.generated_subject || '');
          setEditBody(draft.final_body || draft.generated_body || '');
        }
      }
    } else {
      // v1: populate from welcome email
      if (current?.welcome_email) {
        setEditSubject(current.welcome_email.final_subject || current.welcome_email.generated_subject || '');
        setEditBody(current.welcome_email.final_body || current.welcome_email.generated_body || '');
      }
    }
  }, [current?.id, current?.welcome_email?.id, current?.welcome_email?.status, isV2, outreachTabs.length, activeOutreachTab]);

  // Tab change handler: cancel autosave + populate editor from new tab's draft
  const handleOutreachTabChange = useCallback((tab: TabKey) => {
    // Cancel autosave before switching
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    if (autosaveAbortRef.current) autosaveAbortRef.current.abort();
    setAutosaveStatus('idle');

    setActiveOutreachTab(tab);
    // Remember tab choice for this membership
    if (current?.id) setTabMemory(current.id, tab);

    if (tab === 'decision') {
      if (current?.welcome_email) {
        setEditSubject(current.welcome_email.final_subject || current.welcome_email.generated_subject || '');
        setEditBody(current.welcome_email.final_body || current.welcome_email.generated_body || '');
      } else {
        setEditSubject('');
        setEditBody('');
      }
    } else {
      // 'conversation' tab — derive step from suggestActiveTab
      const suggested = suggestActiveTab(outreachTabs);
      const sugTab = outreachTabs.find(t => t.key === suggested);
      const step = sugTab?.generatesStep || null;
      const draft = step ? current?.outreach?.drafts?.find(d => d.step === step) : null;
      if (draft) {
        setEditSubject(draft.final_subject || draft.generated_subject || '');
        setEditBody(draft.final_body || draft.generated_body || '');
      } else {
        setEditSubject('');
        setEditBody('');
      }
    }
  }, [current, outreachTabs]);

  // Debounced autosave — branches between welcome and outreach edits
  useEffect(() => {
    // Safety: never autosave empty editor (prevents wiping drafts during applicant switch)
    if (!editSubject && !editBody) return;

    const isDecisionTab = !isV2 || activeOutreachTab === 'decision';

    if (isDecisionTab) {
      // Welcome email autosave
      if (!current?.welcome_email || current.welcome_email.status !== 'generated') return;
      const generatedSubject = current.welcome_email.generated_subject || '';
      const generatedBody = current.welcome_email.generated_body || '';
      const isEdited = editSubject !== generatedSubject || editBody !== generatedBody;
      if (!isEdited) { setAutosaveStatus('idle'); return; }
    } else {
      // Outreach draft autosave
      if (!activeOutreachDraft || activeOutreachDraft.status !== 'generated') return;
      const generatedSubject = activeOutreachDraft.generated_subject || '';
      const generatedBody = activeOutreachDraft.generated_body || '';
      const isEdited = editSubject !== generatedSubject || editBody !== generatedBody;
      if (!isEdited) { setAutosaveStatus('idle'); return; }
    }

    // Clear previous timer
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);

    autosaveTimerRef.current = window.setTimeout(async () => {
      // Cancel previous in-flight save
      if (autosaveAbortRef.current) autosaveAbortRef.current.abort();
      const abort = new AbortController();
      autosaveAbortRef.current = abort;

      setAutosaveStatus('saving');
      try {
        let url: string;
        let payload: Record<string, any>;
        if (isDecisionTab) {
          url = reviewUrl.replace('/review.json', `/${current!.id}/save_welcome_edits.json`);
          payload = { welcome_email_id: current!.welcome_email!.id, final_subject: editSubject, final_body: editBody };
        } else {
          url = reviewUrl.replace('/review.json', `/${current!.id}/save_outreach_edits.json`);
          payload = { outreach_email_id: activeOutreachDraft!.id, final_subject: editSubject, final_body: editBody };
        }

        const res = await apiFetch(url, csrfToken, {
          method: 'PATCH',
          body: JSON.stringify(payload),
          signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          if (!res.ok) { setAutosaveStatus('idle'); return; }
          const data = await res.json();
          setAutosaveStatus('saved');
          if (isDecisionTab) {
            setDetail(prev => prev && prev.welcome_email
              ? { ...prev, welcome_email: { ...prev.welcome_email!, edited: data.edited, final_subject: editSubject, final_body: editBody } }
              : prev
            );
          } else {
            // Update outreach draft in local state
            setDetail(prev => {
              if (!prev?.outreach?.drafts) return prev;
              return {
                ...prev,
                outreach: {
                  ...prev.outreach,
                  drafts: prev.outreach.drafts.map(d =>
                    d.id === activeOutreachDraft!.id
                      ? { ...d, final_subject: editSubject, final_body: editBody }
                      : d
                  ),
                },
              };
            });
          }
          setTimeout(() => setAutosaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
        }
      } catch (e: any) {
        if (e.name !== 'AbortError') setAutosaveStatus('idle');
      }
    }, 1500);

    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    };
  }, [editSubject, editBody, current?.id, current?.welcome_email?.id, current?.welcome_email?.status, activeOutreachTab, activeOutreachDraft?.id, activeOutreachDraft?.status, isV2, reviewUrl, csrfToken]);

  // Desktop v2 only: autosave for the independent welcome editor state.
  // Mirrors the decision-tab branch of the main autosave useEffect but reads
  // welcomeEditSubject/welcomeEditBody so it doesn't step on the outreach
  // editor's state.
  useEffect(() => {
    if (!isV2) return;
    if (!welcomeEditSubject && !welcomeEditBody) return;
    if (!current?.welcome_email || current.welcome_email.status !== 'generated') return;

    const generatedSubject = current.welcome_email.generated_subject || '';
    const generatedBody = current.welcome_email.generated_body || '';
    const isEdited = welcomeEditSubject !== generatedSubject || welcomeEditBody !== generatedBody;
    if (!isEdited) { setAutosaveStatus('idle'); return; }

    if (welcomeAutosaveTimerRef.current) clearTimeout(welcomeAutosaveTimerRef.current);

    welcomeAutosaveTimerRef.current = window.setTimeout(async () => {
      if (welcomeAutosaveAbortRef.current) welcomeAutosaveAbortRef.current.abort();
      const abort = new AbortController();
      welcomeAutosaveAbortRef.current = abort;

      setAutosaveStatus('saving');
      try {
        const url = reviewUrl.replace('/review.json', `/${current!.id}/save_welcome_edits.json`);
        const payload = { welcome_email_id: current!.welcome_email!.id, final_subject: welcomeEditSubject, final_body: welcomeEditBody };

        const res = await apiFetch(url, csrfToken, {
          method: 'PATCH',
          body: JSON.stringify(payload),
          signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          if (!res.ok) { setAutosaveStatus('idle'); return; }
          const data = await res.json();
          setAutosaveStatus('saved');
          setDetail(prev => prev && prev.welcome_email
            ? { ...prev, welcome_email: { ...prev.welcome_email!, edited: data.edited, final_subject: welcomeEditSubject, final_body: welcomeEditBody } }
            : prev
          );
          setTimeout(() => setAutosaveStatus(prev => prev === 'saved' ? 'idle' : prev), 2000);
        }
      } catch (e: any) {
        if (e.name !== 'AbortError') setAutosaveStatus('idle');
      }
    }, 1500);

    return () => {
      if (welcomeAutosaveTimerRef.current) clearTimeout(welcomeAutosaveTimerRef.current);
    };
  }, [welcomeEditSubject, welcomeEditBody, current?.id, current?.welcome_email?.id, current?.welcome_email?.status, isV2, reviewUrl, csrfToken]);

  // Cancel autosave on navigation
  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      if (autosaveAbortRef.current) autosaveAbortRef.current.abort();
      if (welcomeAutosaveTimerRef.current) clearTimeout(welcomeAutosaveTimerRef.current);
      if (welcomeAutosaveAbortRef.current) welcomeAutosaveAbortRef.current.abort();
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
    setWelcomeEditSubject(current.welcome_email.generated_subject || '');
    setWelcomeEditBody(current.welcome_email.generated_body || '');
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
      if (!['approved', 'sending', 'sent', 'skipped', 'bounced', 'archived', 'blocked'].includes(item.status)) return item.id;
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
    setReviewedCount(c => c + 1);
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
    setReviewedCount(c => c + 1);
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
    setReviewedCount(c => c + 1);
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

  const handleArchive = useCallback(async () => {
    if (!current || loadingAction) return;
    if (current.status === 'archived' || current.status === 'blocked') return;
    const id = current.id;
    const originalStatus = listItems.find(i => i.id === id)?.status ?? 'applied';
    // Optimistic: remove from list and advance
    if (activeFilter === 'to_review') {
      removeAndAdvance(id);
    } else {
      updateListItemStatus(id, 'archived');
    }
    setDetail(prev => prev ? { ...prev, status: 'archived' } : prev);
    setReviewedCount(c => c + 1);
    showToast('Archived');
    try {
      const url = reviewUrl.replace('/review.json', `/${id}/archive.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      if (activeFilter === 'to_review') {
        setPage(1);
      } else {
        updateListItemStatus(id, originalStatus);
      }
      setDetail(prev => prev ? { ...prev, status: 'applied' } : prev);
      showToast('Error archiving');
    }
  }, [current, loadingAction, activeFilter, removeAndAdvance, updateListItemStatus, reviewUrl, csrfToken, refetchCounts]);

  const handleUnarchive = useCallback(async () => {
    if (!current || loadingAction) return;
    const id = current.id;
    // Remove from archived tab; in other tabs just update status
    if (activeFilter === 'archived') {
      removeAndAdvance(id);
    } else {
      updateListItemStatus(id, 'pending');
    }
    setDetail(prev => prev ? { ...prev, status: 'applied' } : prev);
    showToast('Unarchived');
    try {
      const url = reviewUrl.replace('/review.json', `/${id}/unarchive.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      if (activeFilter === 'archived') {
        setPage(1);
        setRefreshKey(k => k + 1);
      } else {
        updateListItemStatus(id, 'archived');
      }
      setDetail(prev => prev ? { ...prev, status: 'archived' } : prev);
      showToast('Error unarchiving');
    }
  }, [current, loadingAction, activeFilter, removeAndAdvance, updateListItemStatus, reviewUrl, csrfToken, refetchCounts]);

  const handleBlock = useCallback(async () => {
    if (!current || loadingAction) return;
    if (current.status === 'blocked') return;
    if (!confirm(`Block ${current.user.name || current.user.email}? This is permanent.`)) return;
    const id = current.id;
    setReviewedCount(c => c + 1);
    showToast('Blocked');
    removeAndAdvance(id);
    try {
      const url = reviewUrl.replace('/review.json', `/${id}/block.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });
      refetchCounts();
    } catch {
      // Rollback: refetch list to restore the removed item
      setPage(1);
      setRefreshKey(k => k + 1);
      showToast('Error blocking');
    }
  }, [current, loadingAction, removeAndAdvance, reviewUrl, csrfToken, refetchCounts]);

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

  const sendInFlightRef = useRef(false);

  const handleSendQueued = useCallback(async () => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;

    const count = approvedCount;
    if (!count || !confirm(`Send ${count} welcome emails?`)) {
      sendInFlightRef.current = false;
      return;
    }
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
      sendInFlightRef.current = false;
    }
  }, [approvedCount, reviewUrl, csrfToken, refreshList]);

  const sendFailedCount = counts.send_failed || 0;

  const handleRetryFailed = useCallback(async () => {
    if (!sendFailedCount || !confirm(`This will SEND ${sendFailedCount} welcome emails to real users.\n\nThese are emails that were generated successfully but failed during delivery.\n\nContinue?`)) return;
    setLoadingAction('retryFailed');
    showToast(`Resending ${sendFailedCount} failed emails...`);
    try {
      const url = reviewUrl.replace('/review.json', '/retry_failed_welcomes.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      const data = await res.json();
      showToast(`Sent ${data.sent}${data.failed ? `, ${data.failed} failed` : ''}`);
    } finally {
      setLoadingAction(null);
    }
  }, [sendFailedCount, reviewUrl, csrfToken]);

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



  // ─── Outreach handlers ──────────────────────────────────────

  const handleGenerateOutreach = useCallback(async (corrections?: string) => {
    if (!current || loadingAction || !activeOutreachStep) return;
    setLoadingAction('generate_outreach');
    try {
      const payload: Record<string, string> = { step: activeOutreachStep };
      if (corrections) payload.corrections = corrections;
      const url = reviewUrl.replace('/review.json', `/${current.id}/generate_outreach.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Error generating outreach');
        return;
      }
      showToast('Generating outreach email...');
      // Refetch detail to pick up generating status
      const detUrl = detailUrl.replace(':id', String(current.id));
      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
    } catch {
      showToast('Error generating outreach');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, activeOutreachStep, reviewUrl, detailUrl, csrfToken]);

  // Retry a failed accept/reject email generation
  const handleRetryDecisionEmail = useCallback(async (step: string) => {
    if (!current || loadingAction) return;
    setLoadingAction('generate_outreach');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/generate_outreach.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ step }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Error retrying email');
        return;
      }
      showToast(`Retrying ${step} email...`);
      const detUrl = detailUrl.replace(':id', String(current.id));
      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
    } catch {
      showToast('Error retrying email');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, reviewUrl, detailUrl, csrfToken]);

  const handleSendOutreach = useCallback(async () => {
    if (!current || !activeOutreachDraft || loadingAction) return;
    if (activeOutreachDraft.status !== 'generated') {
      showToast('Draft not ready');
      return;
    }
    if (!editSubject.trim() || !editBody.trim()) {
      showToast('Subject and body are required');
      return;
    }
    setLoadingAction('send_outreach');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/send_outreach.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify({
          outreach_email_id: activeOutreachDraft.id,
          final_subject: editSubject,
          final_body: editBody,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Error sending outreach');
        return;
      }
      showToast('Outreach email sent');
      // Refetch detail + list
      const detUrl = detailUrl.replace(':id', String(current.id));
      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
      refreshList();
    } catch {
      showToast('Error sending outreach');
    } finally {
      setLoadingAction(null);
    }
  }, [current, activeOutreachDraft, loadingAction, editSubject, editBody, reviewUrl, detailUrl, csrfToken, refreshList]);

  const handleDeleteOutreach = useCallback(async () => {
    if (!current || !activeOutreachDraft || loadingAction) return;
    const deletable = ['generating', 'generated', 'pending', 'failed', 'approved'];
    if (!deletable.includes(activeOutreachDraft.status)) return;

    if (activeOutreachDraft.status === 'approved') {
      if (!window.confirm('Are you sure? This user was already approved.')) return;
    }

    setLoadingAction('delete_outreach');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/delete_outreach.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'DELETE',
        body: JSON.stringify({ outreach_email_id: activeOutreachDraft.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Error deleting draft');
        return;
      }
      showToast('Draft deleted');
      suppressAutoGenerateRef.current = true; // Prevent auto-regeneration
      const detUrl = detailUrl.replace(':id', String(current.id));
      apiFetch(detUrl, csrfToken).then(r => r.json()).then(setDetail).catch(() => {});
    } catch {
      showToast('Error deleting draft');
    } finally {
      setLoadingAction(null);
    }
  }, [current, activeOutreachDraft, loadingAction, reviewUrl, detailUrl, csrfToken]);

  const handleSimulateReply = useCallback(async (body: string) => {
    if (!current || loadingAction || simulateProcessing) return;
    setLoadingAction('simulate_reply');
    try {
      const url = reviewUrl.replace('/review.json', `/${current.id}/simulate_reply.json`);
      const res = await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify({ body }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Error simulating reply');
        return;
      }
      const data = await res.json();

      // Optimistic insert: add the reply to the conversation thread immediately
      if (data.reply?.body) {
        setDetail(prev => {
          if (!prev?.outreach) return prev;
          return {
            ...prev,
            outreach: {
              ...prev.outreach,
              conversation_thread: [
                ...prev.outreach.conversation_thread,
                data.reply,
              ],
            },
          };
        });
      }

      setActiveOutreachTab('conversation');
      if (current?.id) setTabMemory(current.id, 'conversation');
      setSimulateProcessing(true);
      showToast('Reply sent — processing...');

      // Background pipeline (ProcessUserReply → Rescorer → Intelligence → AutoDraft)
      // runs via SolidQueue. Poll every 3s for up to 60s to pick up incremental results.
      const detUrl = detailUrl.replace(':id', String(current.id));
      if (simulatePollRef.current) clearInterval(simulatePollRef.current);
      simulatePollBaselineRef.current = {
        profile: JSON.stringify(current.outreach?.extracted_profile_data || null),
        memories: JSON.stringify(current.memories || []),
        score: JSON.stringify(current.outreach?.score_history || null),
        screening: JSON.stringify(current.screening || null),
        drafts: JSON.stringify((current.outreach?.drafts || []).map((d: OutreachDraftByStep) => `${d.id}:${d.status}`)),
      };
      let pollCount = 0;
      simulatePollRef.current = window.setInterval(async () => {
        pollCount++;
        if (pollCount > 20) { // 60s at 3s intervals
          if (simulatePollRef.current) clearInterval(simulatePollRef.current);
          simulatePollRef.current = null;
          setSimulateProcessing(false);
          return;
        }
        try {
          const pollData = await apiFetch(detUrl, csrfToken).then(r => r.json());
          const baseline = simulatePollBaselineRef.current;
          if (!baseline) return;

          const newProfile = JSON.stringify(pollData.outreach?.extracted_profile_data || null);
          const newMemories = JSON.stringify(pollData.memories || []);
          const newScore = JSON.stringify(pollData.outreach?.score_history || null);
          const newScreening = JSON.stringify(pollData.screening || null);
          const newDrafts = JSON.stringify((pollData.outreach?.drafts || []).map((d: OutreachDraftByStep) => `${d.id}:${d.status}`));

          const changed = newProfile !== baseline.profile ||
            newMemories !== baseline.memories ||
            newScore !== baseline.score ||
            newScreening !== baseline.screening ||
            newDrafts !== baseline.drafts;

          if (changed) {
            setDetail(pollData);
            // Update baseline so next poll detects further changes
            simulatePollBaselineRef.current = {
              profile: newProfile,
              memories: newMemories,
              score: newScore,
              screening: newScreening,
              drafts: newDrafts,
            };

            // Clear processing spinner when a new draft appears (seamless handoff
            // to ChatDraftBubble's generating state — no visual gap)
            if (newDrafts !== baseline.drafts) {
              setSimulateProcessing(false);
            }
          }
        } catch { /* ignore poll errors */ }
      }, 3000);
    } catch {
      showToast('Error simulating reply');
    } finally {
      setLoadingAction(null);
    }
  }, [current, loadingAction, simulateProcessing, reviewUrl, detailUrl, csrfToken]);

  const handleBatchGenerateOutreach = useCallback(async () => {
    if (loadingAction) return;
    setLoadingAction('batch_generate_outreach');
    try {
      const url = reviewUrl.replace('/review.json', '/batch_generate_outreach.json');
      const res = await apiFetch(url, csrfToken, { method: 'POST' });
      if (!res.ok) { showToast('Error starting batch'); return; }
      const data = await res.json();
      showToast(`Queued step 1 for ${data.queued} applicants`);
      refreshList();
    } catch {
      showToast('Error starting batch');
    } finally {
      setLoadingAction(null);
    }
  }, [loadingAction, reviewUrl, csrfToken, refreshList]);

  // Outreach draft polling (extends existing polling for generating outreach drafts)
  useEffect(() => {
    if (!isV2 || !activeOutreachDraft) return;
    if (!['generating', 'pending'].includes(activeOutreachDraft.status)) return;

    const pollTimer = window.setInterval(() => {
      const detUrl = detailUrl.replace(':id', String(current!.id));
      apiFetch(detUrl, csrfToken)
        .then(r => r.json())
        .then((data: MembershipData) => {
          const newDraft = data.outreach?.drafts?.find(d => d.step === activeOutreachStep);
          if (newDraft && !['generating', 'pending'].includes(newDraft.status)) {
            setDetail(data);
            if (newDraft.status === 'generated') {
              setEditSubject(newDraft.final_subject || newDraft.generated_subject || '');
              setEditBody(newDraft.final_body || newDraft.generated_body || '');
            }
          }
        }).catch(() => {});
    }, 3000);

    // 60s timeout
    const timeout = window.setTimeout(() => {
      clearInterval(pollTimer);
    }, 60000);

    return () => { clearInterval(pollTimer); clearTimeout(timeout); };
  }, [isV2, activeOutreachDraft?.id, activeOutreachDraft?.status, activeOutreachStep, detailUrl, csrfToken]);

  // Cleanup simulate-reply polling + processing state when applicant changes or component unmounts
  useEffect(() => {
    setSimulateProcessing(false);
    return () => {
      if (simulatePollRef.current) {
        clearInterval(simulatePollRef.current);
        simulatePollRef.current = null;
      }
      setSimulateProcessing(false);
    };
  }, [selectedId]);

  // ─── Queue outreach draft (v2) ─────────────────────────────
  // Space/a queues an existing generated draft. NEVER auto-generates.
  // If no draft is ready, shows contextual toast instead.
  const handleQueueOutreach = useCallback(async () => {
    if (!current || loadingAction) return;
    if (isInFlight(current.id)) return;

    // No draft at all — show contextual toast (never auto-generate)
    if (!activeOutreachDraft) {
      const thread = current.outreach?.conversation_thread || [];
      const lastMsg = thread[thread.length - 1];
      if (lastMsg?.type === 'outbound') {
        showToast('Awaiting reply');
      } else {
        showToast('No draft ready');
      }
      return;
    }

    // Draft exists but not ready to queue
    if (activeOutreachDraft.status !== 'generated') {
      const status = activeOutreachDraft.status;
      if (status === 'generating') {
        showToast('Still generating...');
      } else if (status === 'approved' || status === 'sending' || status === 'sent') {
        showToast('Already sent');
      } else {
        showToast('Draft not ready');
      }
      return;
    }

    markInFlight(current.id);
    const capturedId = current.id;
    const draftId = activeOutreachDraft.id;

    // Optimistic: mark as approved, advance to next
    updateListItemStatus(capturedId, 'approved');
    setReviewedCount(c => c + 1);
    showToast('Queued for sending');
    const next = findNextToReview();
    if (next) setSelectedId(next);

    try {
      const url = reviewUrl.replace('/review.json', `/${capturedId}/queue_outreach.json`);
      await apiFetch(url, csrfToken, {
        method: 'POST',
        body: JSON.stringify({
          outreach_email_id: draftId,
          final_subject: editSubject,
          final_body: editBody,
        }),
      });
      refetchCounts();
    } catch {
      updateListItemStatus(capturedId, 'generated');
      showToast('Error queuing outreach');
    } finally {
      clearInFlight(capturedId);
    }
  }, [current, loadingAction, activeOutreachDraft, isInFlight, markInFlight, clearInFlight,
      handleGenerateOutreach, updateListItemStatus, findNextToReview, reviewUrl, csrfToken,
      editSubject, editBody, refetchCounts]);

  // ─── Send all queued (unified v1 welcome + v2 outreach) ───
  const outreachQueuedCount = counts.outreach_queued || 0;

  const handleSendAllQueued = useCallback(async () => {
    const total = approvedCount + outreachQueuedCount;
    if (!total || !confirm(`Send ${total} queued emails?`)) return;
    setLoadingAction('sendAllQueued');
    try {
      let sentSoFar = 0;
      let failedSoFar = 0;
      showToast(`Sending 0 of ${total}...`);

      // Send welcome emails (independent)
      if (approvedCount > 0) {
        try {
          const url = reviewUrl.replace('/review.json', '/send_queued_welcomes.json');
          const res = await apiFetch(url, csrfToken, { method: 'POST' });
          const data = await res.json();
          sentSoFar += data.sent || 0;
          failedSoFar += data.failed || 0;
          showToast(`Sent ${sentSoFar} of ${total}...`);
        } catch { failedSoFar += approvedCount; showToast('Welcome send failed, continuing...'); }
      }

      // Send outreach emails (independent)
      if (outreachQueuedCount > 0) {
        try {
          const url = reviewUrl.replace('/review.json', '/send_queued_outreach.json');
          const res = await apiFetch(url, csrfToken, { method: 'POST' });
          const data = await res.json();
          sentSoFar += data.sent || 0;
          failedSoFar += data.failed || 0;
        } catch { failedSoFar += outreachQueuedCount; }
      }

      showToast(failedSoFar > 0 ? `Sent ${sentSoFar}, ${failedSoFar} failed` : `Sent ${sentSoFar} emails`);
      // Optimistically remove approved/queued items from the visible list
      setListItems(prev => prev.filter(i => i.status !== 'approved'));
      setSelectedId(null);
      refreshList();
    } finally {
      setLoadingAction(null);
    }
  }, [approvedCount, outreachQueuedCount, reviewUrl, csrfToken, refreshList]);

  // Keyboard shortcuts (extracted hook)
  const [helpOverlayOpen, setHelpOverlayOpen] = useState(false);

  const handlersRef = useRef<KeyboardHandlers>({
    handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome,
    handleSkipOrUnskip, handleGenerateOutreach, handleSendOutreach, handleOutreachTabChange,
    handleUnreject, handleQueueOutreach, handleSendAllQueued,
  });
  handlersRef.current = {
    handleApproveAndQueue, handleApproveOnly, handleReject, handleRegenerateWelcome,
    handleSkipOrUnskip, handleGenerateOutreach, handleSendOutreach, handleOutreachTabChange,
    handleUnreject, handleQueueOutreach, handleSendAllQueued, handleArchive, handleBlock,
  };

  useKeyboardShortcuts({
    handlersRef, navigateNext, navigatePrev, loadingAction,
    current, isInFlight, isV2, activeOutreachTab, emailReadyRef,
    helpOverlayOpen, setHelpOverlayOpen,
  });

  // Auto-generate outreach on navigate (v2 only)
  // Only auto-generates step_1 for fresh applicants with no outreach history.
  // Once conversation has started (any sent/approved email, or thread messages exist),
  // all further generation requires explicit admin action (Generate/Follow Up button).
  useEffect(() => {
    if (!isV2 || !detail || !activeOutreachStep) return;
    if (loadingAction === 'generate_outreach') return;
    if (suppressAutoGenerateRef.current) return;

    const drafts = detail.outreach?.drafts || [];
    if (drafts.some(d => ['approved', 'sending', 'sent'].includes(d.status))) return;
    if ((detail.outreach?.conversation_thread || []).length > 0) return;

    const hasDraft = drafts.some(
      d => d.step === activeOutreachStep && ['generating', 'generated', 'approved', 'sending', 'sent'].includes(d.status)
    );
    if (!hasDraft) {
      handleGenerateOutreach();
    }
  }, [detail, isV2, activeOutreachStep]);

  // Auto-generate welcome email for v2 members when Decision tab is active.
  // v2 outreach generates the conversation email automatically; the welcome/decision
  // email should also be ready so admins don't have to click "Generate" manually.
  // v1 members keep the manual generate flow (welcome email IS the primary action).
  useEffect(() => {
    if (!isV2 || !detail || !current) return;
    if (activeOutreachTab !== 'decision') return;
    if (current.welcome_email) return; // Already exists (any status)
    if (loadingAction === 'regenerate') return; // Already in progress
    if (suppressAutoGenerateRef.current) return;

    handleRegenerateWelcome();
  }, [detail, current?.id, current?.welcome_email, activeOutreachTab, isV2]);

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
        <FilterDropdown
          active={activeFilter}
          onChange={setActiveFilter}
          tabs={[
            { key: 'to_review', label: 'To Review' },
            { key: 'awaiting_reply', label: 'Awaiting Reply' },
            { key: 'skipped', label: 'Skipped' },
            { key: 'archived', label: 'Archived' },
            { key: 'sent', label: 'Sent' },
            { key: 'all', label: 'All' },
          ]}
          counts={{
            to_review: toReviewCount,
            awaiting_reply: counts.awaiting_reply || 0,
            skipped: skippedCount,
            archived: counts.archived || 0,
            sent: sentCount,
            all: counts.all || 0,
          }}
        />
        <SidebarSearch value={searchText} onChange={setSearchText} placeholder="Search by name or email..." />
      </div>
      <ItemList
        items={listItems.map(i => {
          const badge = outreachBadge(i.outreach_step);
          const ec = i.exchange_count;
          const badgeText = badge ? (ec && ec > 0 ? `${badge.text} \u00B7 ${ec} msgs` : badge.text) : (ec && ec > 0 ? `${ec} msgs` : undefined);
          const recommended = i.score != null && i.score >= 70;
          const scoreText = i.score != null ? (recommended ? `\u2605 ${i.score}` : String(i.score)) : undefined;
          const scoreClr = i.score != null ? (i.score >= 50 ? '#059669' : i.score >= 20 ? '#2563eb' : i.score >= 0 ? '#d97706' : '#dc2626') : undefined;
          const displayStatus = i.awaiting_reply ? 'awaiting_reply' : i.status;
          return { id: i.id, label: i.label, subLabel: i.sub_label, status: displayStatus, badge: badgeText, badgeColor: badge?.color, timeText: timeAgo(i.last_activity_at), trailingText: scoreText, trailingColor: scoreClr };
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
    >
      {isV2 && (
        <ExtractedProfileSection data={current.outreach?.extracted_profile_data || null} />
      )}
    </UserContextPanel>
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
              <BatchBar
                isMobile={isMobile}
                approvedCount={approvedCount + outreachQueuedCount}
                skippedCount={skippedCount}
                bouncedCount={isV2 ? 0 : bouncedCount}
                toReviewCount={toReviewCount}
                sendingCount={isV2 ? 0 : sendingCount}
                sentCount={sentCount}
                ungeneratedCount={isV2 ? 0 : ungeneratedCount}
                failedCount={isV2 ? 0 : failedCount}
                sendFailedCount={isV2 ? 0 : sendFailedCount}
                loadingAction={loadingAction}
                onBatchGenerate={handleBatchGenerate}
                onRetryStuckSending={handleRetryStuckSending}
                onSendQueued={handleSendAllQueued}
                onRetryFailed={handleRetryFailed}
                onBatchGenerateOutreach={isV2 ? handleBatchGenerateOutreach : undefined}
              />

              {isV2 ? (
                isMobile ? (
                  <>
                    {/* v2 mobile: keep tab-based UI */}
                    <OutreachTabBar
                      tabs={outreachTabs}
                      activeTab={activeOutreachTab}
                      onTabChange={handleOutreachTabChange}
                    />

                    {activeOutreachTab === 'decision' ? (
                      <>
                        <StatusPane welcomeEmail={current.welcome_email} membership={current} />
                        <div className="flex-1 flex flex-col overflow-hidden">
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
                            showCorrections={welcomeShowCorrections}
                            onCorrectionsToggle={setWelcomeShowCorrections}
                          />
                        </div>
                        <ReviewActionBar
                          isMobile={isMobile}
                          isRejected={current?.status === 'rejected'}
                          isSkipped={!!current?.skipped_at}
                          isArchived={current?.status === 'archived'}
                          isBlocked={current?.status === 'blocked'}
                          loadingAction={loadingAction}
                          canSkip={canSkip}
                          canUnskip={canUnskip}
                          canQueue={canQueue}
                          canRegen={canRegen}
                          approvedCount={approvedCount}
                          failedCount={failedCount}
                          sendFailedCount={sendFailedCount}
                          onSkipOrUnskip={handleSkipOrUnskip}
                          onApproveAndQueue={handleApproveAndQueue}
                          onApproveOnly={handleApproveOnly}
                          onReject={handleReject}
                          onRegenerateWelcome={handleRegenerateWelcome}
                          onSendQueued={handleSendQueued}
                          onRetryFailed={handleRetryFailed}
                          onUnreject={handleUnreject}
                          onArchive={handleArchive}
                          onUnarchive={handleUnarchive}
                          onBlock={handleBlock}
                          onWelcomeCorrections={() => setWelcomeShowCorrections(v => !v)}
                        />
                      </>
                    ) : (
                      <ConversationView
                        membership={current}
                        thread={current.outreach?.conversation_thread || []}
                        scoreHistory={current.outreach?.score_history || null}
                        drafts={current.outreach?.drafts || []}
                        activeOutreachStep={activeOutreachStep}
                        activeTabState={suggestedTab?.state || 'available'}
                        editSubject={editSubject}
                        editBody={editBody}
                        onEditSubject={setEditSubject}
                        onEditBody={setEditBody}
                        autosaveStatus={autosaveStatus}
                        onGenerateOutreach={handleGenerateOutreach}
                        onSendOutreach={handleSendOutreach}
                        onSimulateReply={handleSimulateReply}
                        onDeleteOutreach={handleDeleteOutreach}
                        onReject={handleReject}
                        onUnreject={handleUnreject}
                        onSwitchToDecision={() => handleOutreachTabChange('decision')}
                        onRetryDecisionEmail={handleRetryDecisionEmail}
                        loadingAction={loadingAction}
                        processing={simulateProcessing}
                        isMobile={isMobile}
                        isRejected={current?.status === 'rejected'}
                        isApproved={current?.status === 'approved'}
                        activeOutreachDraft={activeOutreachDraft}
                      />
                    )}
                  </>
                ) : (
                  <>
                    {/* v2 desktop: side-by-side Conversation + Decision */}
                    <div className="flex-1 flex overflow-hidden">
                      {/* Left pane: Conversation (~50%) */}
                      <div className="flex flex-col overflow-hidden" style={{ flex: '1 1 0%' }}>
                        <ConversationView
                          membership={current}
                          thread={current.outreach?.conversation_thread || []}
                          scoreHistory={current.outreach?.score_history || null}
                          drafts={current.outreach?.drafts || []}
                          activeOutreachStep={activeOutreachStep}
                          activeTabState={suggestedTab?.state || 'available'}
                          editSubject={editSubject}
                          editBody={editBody}
                          onEditSubject={setEditSubject}
                          onEditBody={setEditBody}
                          autosaveStatus={autosaveStatus}
                          onGenerateOutreach={handleGenerateOutreach}
                          onSendOutreach={handleSendOutreach}
                          onSimulateReply={handleSimulateReply}
                          onDeleteOutreach={handleDeleteOutreach}
                          onReject={handleReject}
                          onUnreject={handleUnreject}
                          onSwitchToDecision={() => {}}
                          onRetryDecisionEmail={handleRetryDecisionEmail}
                          loadingAction={loadingAction}
                          processing={simulateProcessing}
                          isMobile={false}
                          isRejected={current?.status === 'rejected'}
                          isApproved={current?.status === 'approved'}
                          activeOutreachDraft={activeOutreachDraft}
                        />
                      </div>

                      {/* Right pane: Decision email (~50%) */}
                      <div className="flex flex-col overflow-hidden border-l border-gray-300" style={{ flex: '1 1 0%' }}>
                        <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500 shrink-0">
                          Welcome Email
                        </div>
                        {emailEditorReady ? (
                          <div className="flex-1 flex flex-col overflow-hidden">
                            <WelcomeEmailEditor
                              welcomeEmail={current.welcome_email}
                              onRegenerate={handleRegenerateWelcome}
                              loadingAction={loadingAction}
                              editSubject={welcomeEditSubject}
                              editBody={welcomeEditBody}
                              onEditSubject={setWelcomeEditSubject}
                              onEditBody={setWelcomeEditBody}
                              onResetEdits={handleResetEdits}
                              autosaveStatus={autosaveStatus}
                              showCorrections={welcomeShowCorrections}
                              onCorrectionsToggle={setWelcomeShowCorrections}
                            />
                          </div>
                        ) : (
                          <div className="flex-1 flex items-center justify-center">
                            <div className="text-center">
                              <div className="inline-block w-6 h-6 border-2 border-gray-300 border-t-blue-600 rounded-full animate-spin mb-2" />
                              <div className="text-sm text-gray-500">Generating welcome email...</div>
                            </div>
                          </div>
                        )}
                        <ReviewActionBar
                          isMobile={false}
                          isRejected={current?.status === 'rejected'}
                          isSkipped={!!current?.skipped_at}
                          isArchived={current?.status === 'archived'}
                          isBlocked={current?.status === 'blocked'}
                          loadingAction={loadingAction}
                          canSkip={canSkip}
                          canUnskip={canUnskip}
                          canQueue={canQueue}
                          canRegen={canRegen}
                          approvedCount={approvedCount}
                          failedCount={failedCount}
                          sendFailedCount={sendFailedCount}
                          onSkipOrUnskip={handleSkipOrUnskip}
                          onApproveAndQueue={handleApproveAndQueue}
                          onApproveOnly={handleApproveOnly}
                          onReject={handleReject}
                          onRegenerateWelcome={handleRegenerateWelcome}
                          onSendQueued={handleSendQueued}
                          onRetryFailed={handleRetryFailed}
                          onUnreject={handleUnreject}
                          onArchive={handleArchive}
                          onUnarchive={handleUnarchive}
                          onBlock={handleBlock}
                          onWelcomeCorrections={() => setWelcomeShowCorrections(v => !v)}
                          hideReject
                        />
                      </div>
                    </div>
                  </>
                )
              ) : (
                <>
                  {/* v1: exact same UI as before */}
                  <StatusPane welcomeEmail={current.welcome_email} membership={current} />

                  <div className="flex-1 flex overflow-hidden relative">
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
                        showCorrections={welcomeShowCorrections}
                        onCorrectionsToggle={setWelcomeShowCorrections}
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

                  <ReviewActionBar
                    isMobile={isMobile}
                    isRejected={current?.status === 'rejected'}
                    isSkipped={!!current?.skipped_at}
                    loadingAction={loadingAction}
                    canSkip={canSkip}
                    canUnskip={canUnskip}
                    canQueue={canQueue}
                    canRegen={canRegen}
                    approvedCount={approvedCount}
                    failedCount={failedCount}
                    sendFailedCount={sendFailedCount}
                    onSkipOrUnskip={handleSkipOrUnskip}
                    onApproveAndQueue={handleApproveAndQueue}
                    onApproveOnly={handleApproveOnly}
                    onReject={handleReject}
                    onRegenerateWelcome={handleRegenerateWelcome}
                    onSendQueued={handleSendQueued}
                    onRetryFailed={handleRetryFailed}
                    onUnreject={handleUnreject}
                    onWelcomeCorrections={() => setWelcomeShowCorrections(v => !v)}
                  />
                </>
              )}
            </>
          ) : (
            <div className="p-6 text-gray-400 text-center">Select an applicant to review</div>
          )}
        </div>

        {/* Right: Applicant context (desktop only) */}
        {!isMobile && (
          <div data-testid="context-panel" className="w-[380px] border-l border-[var(--fog-dark,#d1d5db)] flex flex-col overflow-auto bg-[var(--fog-light,#f9fafb)] shrink-0">
            <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500">
              Applicant Context
            </div>
            {contextContent}
          </div>
        )}
      </div>

      {/* Status bar (desktop only) — dynamic hints based on current state */}
      {!isMobile && (
        <div className="px-4 py-1 bg-[var(--earth-dark,#374151)] text-white/70 text-[11px] shrink-0 flex items-center gap-1">
          <span className="text-white/50">{reviewedCount} of {toReviewCount + reviewedCount}</span>
          <span className="mx-1">&middot;</span>
          {isV2 ? (() => {
            const draftStatus = activeOutreachDraft?.status;
            if (loadingAction === 'generate_outreach') return 'generating... \u00B7 x skip \u00B7 X reject \u00B7 ? help';
            if (draftStatus === 'generated') return 'space to queue \u00B7 x skip \u00B7 X reject \u00B7 r regen \u00B7 ? help';
            if (draftStatus === 'approved') return 'queued \u2713 \u00B7 j/k next \u00B7 s send all \u00B7 ? help';
            if (draftStatus === 'sent' || draftStatus === 'sending') return 'awaiting reply \u00B7 r follow up \u00B7 x skip \u00B7 ? help';
            return 'space to generate \u00B7 x skip \u00B7 X reject \u00B7 ? help';
          })() : `j/k nav \u00B7 a queue \u00B7 S approve \u00B7 x ${current?.skipped_at ? 'unskip' : 'skip'} \u00B7 r regen \u00B7 s send all \u00B7 ? help`}
        </div>
      )}

      {/* Help overlay */}
      <HelpOverlay open={helpOverlayOpen} onClose={() => setHelpOverlayOpen(false)} isV2={isV2} />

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
