import React, { useState, useCallback, useEffect, useRef } from 'react';
import { mountReactComponent } from './shared/reactMount';
import type { PostStatus, GenerationStatus, StepInfo, Tier } from './types';
import type { EligiblePoster } from './shared/types';
import { PROCESSING_STATUSES } from './types';
import { ClusterCard, scoreBadgeColor, domainFromUrl, sourceCountsSummary } from './shared/SourceClusters';
import { NewFolderForm } from './shared/NewFolderForm';
import type { Cluster, SearchResult, EvidenceItem } from './shared/SourceClusters';
import { ActionButton, Spinner, PortalOverlay } from './shared/AdminButtons';
import { formatLocalDatetime, localDatetimeToISO, formatScheduleLabel } from './shared/dateUtils';

// Re-export for backwards compatibility (tests import from here)
export { formatLocalDatetime } from './shared/dateUtils';

interface Channel {
  id: number;
  name: string;
}

interface LinkedBundle {
  id: number;
  post_title?: string;
  post_edit_url?: string;
}

interface GenerationMeta {
  confidence?: 'high' | 'medium' | 'low';
  confidence_reason?: string;
  missing_info?: string[];
  confusion?: string[];
  suggested_searches?: string[];
}

interface XThreadSummary {
  id: number;
  url: string;
  status: string;
  target_account?: string;
  target_account_username?: string;
  thread_url?: string;
  posted_at?: string;
  scheduled_at?: string;
  tweet_count?: number;
  root_tweet_id?: string;
  stale?: boolean;
  generation_status?: string;
  last_error?: string;
  regenerate_url?: string;
  retry_url?: string;
  reschedule_url?: string;
}

interface Post {
  id: number;
  title: string;
  status: PostStatus;
  generation_status: GenerationStatus;
  can_regenerate: boolean;
  user_prompt?: string;
  content_bundle?: {
    id: number;
    item_count: number;
    url: string;
  };
  generation_meta?: GenerationMeta;
  linked_bundles?: LinkedBundle[];
  edit_url: string;
  view_url: string;
  search_sources_url?: string;
  search_sources_status_url?: string;
  generation_started_at?: string;
  x_threads?: XThreadSummary[];
  has_org_thread?: boolean;
  designer_url?: string;
  can_design_thread: boolean;
  quick_compose_url?: string;
  article_url?: string;
  versions_url?: string;
  versions_count?: number;
  outline_only?: boolean;
  generated_at?: string | null;
  fact_check_url?: string;
  generation_tier?: Tier | null;
  fact_check_summary?: {
    status: 'pending_review' | 'reviewed' | null;
    actionable: number;
    advisory: number;
    red: number;
    yellow: number;
  } | null;
  bookmarked?: boolean;
  my_bookmark?: boolean;
  bookmark?: { id: number; body?: string; priority?: number; resolved_at?: string; created_at?: string; bookmark_folder_id?: number | null } | null;
  bookmark_folders?: { id: number; name: string }[];
  admin_users?: { id: number; name: string }[];
  review_link_url?: string;
  draft_comments_count?: number;
  org_account_label?: string;
  writing_voice_id?: number | null;
  writing_context_id?: number | null;
  available_voices?: Array<{ id: number; name: string; owner_name: string; owner_id: number; is_primary: boolean; workbench_url?: string }>;
  available_contexts?: Array<{ id: number; name: string; slug: string; is_global: boolean; owner_id: number; workbench_url?: string }>;
  author_id?: number;
  merge_info?: {
    merged_into_post?: { id: number; title: string; url: string } | null;
    absorbed_posts?: Array<{ id: number; title: string; url: string; status: string }>;
  } | null;
}

type SearchStatus = 'idle' | 'searching' | 'partial' | 'clustering' | 'complete' | 'failed';

interface AdminBarProps {
  post: Post;
  context: 'show' | 'edit';
  csrfToken: string;
  writerChatMode?: boolean; // Feature flag: when true, hides legacy controls (tier, revise tab, fact-check buttons)
}


function StatusBadge({ status, plain }: { status: PostStatus; plain?: boolean }) {
  const colors: Record<PostStatus, string> = {
    draft: 'bg-amber-500',
    published: 'bg-green-500',
    archived: 'bg-gray-500',
    rejected: 'bg-red-500',
    hidden: 'bg-orange-500',
  };
  const textColors: Record<PostStatus, string> = {
    draft: 'text-amber-400',
    published: 'text-green-400',
    archived: 'text-gray-400',
    rejected: 'text-red-400',
    hidden: 'text-orange-400',
  };

  const label = status.charAt(0).toUpperCase() + status.slice(1);
  if (plain) {
    return <span className={`text-xs font-medium ${textColors[status]}`}>{label}</span>;
  }
  return (
    <span className={`px-2 py-1 text-xs font-medium rounded ${colors[status]}`}>
      {label}
    </span>
  );
}

function TierBadge({ tier, plain }: { tier: Tier | null | undefined; plain?: boolean }) {
  if (!tier) return null;

  const config: Record<string, { label: string; bg: string; text: string }> = {
    quick: { label: 'Quick', bg: 'bg-sky-600/80', text: 'text-sky-400' },
    lfg: { label: 'Opus 4.6', bg: 'bg-violet-600/80', text: 'text-violet-400' },
    mega: { label: 'Synthesis', bg: 'bg-amber-600/80', text: 'text-amber-400' },
    lfg_mega: { label: 'Opus\u2192Synthesis', bg: 'bg-gradient-to-r from-violet-600/80 to-amber-600/80', text: 'text-violet-400' },
    revise: { label: 'Revise', bg: 'bg-emerald-600/80', text: 'text-emerald-400' },
  };

  const { label, bg, text } = config[tier] || { label: tier, bg: 'bg-gray-500', text: 'text-gray-400' };
  if (plain) {
    return <span className={`text-xs font-medium ${text}`}>{label}</span>;
  }
  return <span className={`px-2 py-1 text-xs font-medium rounded ${bg}`}>{label}</span>;
}

function GenerationStatusBadge({ status, plain }: { status: GenerationStatus; plain?: boolean }) {
  if (!status) return null;

  const isProcessing = PROCESSING_STATUSES.includes(status);
  const bgColor = status === 'reingesting' ? 'bg-gray-600' :
                  status === 'comparing_versions' ? 'bg-indigo-600' :
                  status === 'failed' ? 'bg-red-600' :
                  isProcessing ? 'bg-amber-600' : 'bg-bridge/80';
  const textColor = status === 'reingesting' ? 'text-gray-400' :
                    status === 'comparing_versions' ? 'text-indigo-400' :
                    status === 'failed' ? 'text-red-400' :
                    isProcessing ? 'text-amber-400' : 'text-white/60';

  // Format status for display (step_3_parallel_io -> Step 3 Parallel Io)
  const displayStatus = status.split('_').map(word =>
    word.charAt(0).toUpperCase() + word.slice(1)
  ).join(' ');

  if (plain) {
    return (
      <span className={`text-xs font-medium ${textColor} ${isProcessing ? 'animate-pulse' : ''}`}>
        {displayStatus}
      </span>
    );
  }
  return (
    <span className={`px-2 py-1 text-xs font-medium rounded ${bgColor} ${isProcessing ? 'animate-pulse' : ''}`}>
      {displayStatus}
    </span>
  );
}

