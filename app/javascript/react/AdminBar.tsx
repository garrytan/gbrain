import React, { useState, useCallback, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { PostStatus, GenerationStatus, StepInfo, Tier } from './types';
import { PROCESSING_STATUSES } from './types';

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
  latest_x_thread?: { id: number; url: string; status: string } | null;
  can_design_thread: boolean;
  versions_url?: string;
  versions_count?: number;
  generation_tier?: Tier | null;
  fact_check_summary?: {
    status: 'pending_review' | 'reviewed' | null;
    actionable: number;
    advisory: number;
    red: number;
    yellow: number;
  } | null;
}

interface EvidenceItem {
  title: string;
  url: string;
  date?: string;
  key_quote?: string;
}

interface Cluster {
  headline: string;
  angle?: string;
  why_interesting?: string;
  worthiness_score: number;
  evidence_preview: EvidenceItem[];
  editorial_brief?: string;
}

interface SearchResult {
  clusters: Cluster[];
  query: string;
  article_count: number;
}

type SearchStatus = 'idle' | 'searching' | 'clustering' | 'complete' | 'failed';

interface AdminBarProps {
  post: Post;
  context: 'show' | 'edit';
  csrfToken: string;
}

function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

interface ActionButtonProps {
  onClick: () => void;
  loading: boolean;
  loadingText: string;
  className: string;
  children: React.ReactNode;
  confirm?: string;
  disabled?: boolean;
}

function ActionButton({ onClick, loading, loadingText, className, children, confirm, disabled }: ActionButtonProps) {
  const handleClick = useCallback(() => {
    if (disabled) return;
    if (confirm && !window.confirm(confirm)) return;
    onClick();
  }, [onClick, confirm, disabled]);

  return (
    <button
      onClick={handleClick}
      disabled={loading || disabled}
      className={`${className} ${(loading || disabled) ? 'opacity-75 cursor-wait' : ''}`}
    >
      {loading ? (
        <span className="flex items-center gap-2">
          <Spinner />
          {loadingText}
        </span>
      ) : (
        children
      )}
    </button>
  );
}