function StepProgress({ step, elapsedTime }: { step: StepInfo | null; elapsedTime: number }) {
  const totalSteps = step?.total || 3;
  const currentStep = step?.number || 0;
  const label = step?.label || 'Starting...';

  return (
    <div className="flex items-center gap-3" data-testid="step-progress">
      <Spinner />
      <div className="flex items-center gap-2">
        {/* 4-segment progress bar */}
        <div className="flex gap-0.5" data-testid="progress-segments">
          {Array.from({ length: totalSteps }, (_, i) => {
            const segNum = i + 1;
            const isFilled = segNum < currentStep;
            const isCurrent = segNum === currentStep;
            return (
              <div
                key={i}
                className={`w-5 h-1.5 rounded-sm ${
                  isFilled ? 'bg-green-400' :
                  isCurrent ? 'bg-amber-400 animate-pulse' :
                  'bg-white/20'
                }`}
              />
            );
          })}
        </div>
        <span className="text-sm" data-testid="step-label">
          {currentStep > 0 ? `Step ${currentStep}/${totalSteps}: ${label}` : label}
        </span>
        {elapsedTime > 0 && (
          <span className="text-xs opacity-70">{formatTime(elapsedTime)}</span>
        )}
      </div>
    </div>
  );
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function SourceFinder({ post, csrfToken, onAddToRevision }: {
  post: Post;
  csrfToken: string;
  onAddToRevision: (text: string) => void;
}) {
  const suggestions = Array.isArray(post.generation_meta?.suggested_searches) ? post.generation_meta.suggested_searches : [];
  const initialQuery = suggestions[0] || post.title;
  const [query, setQuery] = useState(initialQuery);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const pollingRef = useRef<number | null>(null);
  const queryRef = useRef<HTMLTextAreaElement>(null);

  // Auto-resize textarea when query changes (mount, typing, chip clicks)
  useEffect(() => {
    const el = queryRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    }
  }, [query]);

  const stopPolling = useCallback(() => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
  }, []);

  // Cleanup on unmount
  useEffect(() => stopPolling, [stopPolling]);

  const handleChipClick = useCallback((suggestion: string) => {
    setQuery(prev => prev ? `${prev}\n${suggestion}` : suggestion);
  }, []);

  const handleSearch = useCallback(async () => {
    if (!post.search_sources_url || !post.search_sources_status_url) return;

    setStatus('searching');
    setResult(null);
    setErrorMsg(null);
    stopPolling();

    try {
      const response = await fetch(post.search_sources_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ query }),
      });

      if (!response.ok) throw new Error('Search request failed');

      const data = await response.json();
      const searchId = data.search_id;

      // Timeout after 3 minutes of polling (LLM calls can take ~90s)
      const maxPolls = 90; // 90 polls * 2s = 3 min
      let pollCount = 0;
      let consecutiveErrors = 0;

      // Start polling for results
      pollingRef.current = window.setInterval(async () => {
        try {
          pollCount++;
          if (pollCount > maxPolls) {
            stopPolling();
            setStatus('failed');
            setErrorMsg('Search timed out after 3 minutes. The job may still be running — try searching again.');
            return;
          }

          const statusUrl = `${post.search_sources_status_url}?search_id=${encodeURIComponent(searchId)}`;
          const statusResponse = await fetch(statusUrl, {
            headers: { 'Accept': 'application/json' },
          });
          const statusData = await statusResponse.json();
          consecutiveErrors = 0;

          if (statusData.status === 'complete') {
            stopPolling();
            setStatus('complete');
            setResult(statusData.result);
          } else if (statusData.status === 'failed') {
            stopPolling();
            setStatus('failed');
            setErrorMsg(statusData.error || 'Search failed');
          } else if (statusData.status === 'partial' || statusData.status === 'clustering') {
            setStatus(statusData.status);
            if (statusData.result) setResult(statusData.result);
          }
          // 'searching' and 'not_found' continue polling
        } catch {
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            stopPolling();
            setStatus('failed');
            setErrorMsg('Connection lost. Please try again.');
          }
        }
      }, 2000);
    } catch (err) {
      setStatus('failed');
      setErrorMsg(err instanceof Error ? err.message : 'Search failed');
    }
  }, [post.search_sources_url, post.search_sources_status_url, query, csrfToken, stopPolling]);

  const isSearching = status === 'searching' || status === 'partial' || status === 'clustering';
  const statusText = status === 'searching' ? 'Searching 3 providers...' :
    status === 'partial' ? 'Found sources...' :
    status === 'clustering' ? 'Organizing results...' : 'Search';

  return (
    <div data-testid="source-finder">
      <div className="flex items-start gap-2 mb-2">
        <div className="relative flex-1">
          <svg className="absolute left-2.5 top-2.5 h-3.5 w-3.5 opacity-40 pointer-events-none" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM2 9a7 7 0 1112.452 4.391l3.328 3.329a.75.75 0 11-1.06 1.06l-3.329-3.328A7 7 0 012 9z" clipRule="evenodd" />
          </svg>
          <textarea
            ref={queryRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            rows={1}
            className="w-full text-sm pl-8 pr-3 py-1.5 rounded bg-white/10 border border-white/20 text-white placeholder-white/40 resize-none overflow-hidden"
            placeholder="Search query..."
            disabled={isSearching}
            data-testid="source-finder-query"
          />
        </div>
        <button
          onClick={handleSearch}
          disabled={isSearching || !query.trim()}
          className={`shrink-0 px-3 py-1.5 text-sm font-medium rounded transition-colors ${isSearching ? 'bg-white/10 cursor-wait' : 'bg-bridge hover:bg-bridge-dark'}`}
          data-testid="source-finder-search-btn"
        >
          {isSearching ? (
            <span className="flex items-center gap-1.5">
              <Spinner className="h-3 w-3" />
              {statusText}
            </span>
          ) : 'Search'}
        </button>
      </div>

      {suggestions.length > 0 && !isSearching && (
        <div className="flex flex-wrap items-center gap-1.5 mb-2" data-testid="source-finder-chips">
          <span className="text-xs opacity-50">Try:</span>
          {suggestions.map((s, i) => (
            <button
              key={i}
              onClick={() => handleChipClick(s)}
              className="px-2 py-0.5 text-xs rounded bg-white/10 hover:bg-white/20 transition-colors truncate max-w-[200px]"
              data-testid="source-finder-chip"
              title={s}
            >
              {s}
            </button>
          ))}
        </div>
      )}

      {status === 'failed' && errorMsg && (
        <div className="text-xs text-red-400 mb-2" data-testid="source-finder-error">
          Search failed: {errorMsg}
        </div>
      )}

      {(status === 'partial' || status === 'clustering' || status === 'complete') && result && (
        <div data-testid="source-finder-results">
          {result.clusters.length === 0 ? (
            status === 'complete' ? (
              <p className="text-xs opacity-60">No supplementary sources found ({sourceCountsSummary(result.article_count, result.source_counts)} searched).</p>
            ) : null
          ) : (
            <>
              <p className="text-xs opacity-60 mb-2">
                {result.clusters.length} cluster{result.clusters.length !== 1 ? 's' : ''} from {sourceCountsSummary(result.article_count, result.source_counts)}
              </p>
              {result.clusters.map((cluster, i) => (
                <ClusterCard
                  key={i}
                  cluster={cluster}
                  onAddCluster={onAddToRevision}
                  onAddUrl={onAddToRevision}
                />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// formatLocalDatetime moved to shared/dateUtils.ts

// Weighted character count matching X/Twitter's t.co rules
// Matches Ruby XThread.weighted_char_count (app/models/x_thread.rb)
const EMOJI_RE = /\p{Emoji_Presentation}|\p{Emoji}\uFE0F/u;

export function weightedCharCount(text: string): number {
  // Replace URLs with 23-char placeholder
  const normalized = text.replace(/https?:\/\/\S+/g, 'x'.repeat(23));
  let count = 0;
  for (const char of normalized) {
    count += EMOJI_RE.test(char) ? 2 : 1;
  }
  return count;
}

interface PostToXModalProps {
  threadId: number;
  initialText: string;
  articleUrl: string;
  csrfToken: string;
  orgAccountLabel: string;
  hasOrgThread: boolean;
  eligiblePosters: EligiblePoster[];
  onClose: () => void;
  onSuccess: (orgCrossPostError?: string) => void;
}

function PostToXModal({ threadId, initialText, articleUrl, csrfToken, orgAccountLabel, hasOrgThread, eligiblePosters, onClose, onSuccess }: PostToXModalProps) {
  const [tweetText, setTweetText] = useState(initialText);
  const [scheduledAt, setScheduledAt] = useState('');
  const [alsoPostToOrg, setAlsoPostToOrg] = useState(false);
  const [selectedPosterId, setSelectedPosterId] = useState<number | null>(eligiblePosters.length > 0 ? eligiblePosters[0].id : null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-resize textarea to fit content
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, [tweetText]);

  // Full tweet = text + \n\n + URL (URL counts as 23 chars)
  const fullTweet = `${tweetText}\n\n${articleUrl}`;
  const charCount = weightedCharCount(fullTweet);
  const isOverLimit = charCount > 280;

  const charColor = charCount > 260 ? 'text-red-400' : charCount > 220 ? 'text-amber-400' : 'text-green-400';

  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) onClose();
  }, [onClose]);

  const saveTweetsAndAct = useCallback(async (action: 'post_now' | 'schedule') => {
    setActionLoading(action);
    setActionError(null);

    try {
      // First: update the tweet text on the XThread
      const updateRes = await fetch(`/admin/x_threads/${threadId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
        body: JSON.stringify({ x_thread: { tweets: [{ position: 0, text: fullTweet }] } }),
      });
      if (!updateRes.ok) throw new Error('Failed to save tweet text');

      // Then: post now or schedule
      let orgCrossPostError: string | undefined;
      if (action === 'post_now') {
        const res = await fetch(`/admin/x_threads/${threadId}/post_now`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
          body: JSON.stringify({ also_post_to_org: alsoPostToOrg, post_as_user_id: selectedPosterId }),
        });
        if (!res.ok) throw new Error('Failed to post');
        const data = await res.json().catch(() => ({}));
        orgCrossPostError = data.org_cross_post_error;
      } else {
        if (!scheduledAt) throw new Error('Pick a date and time first');
        const res = await fetch(`/admin/x_threads/${threadId}/schedule`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
          body: JSON.stringify({ scheduled_at: localDatetimeToISO(scheduledAt), post_as_user_id: selectedPosterId }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || 'Failed to schedule');
        }
      }

      onSuccess(orgCrossPostError);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setActionLoading(null);
    }
  }, [threadId, fullTweet, scheduledAt, alsoPostToOrg, selectedPosterId, csrfToken, onSuccess]);

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4"
      onClick={handleBackdropClick}
    >
      <div
        className="bg-earth-dark text-white rounded-lg shadow-2xl w-full max-w-lg"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <h3 className="text-sm font-medium opacity-90">Post to X</h3>
          <button
            onClick={onClose}
            className="text-lg leading-none px-2 py-1 rounded hover:bg-white/10 opacity-60 hover:opacity-100 transition-opacity"
          >
            &times;
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4">
          {/* Tweet text editor */}
          <div>
            <textarea
              ref={textareaRef}
              value={tweetText}
              onChange={(e) => setTweetText(e.target.value)}
              className="w-full text-sm p-3 rounded bg-white/10 border border-white/20 text-white placeholder-white/40 resize-none focus:outline-none focus:border-white/40 transition-colors overflow-hidden"
              rows={2}
              placeholder="Write your tweet..."
            />
            <div className={`text-xs font-mono mt-1 ${charColor}`}>
              {charCount}/280
            </div>
          </div>

          {/* Article URL (always included) */}
          <div className="text-xs text-blue-300/70">
            <span className="opacity-60">Link included:</span>{' '}
            {articleUrl.replace('https://', '')}
            <span className="opacity-40 ml-2">· 23 chars</span>
          </div>

          {/* Schedule picker */}
          <div className="border-t border-white/10 pt-4">
            <label className="text-xs opacity-60 block mb-2">Schedule for (optional)</label>
            <div className="flex flex-wrap gap-2 mb-2">
              {[
                { label: 'In 1hr', offset: () => new Date(Date.now() + 1 * 60 * 60 * 1000) },
                { label: 'In 3hrs', offset: () => new Date(Date.now() + 3 * 60 * 60 * 1000) },
                { label: 'Tomorrow 9 AM', offset: () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; } },
                { label: 'Tomorrow 6 PM', offset: () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0); return d; } },
              ].map(({ label, offset }) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => setScheduledAt(formatLocalDatetime(offset()))}
                  className="text-xs px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white/80 hover:text-white transition-colors"
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => setScheduledAt(e.target.value)}
              className="text-sm px-3 py-2 rounded bg-white/10 border border-white/20 text-white w-full focus:outline-none focus:border-white/40 transition-colors"
              min={formatLocalDatetime(new Date())}
            />
          </div>

          {/* Post as selector — shown when multiple admins have X connections */}
          {eligiblePosters.length >= 1 && (
            <div>
              <label className="text-xs opacity-60 block mb-1.5">Post as</label>
              <select
                value={selectedPosterId ?? ''}
                onChange={(e) => setSelectedPosterId(e.target.value ? parseInt(e.target.value, 10) : null)}
                className="text-sm px-3 py-2 rounded bg-white/10 border border-white/20 text-white w-full focus:outline-none focus:border-white/40 transition-colors"
                disabled={!!actionLoading}
              >
                {eligiblePosters.map(p => (
                  <option key={p.id} value={p.id}>@{p.username} ({p.name})</option>
                ))}
              </select>
            </div>
          )}

          {/* Org posting checkbox — only shown when no org thread exists yet */}
          {!hasOrgThread && (
            <label className="flex items-center gap-2 text-xs opacity-80 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={alsoPostToOrg}
                onChange={(e) => setAlsoPostToOrg(e.target.checked)}
                className="rounded"
                disabled={!!actionLoading}
              />
              Also post to {orgAccountLabel}
            </label>
          )}

          {/* Error */}
          {actionError && (
            <div className="text-xs text-red-400">{actionError}</div>
          )}

          {/* Single dynamic action button — routes based on scheduledAt */}
          <div className="flex items-center gap-3 pt-1">
            <ActionButton
              onClick={() => saveTweetsAndAct(scheduledAt ? 'schedule' : 'post_now')}
              loading={!!actionLoading}
              loadingText={scheduledAt ? 'Scheduling...' : 'Posting...'}
              className={`px-4 py-2 font-medium rounded transition-colors text-sm ${scheduledAt ? 'bg-white/20 hover:bg-white/30' : 'bg-bridge hover:bg-bridge-dark'}`}
              disabled={isOverLimit || !!actionLoading}
            >
              {scheduledAt ? `Schedule for ${formatScheduleLabel(scheduledAt)}` : 'Post Now'}
            </ActionButton>
          </div>
        </div>
      </div>
    </div>
  );
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function timeUntil(dateStr: string): string {
  const diff = new Date(dateStr).getTime() - Date.now();
  if (diff <= 0) return 'now';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remainMins = mins % 60;
  if (hrs < 24) return remainMins > 0 ? `in ${hrs}h ${remainMins}m` : `in ${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `in ${days}d`;
}

interface XThreadStatusSectionProps {
  post: Post;
  loading: string | null;
  isGenerating: boolean;
  csrfToken: string;
  onQuickCompose: () => void;
  onDesignThread: () => void;
}

// Multi-thread display: each post can have multiple XThreads (personal + org).
// We show a status row per thread. A single polling interval watches for
// posting/generating completion and reloads the page when done.
function XThreadStatusSection({ post, loading, isGenerating, csrfToken, onQuickCompose, onDesignThread }: XThreadStatusSectionProps) {
  const threads = post.x_threads || [];
  const [actionLoadingId, setActionLoadingId] = useState<number | null>(null);

  const handleRegenerate = useCallback(async (xt: XThreadSummary) => {
    if (!xt.regenerate_url) return;
    setActionLoadingId(xt.id);
    try {
      await fetch(xt.regenerate_url, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      window.location.reload();
    } catch {
      setActionLoadingId(null);
    }
  }, [csrfToken]);

  const handleRetry = useCallback(async (xt: XThreadSummary) => {
    if (!xt.retry_url) return;
    setActionLoadingId(xt.id);
    try {
      await fetch(xt.retry_url, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      window.location.reload();
    } catch {
      setActionLoadingId(null);
    }
  }, [csrfToken]);

  // Poll for posting/generating status — single interval, reload on any change
  const needsPolling = threads.some(t => t.status === 'posting' || t.generation_status === 'generating');
  useEffect(() => {
    if (!needsPolling) return;
    const pollThread = threads.find(t => t.status === 'posting' || t.generation_status === 'generating');
    if (!pollThread) return;

    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/admin/x_threads/${pollThread.id}/generation_status.json`, {
          headers: { 'Accept': 'application/json' },
        });
        const data = await res.json();
        if (data.thread.status !== 'posting' && data.thread.generation_status !== 'generating') {
          window.location.reload();
        }
      } catch { /* retry next tick */ }
    }, 3000);

    return () => clearInterval(interval);
  }, [needsPolling, threads]);

  // No threads yet — show create buttons
  if (threads.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {post.quick_compose_url && (
          <ActionButton onClick={onQuickCompose} loading={loading === 'quick_compose'} loadingText="Composing..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-sky-700 hover:bg-sky-800 rounded transition-colors" disabled={isGenerating}>Post to X</ActionButton>
        )}
        <ActionButton onClick={onDesignThread} loading={loading === 'design_thread'} loadingText="Creating..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-blue-600 hover:bg-blue-700 rounded transition-colors" disabled={isGenerating}>Design X Thread</ActionButton>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {threads.map((xt) => {
        const isActionLoading = actionLoadingId === xt.id;
        const accountLabel = xt.target_account_username || (xt.target_account === 'org' ? (post.org_account_label || 'Org') : null);

        return (
          <div key={xt.id}>
            {/* Staleness warning */}
            {xt.stale && (
              <div className="flex items-center gap-1.5 text-xs text-amber-400 mb-1">
                <span>Thread may be outdated</span>
                <button
                  onClick={() => handleRegenerate(xt)}
                  disabled={isActionLoading}
                  className="underline hover:no-underline opacity-80 hover:opacity-100"
                >
                  {isActionLoading ? 'Regenerating...' : 'Regenerate'}
                </button>
              </div>
            )}

            {/* Thread generating */}
            {xt.generation_status === 'generating' ? (
              <div className="flex items-center gap-2 text-xs">
                <Spinner className="h-3 w-3" />
                <span className="opacity-70">Generating thread{accountLabel ? ` for ${accountLabel}` : ''}...</span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {/* Status badge */}
                {xt.status === 'draft' && (
                  <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/15 rounded">
                    Draft ({xt.tweet_count || 0} tweets)
                  </span>
                )}
                {xt.status === 'scheduled' && xt.scheduled_at && (
                  <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-blue-600/40 rounded">
                    Scheduled {timeUntil(xt.scheduled_at)}
                  </span>
                )}
                {xt.status === 'posting' && (
                  <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-amber-600/40 rounded">
                    <Spinner className="h-3 w-3" /> Posting...
                  </span>
                )}
                {xt.status === 'posted' && xt.thread_url && (
                  <a
                    href={xt.thread_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-green-600/30 hover:bg-green-600/40 rounded transition-colors"
                  >
                    Posted {xt.posted_at ? timeAgo(xt.posted_at) : ''} ↗
                  </a>
                )}
                {xt.status === 'failed' && (
                  <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-red-600/30 rounded" title={xt.last_error || ''}>
                    Failed
                  </span>
                )}

                {/* Thread editor link */}
                <a href={post.designer_url || xt.url} className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/15 hover:bg-white/25 rounded transition-colors">
                  Open Thread
                  {accountLabel && <span className="opacity-60 ml-0.5">{accountLabel}</span>}
                </a>

                {/* Retry (for failed threads) */}
                {xt.status === 'failed' && xt.retry_url && (
                  <button
                    onClick={() => handleRetry(xt)}
                    disabled={isActionLoading}
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-amber-600 hover:bg-amber-700 rounded transition-colors"
                  >
                    {isActionLoading ? <><Spinner className="h-3 w-3" /> Retrying...</> : 'Retry'}
                  </button>
                )}

                {/* Regenerate (for draft/failed, non-stale) */}
                {!xt.stale && (xt.status === 'draft' || xt.status === 'failed') && (
                  <button
                    onClick={() => handleRegenerate(xt)}
                    disabled={isActionLoading}
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/10 hover:bg-white/20 rounded transition-colors"
                  >
                    {isActionLoading ? <><Spinner className="h-3 w-3" /> Regenerating...</> : 'Regenerate'}
                  </button>
                )}

                {/* Quick compose — always available on first thread when quick_compose_url exists */}
                {xt === threads[0] && post.quick_compose_url && (
                  <ActionButton onClick={onQuickCompose} loading={loading === 'quick_compose'} loadingText="Composing..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-sky-700 hover:bg-sky-800 rounded transition-colors" disabled={isGenerating}>Post to X</ActionButton>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function QualityColumn({ post, onAddToRevision }: { post: Post; onAddToRevision: (text: string) => void }) {
  return (
    <div>
      <div className="text-[10px] tracking-widest uppercase opacity-40 font-mono mb-2">Post Quality</div>

      {post.generation_meta?.confidence && (
        <div className={`h-0.5 rounded-full mb-2 ${
          post.generation_meta.confidence === 'high' ? 'bg-green-500' :
          post.generation_meta.confidence === 'medium' ? 'bg-yellow-500' : 'bg-red-500'
        }`} data-testid="confidence-bar" />
      )}

      {post.generation_meta ? (
        <div className="text-xs leading-relaxed space-y-1.5" data-testid="quality-column">
          {post.generation_meta.confidence && (
            <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-semibold ${
              post.generation_meta.confidence === 'high' ? 'text-green-400' :
              post.generation_meta.confidence === 'medium' ? 'text-yellow-400' : 'text-red-400'
            }`}>
              {post.generation_meta.confidence.toUpperCase()}
            </span>
          )}
          {post.generation_meta.confidence_reason && (
            <div className="opacity-80">{post.generation_meta.confidence_reason}</div>
          )}
          {Array.isArray(post.generation_meta.missing_info) && post.generation_meta.missing_info.length > 0 && (
            <div className="space-y-0.5">
              {post.generation_meta.missing_info.map((item, i) => (
                <button
                  key={`missing-${i}`}
                  onClick={() => onAddToRevision(`Address missing info: ${item}`)}
                  className="block w-full text-left text-yellow-400 hover:text-yellow-300 cursor-pointer"
                  title="Click to add revision instruction"
                  data-testid="quality-missing-item"
                >
                  ⚠ {item}
                </button>
              ))}
            </div>
          )}
          {Array.isArray(post.generation_meta.confusion) && post.generation_meta.confusion.length > 0 && (
            <div className="space-y-0.5">
              {post.generation_meta.confusion.map((item, i) => (
                <button
                  key={`unclear-${i}`}
                  onClick={() => onAddToRevision(`Clarify: ${item}`)}
                  className="block w-full text-left text-orange-400 hover:text-orange-300 cursor-pointer"
                  title="Click to add revision instruction"
                  data-testid="quality-unclear-item"
                >
                  ? {item}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="text-xs opacity-40">No quality data</p>
      )}

      {post.linked_bundles && post.linked_bundles.length > 0 && (
        <div className="mt-2 text-xs opacity-80">
          <strong>Linked:</strong>{' '}
          {post.linked_bundles.map((bundle, i) => (
            <span key={bundle.id}>
              {i > 0 && ', '}
              {bundle.post_edit_url ? (
                <a href={bundle.post_edit_url} className="text-blue-300 hover:text-blue-200">
                  {bundle.post_title || `Bundle #${bundle.id}`}
                </a>
              ) : `Bundle #${bundle.id}`}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

type LayoutMode = 'full' | 'compact' | 'mobile';

function useContainerWidth(ref: React.RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return width;
}

function AdminBar({ post: initialPost, context, csrfToken, writerChatMode = false }: AdminBarProps) {
  const [post, setPost] = useState(initialPost);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revisionInstructions, setRevisionInstructions] = useState(initialPost.user_prompt || '');
  const [tier, setTier] = useState<Tier>(
    (initialPost.versions_count ?? 0) >= 1 ? 'mega' : 'lfg_mega'
  );
  const [skipDiscovery, setSkipDiscovery] = useState(false);
  const [voiceId, setVoiceId] = useState<number | null>(initialPost.writing_voice_id ?? null);
  const [contextId, setContextId] = useState<number | null>(initialPost.writing_context_id ?? null);
  const [showDebugTools, setShowDebugTools] = useState(false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const voiceSettingsRef = useRef<HTMLDivElement>(null);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [stepInfo, setStepInfo] = useState<StepInfo | null>(null);
  const [startMs, setStartMs] = useState<number>(
    post.generation_started_at ? Date.parse(post.generation_started_at) : Date.now()
  );
  const pollingRef = useRef<number | null>(null);
  const revisionRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const containerWidth = useContainerWidth(containerRef);

  const layoutMode: LayoutMode = containerWidth === 0 ? 'full'
    : containerWidth >= 900 ? 'full'
    : containerWidth >= 500 ? 'compact'
    : 'mobile';

  // Post to X modal state
  const [postToXModal, setPostToXModal] = useState<{ threadId: number; tweetText: string; eligiblePosters: EligiblePoster[] } | null>(null);

  // Auto-resize revision textarea
  useEffect(() => {
    const el = revisionRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    }
  }, [revisionInstructions]);

  // Voice settings popover click-outside
  useEffect(() => {
    if (!showVoiceSettings) return;
    const handler = (e: MouseEvent) => {
      if (voiceSettingsRef.current && !voiceSettingsRef.current.contains(e.target as Node)) {
        setShowVoiceSettings(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showVoiceSettings]);

  const isGenerating = post.generation_status !== null && PROCESSING_STATUSES.includes(post.generation_status);
  // Show step progress bar for all generating flows (server provides step info)
  const isShowingStepProgress = isGenerating;

  // Auto-collapse debug tools when generation starts
  useEffect(() => {
    if (isGenerating) setShowDebugTools(false);
  }, [isGenerating]);

  // Polling for generation status
  useEffect(() => {
    if (!isGenerating) {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
      setElapsedTime(0);
      return;
    }

    const poll = async () => {
      try {
        const response = await fetch(`/admin/posts/${post.id}/generation_status`, {
          headers: { 'Accept': 'application/json' },
        });
        const data = await response.json();

        // Update step info from enriched response
        if (data.step) {
          setStepInfo(data.step);
        }

        // Merge fact_check_summary if present (arrives during/after generation)
        if (data.fact_check_summary !== undefined) {
          setPost(prev => ({ ...prev, fact_check_summary: data.fact_check_summary }));
        }

        // Timer reset: when async_job_started_at changes (Part A → Part B transition)
        if (data.async_job_started_at) {
          const serverStartMs = Date.parse(data.async_job_started_at);
          setStartMs(prev => prev !== serverStartMs ? serverStartMs : prev);
        }

        if (!PROCESSING_STATUSES.includes(data.status)) {
          // Don't redirect if this is a chain and Part B hasn't started yet
          // (brief "generated" state between Part A completing and Part B starting)
          const isChainInProgress = data.async_job_type?.startsWith('lfg_mega');
          if (isChainInProgress) return;

          // Generation complete - redirect or reload based on context
          if (post.outline_only) {
            // Outline-only: stay on edit page, reload to show outline tab
            window.location.reload();
          } else if (context === 'edit') {
            window.location.href = post.view_url;
          } else {
            window.location.reload();
          }
        }
      } catch (err) {
        console.error('Polling error:', err);
      }
    };

    // Start polling
    pollingRef.current = window.setInterval(poll, 2000);

    // Update elapsed time every second
    const timeInterval = setInterval(() => {
      setElapsedTime(Math.floor((Date.now() - startMs) / 1000));
    }, 1000);

    return () => {
      if (pollingRef.current) clearInterval(pollingRef.current);
      clearInterval(timeInterval);
    };
  }, [isGenerating, post.id, startMs, csrfToken]);

  const performAction = useCallback(async (action: string, method: string = 'PATCH', body?: Record<string, unknown>) => {
    setLoading(action);
    setError(null);

    try {
      const response = await fetch(`/admin/posts/${post.id}/${action}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });

      if (!response.ok) {
        throw new Error(`Action failed: ${response.statusText}`);
      }

      const data = await response.json();

      if (data.redirect) {
        window.location.href = data.redirect;
      } else if (data.post) {
        setPost(prev => ({ ...prev, ...data.post }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken]);

  const buildGenerationBody = useCallback(() => ({
    user_prompt: revisionInstructions,
    tier,
    skip_discovery: skipDiscovery,
    voice_id: voiceId,
    context_id: contextId,
  }), [revisionInstructions, tier, skipDiscovery, voiceId, contextId]);

  const confirmOverwrite = useCallback((defaultMsg: string): boolean => {
    const bodyEl = document.querySelector('#post-body-textarea, [name="post[structured_content][body]"]') as HTMLTextAreaElement | null;
    const hasContent = (bodyEl?.value?.trim()?.length ?? 0) > 0;

    const msg = hasContent
      ? 'This will OVERWRITE your current post content (title, body, etc.) with a new AI generation. This cannot be undone.\n\nProceed?'
      : defaultMsg;
    return window.confirm(msg);
  }, []);

  const handleRegenerate = useCallback(async () => {
    if (!confirmOverwrite('Regenerate post content with AI? URLs preserved.')) return;

    setLoading('regenerate');
    setError(null);

    try {
      const response = await fetch(`/admin/posts/${post.id}/regenerate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify(buildGenerationBody()),
      });

      if (!response.ok) throw new Error('Regenerate failed');

      const data = await response.json();
      if (data.post) {
        setPost(prev => ({ ...prev, ...data.post }));
        if (data.post.writing_voice_id !== undefined) setVoiceId(data.post.writing_voice_id);
        if (data.post.writing_context_id !== undefined) setContextId(data.post.writing_context_id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Regenerate failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, buildGenerationBody, confirmOverwrite]);

  const handleReingest = useCallback(async () => {
    if (!confirmOverwrite('Re-download all source content and regenerate? Full refresh.')) return;

    setLoading('reingest');
    setError(null);

    try {
      const response = await fetch(`/admin/posts/${post.id}/reingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify(buildGenerationBody()),
      });

      if (!response.ok) throw new Error('Reingest failed');

      const data = await response.json();
      if (data.post) {
        setPost(prev => ({ ...prev, ...data.post }));
        if (data.post.writing_voice_id !== undefined) setVoiceId(data.post.writing_voice_id);
        if (data.post.writing_context_id !== undefined) setContextId(data.post.writing_context_id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reingest failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, buildGenerationBody, confirmOverwrite]);

  const handleDesignThread = useCallback(() => {
    // Navigate to the thread designer — it handles thread creation via its sidebar
    const baseUrl = post.designer_url || `/admin/x_threads/designer?post_id=${post.id}`;
    const separator = baseUrl.includes('?') ? '&' : '?';
    const url = voiceId ? `${baseUrl}${separator}writing_voice_id=${voiceId}` : baseUrl;
    window.location.href = url;
  }, [post.id, post.designer_url, voiceId]);

  const handleQuickCompose = useCallback(async () => {
    if (!post.quick_compose_url) return;
    setLoading('quick_compose');
    setError(null);

    try {
      const response = await fetch(post.quick_compose_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ post_id: post.id, writing_voice_id: voiceId }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to compose tweet');
      }

      const data = await response.json();
      if (data.thread?.id) {
        // Extract just the text portion (before the article URL)
        const fullText = data.thread.tweets?.[0]?.text || '';
        // Split off the article URL that was appended
        const urlPattern = /\n\nhttps?:\/\/\S+$/;
        const tweetText = fullText.replace(urlPattern, '');
        setPostToXModal({ threadId: data.thread.id, tweetText, eligiblePosters: data.eligible_posters || [] });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to compose tweet');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, post.quick_compose_url, csrfToken]);

  const handleGenerateFactCheck = useCallback(async () => {
    setLoading('fact_check');
    setError(null);

    try {
      const response = await fetch(`/admin/posts/${post.id}/generate_fact_check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
      });

      if (!response.ok) throw new Error('Failed to start fact-check');

      const data = await response.json();
      if (data.post) {
        setPost(prev => ({ ...prev, ...data.post }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start fact-check');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken]);

  const handleApprove = useCallback(() => {
    const fc = post.fact_check_summary;
    if (fc && fc.status === 'pending_review') {
      const total = (fc.actionable || 0) + (fc.advisory || 0);
      const red = fc.red || 0;
      const yellow = fc.yellow || 0;
      const detail = red > 0 ? ` (${red} red, ${yellow} yellow)` : yellow > 0 ? ` (${yellow} yellow)` : '';
      const msg = `This post has ${total} unreviewed fact-check issue(s)${detail}.\n\nApprove anyway?`;
      if (!window.confirm(msg)) return;
    }
    performAction('approve');
  }, [post.fact_check_summary, performAction]);

  // Copy Review Link
  // iOS Safari revokes user activation after any await, so
  // navigator.clipboard.writeText() fails when called after fetch().
  // Fix: create a ClipboardItem synchronously (preserves activation)
  // with a Promise that resolves to the fetched URL.
  const [reviewLinkCopied, setReviewLinkCopied] = useState(false);
  const handleCopyReviewLink = useCallback(() => {
    if (!post.review_link_url) return;
    setLoading('review_link');

    const urlPromise = fetch(post.review_link_url, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'X-CSRF-Token': csrfToken },
    })
      .then(r => { if (!r.ok) throw new Error('Failed'); return r.json(); })
      .then(data => {
        if (!data.url) throw new Error('No URL');
        return data.url;
      });

    // ClipboardItem with a Promise blob — created synchronously in the
    // user gesture so Safari keeps the activation token alive.
    // Wrapped in try/catch because ClipboardItem with Promise blobs
    // throws synchronously in browsers that don't support it.
    let clipboardWrite: Promise<void>;
    try {
      clipboardWrite = navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': urlPromise.then(url => new Blob([url], { type: 'text/plain' })),
        }),
      ]).then(() => urlPromise).then(() => {
        setReviewLinkCopied(true);
        setTimeout(() => setReviewLinkCopied(false), 3000);
      });
    } catch {
      // Browser doesn't support ClipboardItem with Promises — fall through
      clipboardWrite = Promise.reject();
    }

    clipboardWrite.catch(() => {
      // Fallback: writeText after fetch resolves (works on Chrome/Firefox)
      return urlPromise.then(url => navigator.clipboard.writeText(url)).then(() => {
        setReviewLinkCopied(true);
        setTimeout(() => setReviewLinkCopied(false), 3000);
      });
    }).catch((err) => {
      const isFetchError = err?.message === 'No URL' || err?.message === 'Failed';
      setError(isFetchError ? 'Failed to generate review link' : 'Failed to copy review link');
    }).finally(() => setLoading(null));
  }, [post.review_link_url, csrfToken]);

  // Bookmark note editing state
  const [bookmarkNoteOpen, setBookmarkNoteOpen] = useState(false);
  const [noteBody, setNoteBody] = useState(post.bookmark?.body || '');
  const [notePriority, setNotePriority] = useState<number | ''>(post.bookmark?.priority || '');
  const [noteFolderId, setNoteFolderId] = useState<number | ''>(post.bookmark?.bookmark_folder_id || '');
  const [noteSaving, setNoteSaving] = useState(false);
  const [showNewFolderForm, setShowNewFolderForm] = useState(false);
  const [localFolders, setLocalFolders] = useState(post.bookmark_folders || []);

  // Sync note state when bookmark data changes (e.g. after toggle)
  useEffect(() => {
    setNoteBody(post.bookmark?.body || '');
    setNotePriority(post.bookmark?.priority || '');
    setNoteFolderId(post.bookmark?.bookmark_folder_id || '');
  }, [post.bookmark?.body, post.bookmark?.priority, post.bookmark?.bookmark_folder_id]);

  const saveBookmarkNote = useCallback(async () => {
    setNoteSaving(true);
    try {
      await performAction('update_bookmark', 'PATCH', {
        body: noteBody || null,
        priority: notePriority || null,
        bookmark_folder_id: noteFolderId || null,
      });
    } finally {
      setNoteSaving(false);
    }
  }, [performAction, noteBody, notePriority, noteFolderId]);

  // Collapse/expand flyout — persisted in localStorage
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem('adminbar-expanded') === '1'; } catch { return false; }
  });
  const toggleExpanded = useCallback(() => {
    setExpanded(prev => {
      const next = !prev;
      try { localStorage.setItem('adminbar-expanded', next ? '1' : '0'); } catch { /* noop */ }
      return next;
    });
  }, []);

  // Mobile tab state
  const [activeTab, setActiveTab] = useState<'actions' | 'quality' | 'revise'>('actions');

  // De-duplicating add-to-revision callback (used by QualityColumn + SourceFinder)
  const handleAddToRevision = useCallback((text: string) => {
    setRevisionInstructions(prev => {
      const lines = prev ? prev.split('\n') : [];
      if (lines.some(l => l.trim() === text.trim())) return prev;
      return prev ? `${prev}\n${text}` : text;
    });
  }, []);

  const btnNav = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-white/20 hover:bg-white/30 rounded transition-colors";
  const btnNavSm = "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-white/15 hover:bg-white/25 rounded transition-colors";
  const btnGreen = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-green-600 hover:bg-green-700 rounded transition-colors";
  const btnRed = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-red-600 hover:bg-red-700 rounded transition-colors";
  const btnOrange = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-orange-600 hover:bg-orange-700 rounded transition-colors";
  const btnGreenSm = "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-green-600 hover:bg-green-700 rounded transition-colors";
  const btnRedSm = "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-red-600 hover:bg-red-700 rounded transition-colors";
  const btnOrangeSm = "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-orange-600 hover:bg-orange-700 rounded transition-colors";

  return (
    <div ref={containerRef} data-layout-mode={layoutMode} className={`bg-earth-dark text-white ${expanded ? 'p-4' : 'px-3 py-1'}`}>
      {/* Collapsed bar — always visible */}
      <div
        className={`flex items-center justify-between gap-2 ${!expanded ? 'cursor-pointer' : ''}`}
        onClick={!expanded ? toggleExpanded : undefined}
        data-testid="adminbar-header"
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            onClick={(e) => {
              e.stopPropagation();
              if (post.my_bookmark) {
                if (!expanded) { toggleExpanded(); }
                setBookmarkNoteOpen(!bookmarkNoteOpen);
              } else {
                performAction('bookmark', 'POST').then(() => {
                  if (!expanded) { toggleExpanded(); }
                  setBookmarkNoteOpen(true);
                });
              }
            }}
            className={`inline-flex items-center justify-center w-5 h-5 rounded transition-colors flex-shrink-0 ${
              post.my_bookmark ? 'text-amber-400 hover:text-amber-300' : 'text-white/40 hover:text-white/60'
            }`}
            title={post.my_bookmark ? 'Edit bookmark note' : 'Bookmark this post'}
            disabled={loading === 'bookmark' || loading === 'unbookmark'}
          >
            {loading === 'bookmark' || loading === 'unbookmark' ? (
              <Spinner className="h-3 w-3" />
            ) : (
              <svg className="h-3.5 w-3.5" fill={post.my_bookmark ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
              </svg>
            )}
          </button>

          {/* Collapsed: action buttons + plain-text status */}
          {!expanded && !isGenerating && (
            <div className="flex items-center gap-1.5 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
              {context === 'edit' ? (
                <a href={post.view_url} target="_blank" rel="noopener noreferrer" className={btnNavSm}>View {post.status === 'draft' ? 'Draft' : 'Post'}</a>
              ) : (
                <a href={post.edit_url} className={btnNavSm}>Edit</a>
              )}
              {post.versions_url && <a href={post.versions_url} className={btnNavSm}>Versions{post.versions_count != null ? ` (${post.versions_count})` : ''}</a>}
              {post.status === 'draft' && (
                <>
                  <ActionButton onClick={handleApprove} loading={loading === 'approve'} loadingText="Publishing..." className={btnGreenSm}>Approve</ActionButton>
                  <ActionButton onClick={() => performAction('reject')} loading={loading === 'reject'} loadingText="Rejecting..." className={btnRedSm} confirm="Reject this post?">Reject</ActionButton>
                </>
              )}
              {post.status === 'published' && (
                <>
                  <ActionButton onClick={() => performAction('hide')} loading={loading === 'hide'} loadingText="Hiding..." className={btnOrangeSm}>Hide</ActionButton>
                  <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="Archiving..." className={btnRedSm} confirm="Archive this post?">Archive</ActionButton>
                </>
              )}
              {post.status === 'hidden' && (
                <>
                  <ActionButton onClick={() => performAction('unhide')} loading={loading === 'unhide'} loadingText="Unhiding..." className={btnGreenSm}>Unhide</ActionButton>
                  <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="Archiving..." className={btnRedSm} confirm="Archive this post?">Archive</ActionButton>
                </>
              )}
              {post.status === 'rejected' && (
                <ActionButton onClick={() => performAction('unreject')} loading={loading === 'unreject'} loadingText="Moving to drafts..." className={btnNavSm}>Unreject</ActionButton>
              )}
              {writerChatMode && post.generated_at && (
                <a href={`/admin/posts/${post.id}/writer_chat`} className={btnNavSm}>Writer Chat</a>
              )}
            </div>
          )}

          {/* Divider between actions and status */}
          {!expanded && !isGenerating && (
            <span className="text-white/20 flex-shrink-0">|</span>
          )}

          {/* Status markers as plain text */}
          <StatusBadge status={post.status} plain={!expanded} />
          {isShowingStepProgress ? (
            <StepProgress step={stepInfo} elapsedTime={elapsedTime} />
          ) : (
            <>
              <GenerationStatusBadge status={post.generation_status} plain={!expanded} />
              <TierBadge tier={post.generation_tier} plain={!expanded} />
            </>
          )}
          {!expanded && post.content_bundle && (
            <span className="text-xs opacity-50 truncate">
              &middot; Bundle #{post.content_bundle.id} &middot; {post.content_bundle.item_count} items
              {post.merge_info?.merged_into_post && ' · merged →'}
              {post.merge_info?.absorbed_posts && post.merge_info.absorbed_posts.length > 0 && ` · absorbed ${post.merge_info.absorbed_posts.length}`}
            </span>
          )}
          {!expanded && error && (
            <span className="text-xs text-red-400 truncate">{error}</span>
          )}
        </div>
        <button
          onClick={(e) => { e.stopPropagation(); toggleExpanded(); }}
          className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-bridge hover:bg-bridge-dark text-white rounded transition-colors flex-shrink-0"
          data-testid="adminbar-toggle"
        >
          {expanded ? '\u25B2 Collapse' : '\u25BC Expand'}
        </button>
      </div>

      {/* Failed generation banner — visible when status is "failed" */}
      {post.generation_status === 'failed' && (
        <div className="mt-2 px-3 py-2 rounded bg-red-900/50 border border-red-500/30 flex items-center gap-2" data-testid="generation-failed-banner">
          <span className="text-xs text-red-300">Generation timed out or failed. Click Regenerate to retry.</span>
        </div>
      )}

      {/* Expanded content — layout adapts to container width */}
      {expanded && (
        <>
        {/* Mobile tab bar — shown only in mobile layout mode */}
        {layoutMode === 'mobile' && (
          <div className="flex gap-1 mt-2" data-testid="mobile-tab-bar">
            {(writerChatMode ? ['actions', 'quality'] as const : ['actions', 'quality', 'revise'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`flex-1 px-2 py-1 text-xs font-medium rounded transition-colors ${
                  activeTab === tab ? 'bg-white/20 text-white' : 'text-white/50 hover:text-white/70'
                }`}
                data-testid={`tab-${tab}`}
              >
                {tab === 'actions' ? 'Actions' : tab === 'quality' ? 'Quality' : 'Revise'}
              </button>
            ))}
          </div>
        )}

        {/* Column layout: 3-col (full), 2-col (compact), stacked (mobile) */}
        <div className={`mt-2 ${
          layoutMode === 'full'
            ? writerChatMode
              ? 'grid grid-cols-[1fr_1fr] divide-x divide-white/10'
              : 'grid grid-cols-[1fr_1fr_2fr] divide-x divide-white/10'
            : layoutMode === 'compact'
            ? 'grid grid-cols-2 divide-x divide-white/10'
            : ''
        }`}>

          {/* LEFT: Actions (+ Quality merged in compact mode) */}
          <div className={`${layoutMode !== 'mobile' ? 'pr-4' : ''} space-y-2 ${layoutMode === 'mobile' && activeTab !== 'actions' ? 'hidden' : ''}`}>
            {layoutMode !== 'mobile' && <div className="text-[10px] tracking-widest uppercase opacity-40 font-mono mb-2">Actions</div>}
            {error && <span className="text-xs text-red-400">{error}</span>}

            {isGenerating ? null : (
              <>
                {/* Navigation + status actions */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {context === 'edit' ? (
                    <a href={post.view_url} target="_blank" rel="noopener noreferrer" className={btnNav}>
                      View {post.status === 'draft' ? 'Draft' : 'Post'}
                    </a>
                  ) : (
                    <a href={post.edit_url} className={btnNav}>Edit</a>
                  )}
                  <a href={post.versions_url} className={btnNav}>Versions ({post.versions_count ?? 0})</a>
                  {post.fact_check_summary && post.fact_check_url && (
                    <a href={post.fact_check_url} className={btnNav}>
                      Fact Check
                      {((post.fact_check_summary.red ?? 0) > 0 || (post.fact_check_summary.yellow ?? 0) > 0) && (
                        <span className="ml-1 text-xs opacity-80">
                          ({(post.fact_check_summary.red ?? 0) > 0 && <span className="text-red-300">{post.fact_check_summary.red}R</span>}
                          {(post.fact_check_summary.red ?? 0) > 0 && (post.fact_check_summary.yellow ?? 0) > 0 && ' '}
                          {(post.fact_check_summary.yellow ?? 0) > 0 && <span className="text-amber-300">{post.fact_check_summary.yellow}Y</span>})
                        </span>
                      )}
                    </a>
                  )}

                  {/* Draft actions */}
                  {post.status === 'draft' && (
                    <>
                      <ActionButton onClick={handleApprove} loading={loading === 'approve'} loadingText="Publishing..." className={btnGreen}>Approve</ActionButton>
                      <ActionButton onClick={() => performAction('reject')} loading={loading === 'reject'} loadingText="Rejecting..." className={btnRed} confirm="Reject this post?">Reject</ActionButton>
                      {post.review_link_url && (
                        <ActionButton onClick={handleCopyReviewLink} loading={loading === 'review_link'} loadingText="Generating..." className={btnNav}>
                          {reviewLinkCopied ? 'Copied!' : 'Copy Review Link'}
                          {(post.draft_comments_count ?? 0) > 0 && !reviewLinkCopied && (
                            <span className="ml-1 inline-flex items-center justify-center w-4 h-4 rounded-full bg-bridge text-[10px] font-semibold">{post.draft_comments_count}</span>
                          )}
                        </ActionButton>
                      )}
                    </>
                  )}
                  {/* Published actions */}
                  {post.status === 'published' && (
                    <>
                      <ActionButton onClick={() => performAction('hide')} loading={loading === 'hide'} loadingText="Hiding..." className={btnOrange}>Hide</ActionButton>
                      <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="Archiving..." className={btnRed} confirm="Archive this post?">Archive</ActionButton>
                    </>
                  )}
                  {/* Hidden actions */}
                  {post.status === 'hidden' && (
                    <>
                      <ActionButton onClick={() => performAction('unhide')} loading={loading === 'unhide'} loadingText="Unhiding..." className={btnGreen}>Unhide</ActionButton>
                      <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="Archiving..." className={btnRed} confirm="Archive this post?">Archive</ActionButton>
                    </>
                  )}
                  {/* Rejected actions */}
                  {post.status === 'rejected' && (
                    <ActionButton onClick={() => performAction('unreject')} loading={loading === 'unreject'} loadingText="Moving to drafts..." className={btnNav}>Unreject</ActionButton>
                  )}
                </div>

                {/* Social section */}
                {post.can_design_thread && (
                  <>
                    <div className="flex items-center gap-2 mt-2 mb-1">
                      <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Social</span>
                      <div className="flex-1 border-t border-white/10" />
                    </div>
                    <XThreadStatusSection
                      post={post}
                      loading={loading}
                      isGenerating={isGenerating}
                      csrfToken={csrfToken}
                      onQuickCompose={handleQuickCompose}
                      onDesignThread={handleDesignThread}
                    />
                  </>
                )}

                {/* Writer Chat link + settings gear — promoted when writerChatMode is on */}
                {writerChatMode && post.generated_at && (
                  <div className="flex items-center gap-2 mt-2">
                    <a href={`/admin/posts/${post.id}/writer_chat`}
                       className={`inline-flex items-center gap-2 px-3 py-1.5 text-sm font-semibold bg-bridge hover:bg-bridge-dark text-white rounded transition-colors ${isGenerating ? 'opacity-40 pointer-events-none' : ''}`}>
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                          d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                      </svg>
                      Writer Chat
                    </a>
                    {/* Voice/context settings gear */}
                    {((post.available_voices?.length ?? 0) > 0 || (post.available_contexts?.length ?? 0) > 0) && (
                      <div className="relative" ref={voiceSettingsRef}>
                        <button
                          onClick={() => setShowVoiceSettings(!showVoiceSettings)}
                          className="p-1.5 text-white/50 hover:text-white transition-colors rounded"
                          aria-label="Voice & context settings"
                          title="Voice & context settings"
                          data-testid="voice-settings-gear"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                            <circle cx="12" cy="12" r="3" strokeWidth="2" />
                          </svg>
                        </button>
                        {showVoiceSettings && (
                          <div className="absolute left-0 top-full mt-1 bg-white border border-fog-dark rounded-lg shadow-md p-3 space-y-3 w-56 z-50"
                               role="dialog" aria-label="Voice and context settings">
                            {(post.available_voices?.length ?? 0) > 0 && (
                              <div>
                                <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Voice</label>
                                <select
                                  value={voiceId ?? ''}
                                  onChange={(e) => setVoiceId(e.target.value ? Number(e.target.value) : null)}
                                  disabled={isGenerating}
                                  className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm text-earth focus:outline-none focus:ring-1 focus:ring-bridge"
                                  data-testid="voice-settings-select"
                                >
                                  <option value="">Default voice</option>
                                  {(post.available_voices || []).map(v => (
                                    <option key={v.id} value={v.id}>{v.name}{v.is_primary ? ' ★' : ''} — {v.owner_name}</option>
                                  ))}
                                </select>
                              </div>
                            )}
                            {(post.available_contexts?.length ?? 0) > 0 && (
                              <div>
                                <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Context</label>
                                <select
                                  value={contextId ?? ''}
                                  onChange={(e) => setContextId(e.target.value ? Number(e.target.value) : null)}
                                  disabled={isGenerating}
                                  className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm text-earth focus:outline-none focus:ring-1 focus:ring-bridge"
                                  data-testid="context-settings-select"
                                >
                                  <option value="">Auto (from discovery)</option>
                                  {(post.available_contexts || []).map(c => (
                                    <option key={c.id} value={c.id}>{c.name}{c.is_global ? '' : ' (custom)'}</option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Fact Check section — hidden when writerChatMode (fact-check moves to Writer Chat) */}
                {!writerChatMode && (<>
                <div className="flex items-center gap-2 mt-2 mb-1">
                  <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Fact Check</span>
                  <div className="flex-1 border-t border-white/10" />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(() => {
                    const fc = post.fact_check_summary;
                    if (!fc) {
                      return (
                        <ActionButton onClick={handleGenerateFactCheck} loading={loading === 'fact_check'} loadingText="Starting..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/20 hover:bg-white/30 border border-blue-400/50 rounded transition-colors" disabled={isGenerating}>Generate Factcheck</ActionButton>
                      );
                    }
                    if (fc.status === 'pending_review') {
                      const count = (fc.actionable || 0) + (fc.advisory || 0);
                      return (
                        <>
                          {count > 0 ? (
                            <a href={`/admin/posts/${post.id}/fact_check`} className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-amber-600 hover:bg-amber-700 rounded transition-colors">Apply Factcheck ({count})</a>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-green-600/30 rounded opacity-80 cursor-default">No Issues Found</span>
                          )}
                          <ActionButton onClick={handleGenerateFactCheck} loading={loading === 'fact_check'} loadingText="Starting..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/20 hover:bg-white/30 rounded transition-colors" disabled={isGenerating}>Regenerate</ActionButton>
                        </>
                      );
                    }
                    if (fc.status === 'reviewed') {
                      return (
                        <>
                          <span className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-green-600/30 rounded opacity-80 cursor-default">Factcheck Applied</span>
                          <ActionButton onClick={handleGenerateFactCheck} loading={loading === 'fact_check'} loadingText="Starting..." className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium bg-white/20 hover:bg-white/30 rounded transition-colors" disabled={isGenerating}>Regenerate</ActionButton>
                        </>
                      );
                    }
                    return null;
                  })()}
                </div>
              </>
            )}
            </>)}

            {/* Bundle info */}
            {post.content_bundle && (
              <div className="text-xs opacity-70 mt-2">
                <a href={post.content_bundle.url} className="text-blue-300 hover:text-blue-200 hover:underline">Bundle #{post.content_bundle.id}</a>
                {' '}&middot; {post.content_bundle.item_count} items
              </div>
            )}

            {/* Merge info — loser post */}
            {post.merge_info?.merged_into_post && (
              <div className="text-xs mt-2 px-2 py-1.5 bg-amber-900/20 border border-amber-500/20 rounded">
                <span className="opacity-70">Merged into: </span>
                <a href={post.merge_info.merged_into_post.url} className="text-amber-300 hover:text-amber-200 hover:underline">
                  {post.merge_info.merged_into_post.title}
                </a>
              </div>
            )}

            {/* Merge info — winner post */}
            {post.merge_info?.absorbed_posts && post.merge_info.absorbed_posts.length > 0 && (
              <div className="text-xs mt-2 px-2 py-1.5 bg-blue-900/20 border border-blue-500/20 rounded">
                <span className="opacity-70">Absorbed {post.merge_info.absorbed_posts.length} similar post{post.merge_info.absorbed_posts.length === 1 ? '' : 's'}:</span>
                <div className="mt-1 space-y-0.5">
                  {post.merge_info.absorbed_posts.map(p => (
                    <div key={p.id}>
                      <a href={p.url} className="text-blue-300 hover:text-blue-200 hover:underline">{p.title}</a>
                      <span className="opacity-50 ml-1">({p.status})</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Bookmark note panel */}
            {post.my_bookmark && bookmarkNoteOpen && (
              <div className="p-2 bg-amber-900/30 border border-amber-500/30 rounded text-xs">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-medium text-amber-300 text-[10px] uppercase tracking-wide">Bookmark Note</span>
                  <div className="flex items-center gap-2">
                    <button onClick={() => performAction('unbookmark', 'DELETE').then(() => setBookmarkNoteOpen(false))} className="text-[10px] text-red-400 hover:text-red-300" disabled={loading === 'unbookmark'}>Remove</button>
                    <button onClick={() => setBookmarkNoteOpen(false)} className="text-[10px] opacity-60 hover:opacity-100">Close</button>
                  </div>
                </div>
                <textarea value={noteBody} onChange={(e) => setNoteBody(e.target.value)} placeholder="Add a note..." className="w-full bg-black/30 border border-white/10 rounded px-2 py-1 text-xs text-white placeholder-white/30 resize-none focus:outline-none focus:border-amber-500/50" rows={2} />
                <div className="flex items-center justify-between mt-1.5">
                  <div className="flex items-center gap-1">
                    <label className="text-[10px] opacity-60">Pri:</label>
                    {[1, 2, 3, 4, 5].map((p) => (
                      <button key={p} onClick={() => setNotePriority(notePriority === p ? '' : p)} className={`w-5 h-5 rounded text-[10px] font-medium transition-colors ${notePriority === p ? 'bg-amber-500 text-white' : 'bg-white/10 text-white/50 hover:bg-white/20'}`}>{p}</button>
                    ))}
                  </div>
                  <button onClick={saveBookmarkNote} disabled={noteSaving} className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-amber-600 hover:bg-amber-700 text-white rounded transition-colors disabled:opacity-50">
                    {noteSaving ? <Spinner className="h-2.5 w-2.5" /> : null}
                    Save
                  </button>
                </div>
                <div className="mt-1.5">
                  <div className="flex items-center gap-1">
                    <label className="text-[10px] opacity-60">Folder:</label>
                    <select
                      value={noteFolderId}
                      onChange={(e) => {
                        if (e.target.value === '__new__') { setShowNewFolderForm(true); return; }
                        setNoteFolderId(e.target.value ? Number(e.target.value) : '');
                      }}
                      className="bg-black/30 border border-white/10 rounded px-1.5 py-0.5 text-[10px] text-white focus:outline-none focus:border-amber-500/50 flex-1"
                    >
                      <option value="">No folder</option>
                      {localFolders.map((f) => (
                        <option key={f.id} value={f.id}>{f.name}</option>
                      ))}
                      <option value="__new__">+ New Folder</option>
                    </select>
                  </div>
                  {showNewFolderForm && (
                    <NewFolderForm
                      csrfToken={csrfToken}
                      adminUsers={post.admin_users || []}
                      variant="dark"
                      onCreated={(folder) => {
                        setLocalFolders(prev => [...prev, folder]);
                        setNoteFolderId(folder.id);
                        setShowNewFolderForm(false);
                      }}
                      onCancel={() => setShowNewFolderForm(false)}
                    />
                  )}
                </div>
              </div>
            )}

            {/* In compact mode, Quality merges into the Actions column */}
            {layoutMode === 'compact' && (
              <div className="border-t border-white/10 pt-2 mt-2">
                <QualityColumn post={post} onAddToRevision={handleAddToRevision} />
              </div>
            )}
          </div>

          {/* MIDDLE: Post Quality — standalone column in full mode only */}
          {layoutMode === 'full' && (
            <div className="px-4">
              <QualityColumn post={post} onAddToRevision={handleAddToRevision} />
            </div>
          )}

          {/* Quality tab content in mobile mode */}
          {layoutMode === 'mobile' && (
            <div className={activeTab !== 'quality' ? 'hidden' : ''}>
              <QualityColumn post={post} onAddToRevision={handleAddToRevision} />
            </div>
          )}

          {/* RIGHT: Revise — hidden when writerChatMode (all revise functionality moves to Writer Chat) */}
          {!writerChatMode && (
          <div className={`min-w-0 ${layoutMode !== 'mobile' ? 'pl-4' : ''} ${layoutMode === 'mobile' && activeTab !== 'revise' ? 'hidden' : ''}`}>
            {layoutMode !== 'mobile' && <div className="text-[10px] tracking-widest uppercase opacity-40 font-mono mb-2">Revise</div>}

            {post.can_regenerate ? (
              <div className="space-y-3">
                {/* Find Sources */}
                {post.search_sources_url && (
                  <>
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Find Sources</span>
                      <div className="flex-1 border-t border-white/10" />
                    </div>
                    <SourceFinder post={post} csrfToken={csrfToken} onAddToRevision={handleAddToRevision} />
                  </>
                )}

                {/* Revise textarea */}
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Revise</span>
                  <div className="flex-1 border-t border-white/10" />
                </div>
                <textarea
                  ref={revisionRef}
                  value={revisionInstructions}
                  onChange={(e) => setRevisionInstructions(e.target.value)}
                  placeholder={`Add instructions or URLs. URLs are automatically processed on Regenerate.

Examples:
The author is John Smith, not Jane Doe
https://x.com/garrytan/status/123456
Make the tone more measured`}
                  className="w-full text-sm p-3 rounded bg-white/10 border border-white/20 text-white placeholder-white/40 resize-vertical"
                  style={{ fieldSizing: 'content' as any, minHeight: '8rem', maxHeight: '60vh', overflowY: 'auto', overflowWrap: 'break-word' }}
                  disabled={isGenerating}
                />

                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <label className="text-xs text-white/70 select-none" htmlFor="tier-select">Tier</label>
                    <select
                      id="tier-select"
                      value={tier}
                      onChange={(e) => setTier(e.target.value as Tier)}
                      disabled={isGenerating}
                      className="text-xs px-2 py-1 rounded bg-gray-800 border border-white/20 text-white"
                      style={{ colorScheme: 'dark' }}
                      data-testid="tier-select"
                    >
                      <option value="quick">Quick (Sonnet 4.6)</option>
                      <option value="lfg">Opus 4.6 (Max Thinking)</option>
                      <option value="revise" disabled={!post.generated_at}>Revise (Surgical Edit)</option>
                      <option value="mega" disabled={(post.versions_count ?? 0) < 1}>Multi-Run Synthesis (Opus 4.6 + Sonnet 4.6)</option>
                      <option value="lfg_mega" disabled={(post.versions_count ?? 0) >= 1}>Opus 4.6 → Multi-Run Synthesis (Two-Pass)</option>
                    </select>
                  </div>

                  {(post.available_voices?.length ?? 0) > 0 && (
                    <div className="flex items-center gap-1.5">
                      <label className="text-xs text-white/70 select-none" htmlFor="voice-select">Voice</label>
                      <select
                        id="voice-select"
                        value={voiceId ?? ''}
                        onChange={(e) => setVoiceId(e.target.value ? Number(e.target.value) : null)}
                        disabled={isGenerating}
                        className="text-xs px-2 py-1 rounded bg-gray-800 border border-white/20 text-white"
                        style={{ colorScheme: 'dark' }}
                        data-testid="voice-select"
                      >
                        <option value="">Default voice</option>
                        {(() => {
                          const voices = post.available_voices || [];
                          const authorVoices = voices.filter(v => v.owner_id === post.author_id);
                          const otherVoices = voices.filter(v => v.owner_id !== post.author_id);
                          const otherGroups = otherVoices.reduce<Record<string, typeof voices>>((acc, v) => {
                            (acc[v.owner_name] = acc[v.owner_name] || []).push(v);
                            return acc;
                          }, {});
                          return (
                            <>
                              {authorVoices.length > 0 && (
                                <optgroup label={authorVoices[0].owner_name}>
                                  {authorVoices.map(v => <option key={v.id} value={v.id}>{v.name}{v.is_primary ? ' ★' : ''}</option>)}
                                </optgroup>
                              )}
                              {Object.entries(otherGroups).map(([owner, vs]) => (
                                <optgroup key={owner} label={owner}>
                                  {vs.map(v => <option key={v.id} value={v.id}>{v.name}{v.is_primary ? ' ★' : ''}</option>)}
                                </optgroup>
                              ))}
                            </>
                          );
                        })()}
                      </select>
                      {voiceId && (() => {
                        const voice = post.available_voices?.find(v => v.id === voiceId);
                        return voice?.workbench_url ? (
                          <a href={voice.workbench_url} target="_blank" rel="noopener" title={`Edit ${voice.name} in Odo Workbench`} className="text-white/50 hover:text-white transition-colors">
                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M11.5 1.5l3 3-9 9H2.5v-3l9-9z" />
                              <path d="M9.5 3.5l3 3" />
                            </svg>
                          </a>
                        ) : null;
                      })()}
                    </div>
                  )}

                  {(post.available_contexts?.length ?? 0) > 0 && (
                    <div className="flex items-center gap-1.5">
                      <label className="text-xs text-white/70 select-none" htmlFor="context-select">Context</label>
                      <select
                        id="context-select"
                        value={contextId ?? ''}
                        onChange={(e) => setContextId(e.target.value ? Number(e.target.value) : null)}
                        disabled={isGenerating}
                        className="text-xs px-2 py-1 rounded bg-gray-800 border border-white/20 text-white"
                        style={{ colorScheme: 'dark' }}
                        data-testid="context-select"
                      >
                        <option value="">Auto (from discovery)</option>
                        {(() => {
                          const contexts = post.available_contexts || [];
                          const globalCtx = contexts.filter(c => c.is_global);
                          const userCtx = contexts.filter(c => !c.is_global);
                          return (
                            <>
                              {globalCtx.length > 0 && (
                                <optgroup label="Global">
                                  {globalCtx.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                                </optgroup>
                              )}
                              {userCtx.length > 0 && (
                                <optgroup label="Custom">
                                  {userCtx.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                                </optgroup>
                              )}
                            </>
                          );
                        })()}
                      </select>
                      {contextId && (() => {
                        const ctx = post.available_contexts?.find(c => c.id === contextId);
                        return ctx?.workbench_url ? (
                          <a href={ctx.workbench_url} target="_blank" rel="noopener" title={`Edit ${ctx.name} in Odo Workbench`} className="text-white/50 hover:text-white transition-colors">
                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M11.5 1.5l3 3-9 9H2.5v-3l9-9z" />
                              <path d="M9.5 3.5l3 3" />
                            </svg>
                          </a>
                        ) : null;
                      })()}
                    </div>
                  )}

                  <label className="flex items-center gap-1.5 text-xs text-white/70 select-none cursor-pointer">
                    <input type="checkbox" checked={skipDiscovery} onChange={(e) => setSkipDiscovery(e.target.checked)} disabled={isGenerating} className="rounded border-white/20 bg-white/10 text-bridge" data-testid="skip-discovery" />
                    Skip discovery
                  </label>

                  {post.generated_at && (
                    <a href={`/admin/posts/${post.id}/writer_chat`} className={`px-3 py-1.5 text-sm font-medium bg-white/10 hover:bg-white/20 text-white rounded transition-colors inline-block ${isGenerating ? 'opacity-40 pointer-events-none' : ''}`}>
                      Writer Chat
                    </a>
                  )}
                  <ActionButton onClick={handleRegenerate} loading={loading === 'regenerate'} loadingText="Starting..." className="px-3 py-1.5 text-sm font-medium bg-bridge hover:bg-bridge-dark rounded transition-colors" disabled={isGenerating}>Regenerate</ActionButton>
                  {/* Voice/context settings gear — next to Regenerate */}
                  {(post.available_voices?.length ?? 0) > 0 || (post.available_contexts?.length ?? 0) > 0 ? (
                    <div className="relative" ref={voiceSettingsRef}>
                      <button
                        onClick={() => setShowVoiceSettings(!showVoiceSettings)}
                        className="p-1.5 text-white/50 hover:text-white transition-colors rounded"
                        aria-label="Voice & context settings"
                        title="Voice & context settings"
                        data-testid="voice-settings-gear"
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2"
                            d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                          <circle cx="12" cy="12" r="3" strokeWidth="2" />
                        </svg>
                      </button>
                      {showVoiceSettings && (
                        <div className="absolute right-0 bottom-full mb-1 bg-white border border-fog-dark rounded-lg shadow-md p-3 space-y-3 w-56 z-50"
                             role="dialog" aria-label="Voice and context settings">
                          {(post.available_voices?.length ?? 0) > 0 && (
                            <div>
                              <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Voice</label>
                              <select
                                value={voiceId ?? ''}
                                onChange={(e) => setVoiceId(e.target.value ? Number(e.target.value) : null)}
                                disabled={isGenerating}
                                className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm text-earth focus:outline-none focus:ring-1 focus:ring-bridge"
                                data-testid="voice-settings-select"
                              >
                                <option value="">Default voice</option>
                                {(post.available_voices || []).map(v => (
                                  <option key={v.id} value={v.id}>{v.name}{v.is_primary ? ' ★' : ''} — {v.owner_name}</option>
                                ))}
                              </select>
                            </div>
                          )}
                          {(post.available_contexts?.length ?? 0) > 0 && (
                            <div>
                              <label className="text-xs text-earth-light uppercase tracking-wide mb-1 block">Context</label>
                              <select
                                value={contextId ?? ''}
                                onChange={(e) => setContextId(e.target.value ? Number(e.target.value) : null)}
                                disabled={isGenerating}
                                className="w-full bg-white border border-fog-dark rounded px-2 py-1.5 text-sm text-earth focus:outline-none focus:ring-1 focus:ring-bridge"
                                data-testid="context-settings-select"
                              >
                                <option value="">Auto (from discovery)</option>
                                {(post.available_contexts || []).map(c => (
                                  <option key={c.id} value={c.id}>{c.name}{c.is_global ? '' : ' (custom)'}</option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={() => setShowDebugTools(!showDebugTools)}
                  className="text-[10px] text-white/40 hover:text-white/60 transition-colors cursor-pointer"
                  data-testid="debug-tools-toggle"
                >
                  {showDebugTools ? '▾' : '▸'} Debug tools
                </button>

                {showDebugTools && (
                  <div className="pl-2 border-l border-white/10" data-testid="debug-tools-section">
                    <p className="text-[10px] text-white/30 mb-1">Re-downloads all sources from scratch</p>
                    <ActionButton onClick={handleReingest} loading={loading === 'reingest'} loadingText="Starting..." className="px-3 py-1.5 text-xs font-medium bg-white/10 hover:bg-white/20 text-white/60 rounded transition-colors" disabled={isGenerating}>Reingest</ActionButton>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs opacity-40">Manual post — regeneration not available</p>
            )}
          </div>
          )}

        </div>
        </>
      )}

      {/* Post to X modal — portaled to body to escape stacking context */}
      {postToXModal && post.article_url && (
        <PortalOverlay>
          <PostToXModal
            threadId={postToXModal.threadId}
            initialText={postToXModal.tweetText}
            articleUrl={post.article_url}
            csrfToken={csrfToken}
            orgAccountLabel={post.org_account_label || 'Org account'}
            hasOrgThread={post.has_org_thread || false}
            eligiblePosters={postToXModal.eligiblePosters}
            onClose={() => setPostToXModal(null)}
            onSuccess={(orgCrossPostError) => {
              setPostToXModal(null);
              if (orgCrossPostError) {
                alert(orgCrossPostError);
              }
              // Reload to update x_threads status
              window.location.reload();
            }}
          />
        </PortalOverlay>
      )}
    </div>
  );
}

// Mount function
function mountAdminBar(elementId: string) {
  const container = document.getElementById(elementId);
  if (!container) return;

  const postData = container.dataset.post;
  const context = (container.dataset.context || 'show') as 'show' | 'edit';
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  if (!postData) {
    console.error('No post data found');
    return;
  }

  const post: Post = JSON.parse(postData);
  const writerChatMode = container.dataset.writerChatMode === 'true';

  mountReactComponent(container, <AdminBar post={post} context={context} csrfToken={csrfToken} writerChatMode={writerChatMode} />, 'AdminBar');
}

// Auto-mount
function initAdminBarComponents() {
  document.querySelectorAll('[data-react-component="AdminBar"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountAdminBar(el.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', initAdminBarComponents);
document.addEventListener('turbo:load', initAdminBarComponents);
document.addEventListener('turbo:render', initAdminBarComponents);

export { AdminBar, mountAdminBar };