function StatusBadge({ status }: { status: PostStatus }) {
  const colors: Record<PostStatus, string> = {
    draft: 'bg-amber-500',
    published: 'bg-green-500',
    archived: 'bg-gray-500',
    rejected: 'bg-red-500',
    hidden: 'bg-orange-500',
  };

  return (
    <span className={`px-2 py-1 text-xs font-medium rounded ${colors[status]}`}>
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

function TierBadge({ tier }: { tier: Tier | null | undefined }) {
  if (!tier) return null;

  const config: Record<string, { label: string; bg: string }> = {
    quick: { label: 'Quick', bg: 'bg-sky-600/80' },
    lfg: { label: 'LFG', bg: 'bg-violet-600/80' },
    mega: { label: 'MEGA', bg: 'bg-amber-600/80' },
    lfg_mega: { label: 'LFG\u2192MEGA', bg: 'bg-gradient-to-r from-violet-600/80 to-amber-600/80' },
  };

  const { label, bg } = config[tier] || { label: tier, bg: 'bg-gray-500' };
  return <span className={`px-2 py-1 text-xs font-medium rounded ${bg}`}>{label}</span>;
}

function GenerationStatusBadge({ status }: { status: GenerationStatus }) {
  if (!status) return null;

  const isProcessing = PROCESSING_STATUSES.includes(status);
  const bgColor = status === 'reingesting' ? 'bg-purple-600' :
                  status === 'comparing_versions' ? 'bg-indigo-600' :
                  status === 'failed' ? 'bg-red-600' :
                  isProcessing ? 'bg-amber-600' : 'bg-bridge/80';

  // Format status for display (step_3_parallel_io -> Step 3 Parallel Io)
  const displayStatus = status.split('_').map(word =>
    word.charAt(0).toUpperCase() + word.slice(1)
  ).join(' ');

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

function domainFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function scoreBadgeColor(score: number): string {
  if (score >= 80) return 'bg-green-600';
  if (score >= 50) return 'bg-yellow-600';
  return 'bg-gray-600 opacity-60';
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function ClusterCard({ cluster, onAddCluster, onAddUrl }: {
  cluster: Cluster;
  onAddCluster: (text: string) => void;
  onAddUrl: (url: string) => void;
}) {
  const [flashCluster, setFlashCluster] = useState(false);
  const [flashedUrls, setFlashedUrls] = useState<Set<string>>(new Set());

  const handleAddCluster = () => {
    const urls = cluster.evidence_preview.map(ev => ev.url).join('\n');
    onAddCluster(`# ${cluster.headline}\n${urls}\n`);
    setFlashCluster(true);
    setTimeout(() => setFlashCluster(false), 600);
  };

  const handleAddUrl = (url: string) => {
    onAddUrl(`${url}\n`);
    setFlashedUrls(prev => new Set(prev).add(url));
    setTimeout(() => {
      setFlashedUrls(prev => {
        const next = new Set(prev);
        next.delete(url);
        return next;
      });
    }, 600);
  };

  return (
    <div className="p-3 bg-black/20 rounded mb-2" data-testid="cluster-card">
      <div className="flex items-start justify-between gap-2 mb-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`shrink-0 px-1.5 py-0.5 text-xs font-bold rounded ${scoreBadgeColor(cluster.worthiness_score)}`} data-testid="score-badge">
            {cluster.worthiness_score}
          </span>
          <strong className="text-sm truncate">{cluster.headline}</strong>
        </div>
        <button
          onClick={handleAddCluster}
          className={`shrink-0 px-2 py-0.5 text-xs font-medium rounded transition-colors ${flashCluster ? 'bg-green-500' : 'bg-white/20 hover:bg-white/30'}`}
          data-testid="add-cluster-btn"
          title="Add all URLs from this cluster"
        >
          +
        </button>
      </div>

      {cluster.why_interesting && (
        <p className="text-xs opacity-80 mb-2">{cluster.why_interesting}</p>
      )}

      <div className="space-y-1">
        {cluster.evidence_preview.map((ev, i) => (
          <div key={i} className="flex items-center gap-2 text-xs" data-testid="evidence-item">
            <button
              onClick={() => handleAddUrl(ev.url)}
              className={`shrink-0 px-1.5 py-0.5 rounded transition-colors ${flashedUrls.has(ev.url) ? 'bg-green-500' : 'bg-white/10 hover:bg-white/20'}`}
              data-testid="add-url-btn"
              title="Add this URL"
            >
              +
            </button>
            <a href={ev.url} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 truncate">
              {ev.title || domainFromUrl(ev.url)}
            </a>
            <span className="shrink-0 opacity-50">{domainFromUrl(ev.url)}</span>
            {ev.date && <span className="shrink-0 opacity-40">{ev.date}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

function SourceFinder({ post, csrfToken, onAddToRevision }: {
  post: Post;
  csrfToken: string;
  onAddToRevision: (text: string) => void;
}) {
  const suggestions = post.generation_meta?.suggested_searches || [];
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

          if (statusData.status === 'complete') {
            stopPolling();
            setStatus('complete');
            setResult(statusData.result);
          } else if (statusData.status === 'failed') {
            stopPolling();
            setStatus('failed');
            setErrorMsg(statusData.error || 'Search failed');
          } else if (statusData.status === 'clustering') {
            setStatus('clustering');
          }
          // 'searching' and 'not_found' continue polling
        } catch {
          // Silently retry on network errors during polling
        }
      }, 2000);
    } catch (err) {
      setStatus('failed');
      setErrorMsg(err instanceof Error ? err.message : 'Search failed');
    }
  }, [post.search_sources_url, post.search_sources_status_url, query, csrfToken, stopPolling]);

  const isSearching = status === 'searching' || status === 'clustering';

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
              {status === 'clustering' ? 'Clustering...' : 'Searching...'}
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

      {status === 'complete' && result && (
        <div data-testid="source-finder-results">
          {result.clusters.length === 0 ? (
            <p className="text-xs opacity-60">No supplementary sources found ({result.article_count} articles searched).</p>
          ) : (
            <>
              <p className="text-xs opacity-60 mb-2">
                {result.clusters.length} cluster{result.clusters.length !== 1 ? 's' : ''} from {result.article_count} articles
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

function AdminBar({ post: initialPost, context, csrfToken }: AdminBarProps) {
  const [post, setPost] = useState(initialPost);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revisionInstructions, setRevisionInstructions] = useState(initialPost.user_prompt || '');
  const [tier, setTier] = useState<Tier>(
    (initialPost.versions_count ?? 0) >= 1 ? 'mega' : 'lfg_mega'
  );
  const [reviseOpen, setReviseOpen] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [stepInfo, setStepInfo] = useState<StepInfo | null>(null);
  const [startMs, setStartMs] = useState<number>(
    post.generation_started_at ? Date.parse(post.generation_started_at) : Date.now()
  );
  const pollingRef = useRef<number | null>(null);
  const revisionRef = useRef<HTMLTextAreaElement>(null);

  // Auto-resize revision textarea
  useEffect(() => {
    const el = revisionRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    }
  }, [revisionInstructions]);

  const isGenerating = post.generation_status !== null && PROCESSING_STATUSES.includes(post.generation_status);
  // Show step progress bar for all generating flows (server provides step info)
  const isShowingStepProgress = isGenerating;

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
          if (context === 'edit') {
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

  const handleRegenerate = useCallback(async () => {
    if (!window.confirm('Regenerate post content with AI? URL preserved.')) return;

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
        body: JSON.stringify({ user_prompt: revisionInstructions, tier }),
      });

      if (!response.ok) throw new Error('Regenerate failed');

      const data = await response.json();
      if (data.post) {
        setPost(data.post);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Regenerate failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, revisionInstructions, tier]);

  const handleReingest = useCallback(async () => {
    if (!window.confirm('Re-download all source content and regenerate? Full refresh.')) return;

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
        body: JSON.stringify({ user_prompt: revisionInstructions, tier }),
      });

      if (!response.ok) throw new Error('Reingest failed');

      const data = await response.json();
      if (data.post) {
        setPost(data.post);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reingest failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, revisionInstructions, tier]);

  const handleDesignThread = useCallback(async () => {
    setLoading('design_thread');
    setError(null);

    try {
      const response = await fetch('/admin/x_threads', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ post_id: post.id }),
      });

      if (!response.ok) throw new Error('Failed to create thread');

      const data = await response.json();
      if (data.thread?.id) {
        window.location.href = `/admin/x_threads/${data.thread.id}`;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create thread');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, revisionInstructions]);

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
        setPost(data.post);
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

  const btnNav = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-white/20 hover:bg-white/30 rounded transition-colors";
  const btnGreen = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-green-600 hover:bg-green-700 rounded transition-colors";
  const btnRed = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-red-600 hover:bg-red-700 rounded transition-colors";
  const btnOrange = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-orange-600 hover:bg-orange-700 rounded transition-colors";

  return (
    <div className="bg-earth-dark text-white rounded-lg p-4 mb-6">
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium opacity-80">Admin</span>
          <StatusBadge status={post.status} />
          {isShowingStepProgress ? (
            <StepProgress step={stepInfo} elapsedTime={elapsedTime} />
          ) : (
            <>
              <GenerationStatusBadge status={post.generation_status} />
              <TierBadge tier={post.generation_tier} />
            </>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-2">
          {error && <span className="text-xs text-red-400 mr-2">{error}</span>}

          {isGenerating ? null : (
            <>
              {/* Navigation */}
              {context === 'edit' ? (
                <a href={post.view_url} target="_blank" rel="noopener noreferrer" className={btnNav}>
                  View {post.status === 'draft' ? 'Draft' : 'Post'}
                </a>
              ) : (
                <a href={post.edit_url} className={btnNav}>Edit</a>
              )}
              <a href={post.versions_url} className={btnNav}>Versions ({post.versions_count ?? 0})</a>

              {/* Draft actions */}
              {post.status === 'draft' && (
                <>
                  <ActionButton
                    onClick={handleApprove}
                    loading={loading === 'approve'}
                    loadingText="Publishing..."
                    className={btnGreen}
                  >
                    Approve
                  </ActionButton>
                  <ActionButton
                    onClick={() => performAction('reject')}
                    loading={loading === 'reject'}
                    loadingText="Rejecting..."
                    className={btnRed}
                    confirm="Reject this post?"
                  >
                    Reject
                  </ActionButton>
                </>
              )}

              {/* Published actions */}
              {post.status === 'published' && (
                <>
                  <ActionButton
                    onClick={() => performAction('hide')}
                    loading={loading === 'hide'}
                    loadingText="Hiding..."
                    className={btnOrange}
                  >
                    Hide
                  </ActionButton>
                  <ActionButton
                    onClick={() => performAction('archive')}
                    loading={loading === 'archive'}
                    loadingText="Archiving..."
                    className={btnRed}
                    confirm="Archive this post?"
                  >
                    Archive
                  </ActionButton>
                </>
              )}

              {/* Hidden actions */}
              {post.status === 'hidden' && (
                <>
                  <ActionButton
                    onClick={() => performAction('unhide')}
                    loading={loading === 'unhide'}
                    loadingText="Unhiding..."
                    className={btnGreen}
                  >
                    Unhide
                  </ActionButton>
                  <ActionButton
                    onClick={() => performAction('archive')}
                    loading={loading === 'archive'}
                    loadingText="Archiving..."
                    className={btnRed}
                    confirm="Archive this post?"
                  >
                    Archive
                  </ActionButton>
                </>
              )}

              {/* Rejected actions */}
              {post.status === 'rejected' && (
                <ActionButton
                  onClick={() => performAction('unreject')}
                  loading={loading === 'unreject'}
                  loadingText="Moving to drafts..."
                  className={btnNav}
                >
                  Unreject
                </ActionButton>
              )}
            </>
          )}
        </div>
      </div>

      {/* Bundle info */}
      {post.content_bundle && (
        <div className="mt-3 pt-3 border-t border-white/20 text-sm opacity-80">
          <a href={post.content_bundle.url} className="text-blue-300 hover:text-blue-200 hover:underline">
            Bundle #{post.content_bundle.id}
          </a>
          {' '}&middot; {post.content_bundle.item_count} items
          {post.versions_url && (post.versions_count ?? 0) > 0 && (
            <>
              {' '}&middot;{' '}
              <a href={post.versions_url} className="text-blue-300 hover:text-blue-200 hover:underline">
                {post.versions_count} past version{post.versions_count !== 1 ? 's' : ''}
              </a>
            </>
          )}
          {post.generation_meta?.confidence && (
            <>
              {' '}&middot;{' '}
              <span className={
                post.generation_meta.confidence === 'high' ? 'text-green-400' :
                post.generation_meta.confidence === 'medium' ? 'text-yellow-400' : 'text-red-400'
              }>
                {post.generation_meta.confidence.toUpperCase()} confidence
              </span>
            </>
          )}
        </div>
      )}

      {/* Revise Post section */}
      <div className="mt-3 pt-3 border-t border-white/20">
        <details
          open={reviseOpen}
          onToggle={(e) => setReviseOpen((e.target as HTMLDetailsElement).open)}
          className="group"
        >
          <summary className="cursor-pointer text-sm font-medium opacity-90 hover:opacity-100 flex items-center flex-wrap list-none select-none">
            <span className={`inline-block transition-transform duration-200 mr-1 text-[10px] ${reviseOpen ? 'rotate-90' : ''}`}>
              ▶
            </span>
            Revise Post
            {post.generation_meta?.confidence && (
              <span className={`ml-1 text-xs font-semibold ${
                post.generation_meta.confidence === 'high' ? 'text-green-400' :
                post.generation_meta.confidence === 'medium' ? 'text-yellow-400' : 'text-red-400'
              }`}>
                {' '}&middot; {post.generation_meta.confidence.toUpperCase()}
              </span>
            )}
            {(post.generation_meta?.missing_info?.length ?? 0) > 0 && (
              <span className="text-xs text-yellow-400 opacity-70"> &middot; {post.generation_meta!.missing_info!.length} missing</span>
            )}
            {(post.generation_meta?.confusion?.length ?? 0) > 0 && (
              <span className="text-xs text-orange-400 opacity-70"> &middot; {post.generation_meta!.confusion!.length} unclear</span>
            )}
            {post.user_prompt && <span className="text-xs opacity-50"> &middot; has instructions</span>}
            {post.linked_bundles && post.linked_bundles.length > 0 && (
              <span className="text-xs opacity-50"> &middot; {post.linked_bundles.length} linked</span>
            )}
          </summary>

          <div className="mt-3 p-3 bg-black/20 rounded text-sm">
            {/* AI notes — compact inline format */}
            {post.generation_meta && (post.generation_meta.confidence_reason || post.generation_meta.missing_info?.length || post.generation_meta.confusion?.length) && (
              <div className="mb-3 text-xs leading-relaxed" data-testid="ai-notes">
                {post.generation_meta.confidence_reason && (
                  <div className="opacity-80">{post.generation_meta.confidence_reason}</div>
                )}
                {post.generation_meta.missing_info && post.generation_meta.missing_info.length > 0 && (
                  <div className="text-yellow-400 mt-1" data-testid="ai-notes-missing">
                    ⚠ Missing: {post.generation_meta.missing_info.join(' · ')}
                  </div>
                )}
                {post.generation_meta.confusion && post.generation_meta.confusion.length > 0 && (
                  <div className="text-orange-400 mt-1" data-testid="ai-notes-unclear">
                    ? Unclear: {post.generation_meta.confusion.join(' · ')}
                  </div>
                )}
              </div>
            )}

            {/* Linked bundles */}
            {post.linked_bundles && post.linked_bundles.length > 0 && (
              <div className="mb-3 text-xs opacity-80">
                <strong>Linked:</strong>{' '}
                {post.linked_bundles.map((bundle, i) => (
                  <span key={bundle.id}>
                    {i > 0 && ', '}
                    {bundle.post_edit_url ? (
                      <a href={bundle.post_edit_url} className="text-blue-300 hover:text-blue-200">
                        {bundle.post_title || `Bundle #${bundle.id}`}
                      </a>
                    ) : (
                      `Bundle #${bundle.id}`
                    )}
                  </span>
                ))}
              </div>
            )}

            {post.can_regenerate ? (
              <>
                {/* FIND SOURCES section */}
                {post.search_sources_url && (
                  <>
                    <div className="flex items-center gap-2 mt-1 mb-2">
                      <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Find Sources</span>
                      <div className="flex-1 border-t border-white/10" />
                    </div>
                    <SourceFinder
                      post={post}
                      csrfToken={csrfToken}
                      onAddToRevision={(text) => setRevisionInstructions(prev => prev ? `${prev}\n${text}` : text)}
                    />
                  </>
                )}

                {/* REVISE section */}
                <div className="flex items-center gap-2 mt-4 mb-2">
                  <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Revise</span>
                  <div className="flex-1 border-t border-white/10" />
                </div>

                <textarea
                  ref={revisionRef}
                  value={revisionInstructions}
                  onChange={(e) => setRevisionInstructions(e.target.value)}
                  placeholder={`Add instructions or URLs. URLs are automatically processed on Regen/Reingest.

Examples:
The author is John Smith, not Jane Doe
https://x.com/garrytan/status/123456
Make the tone more measured`}
                  className="w-full text-sm p-3 rounded bg-white/10 border border-white/20 text-white placeholder-white/40 resize-none overflow-hidden"
                  rows={3}
                  disabled={isGenerating}
                />

                <div className="flex items-center gap-2 mt-2">
                  <label className="text-sm text-white/70 select-none" htmlFor="tier-select">Quality tier</label>
                  <select
                    id="tier-select"
                    value={tier}
                    onChange={(e) => setTier(e.target.value as Tier)}
                    disabled={isGenerating}
                    className="text-sm px-2 py-1 rounded bg-gray-800 border border-white/20 text-white"
                    data-testid="tier-select"
                  >
                    <option value="quick" className="bg-gray-800 text-white">Quick (Sonnet 4.6)</option>
                    <option value="lfg" className="bg-gray-800 text-white">LFG (Opus 4.6 Max Thinking)</option>
                    <option value="mega" className="bg-gray-800 text-white" disabled={(post.versions_count ?? 0) < 1}>
                      MEGA ULTRA LFG (Version Synthesis)
                    </option>
                    <option value="lfg_mega" className="bg-gray-800 text-white" disabled={(post.versions_count ?? 0) >= 1}>
                      LFG → MEGA (Two-Pass)
                    </option>
                  </select>
                </div>

                <div className="flex flex-wrap gap-3 mt-3">
                  <ActionButton
                    onClick={handleRegenerate}
                    loading={loading === 'regenerate'}
                    loadingText="Starting..."
                    className="px-4 py-2 font-medium bg-bridge hover:bg-bridge-dark rounded transition-colors"
                    disabled={isGenerating}
                  >
                    Regenerate
                  </ActionButton>
                  <ActionButton
                    onClick={handleReingest}
                    loading={loading === 'reingest'}
                    loadingText="Starting..."
                    className="px-4 py-2 font-medium bg-purple-600 hover:bg-purple-700 rounded transition-colors"
                    disabled={isGenerating}
                  >
                    Reingest
                  </ActionButton>
                  {post.can_design_thread && (
                    <>
                      <ActionButton
                        onClick={handleDesignThread}
                        loading={loading === 'design_thread'}
                        loadingText="Creating..."
                        className="px-4 py-2 font-medium bg-blue-600 hover:bg-blue-700 rounded transition-colors"
                        disabled={isGenerating}
                      >
                        Design X Thread
                      </ActionButton>
                      {post.latest_x_thread && (
                        <a
                          href={post.latest_x_thread.url}
                          className="inline-flex items-center gap-1 px-4 py-2 font-medium bg-white/20 hover:bg-white/30 rounded transition-colors text-sm"
                        >
                          Open Thread
                        </a>
                      )}
                    </>
                  )}
                </div>

                {/* FACT CHECK section */}
                <div className="flex items-center gap-2 mt-4 mb-2">
                  <span className="text-[10px] tracking-widest uppercase opacity-40 font-mono">Fact Check</span>
                  <div className="flex-1 border-t border-white/10" />
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  {(() => {
                    const fc = post.fact_check_summary;
                    if (!fc) {
                      return (
                        <ActionButton
                          onClick={handleGenerateFactCheck}
                          loading={loading === 'fact_check'}
                          loadingText="Starting..."
                          className="px-4 py-2 font-medium bg-white/20 hover:bg-white/30 border border-blue-400/50 rounded transition-colors text-sm"
                          disabled={isGenerating}
                        >
                          Generate Factcheck
                        </ActionButton>
                      );
                    }
                    if (fc.status === 'pending_review') {
                      const count = (fc.actionable || 0) + (fc.advisory || 0);
                      return (
                        <>
                          <a
                            href={`/admin/posts/${post.id}/fact_check`}
                            className="inline-flex items-center gap-1 px-4 py-2 font-medium bg-amber-600 hover:bg-amber-700 rounded transition-colors text-sm"
                          >
                            Apply Factcheck ({count})
                          </a>
                          <ActionButton
                            onClick={handleGenerateFactCheck}
                            loading={loading === 'fact_check'}
                            loadingText="Starting..."
                            className="px-4 py-2 font-medium bg-white/20 hover:bg-white/30 rounded transition-colors text-sm"
                            disabled={isGenerating}
                          >
                            Regenerate
                          </ActionButton>
                        </>
                      );
                    }
                    if (fc.status === 'reviewed') {
                      return (
                        <>
                          <span className="inline-flex items-center gap-1 px-4 py-2 text-sm font-medium bg-green-600/30 rounded opacity-80 cursor-default">
                            Factcheck Applied
                          </span>
                          <ActionButton
                            onClick={handleGenerateFactCheck}
                            loading={loading === 'fact_check'}
                            loadingText="Starting..."
                            className="px-4 py-2 font-medium bg-white/20 hover:bg-white/30 rounded transition-colors text-sm"
                            disabled={isGenerating}
                          >
                            Regenerate
                          </ActionButton>
                        </>
                      );
                    }
                    return null;
                  })()}
                </div>
              </>
            ) : (
              <p className="text-sm opacity-60">Manual post - regeneration not available</p>
            )}
          </div>
        </details>
      </div>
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

  const root = createRoot(container);
  root.render(<AdminBar post={post} context={context} csrfToken={csrfToken} />);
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
