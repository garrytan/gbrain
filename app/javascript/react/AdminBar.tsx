import React, { useState, useCallback, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';

type PostStatus = 'draft' | 'published' | 'archived' | 'rejected' | 'hidden';
type GenerationStatus = 'manual' | 'generating' | 'reingesting' | 'step_1_urls' | 'step_2_discovery' | 'step_3_parallel_io' | 'step_4_generation' | 'phase_1_research' | 'phase_2_write' | 'generated' | 'edited' | 'failed' | null;

const PROCESSING_STATUSES: GenerationStatus[] = ['generating', 'reingesting', 'step_1_urls', 'step_2_discovery', 'step_3_parallel_io', 'step_4_generation', 'phase_1_research', 'phase_2_write'];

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
  latest_x_thread?: { id: number; url: string; status: string } | null;
  can_design_thread: boolean;
}

interface StepInfo {
  number: number;
  total: number;
  label: string;
}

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

function GenerationStatusBadge({ status }: { status: GenerationStatus }) {
  if (!status) return null;

  const isProcessing = PROCESSING_STATUSES.includes(status);
  const bgColor = status === 'reingesting' ? 'bg-purple-600' :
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

function ReingestProgress({ step, elapsedTime }: { step: StepInfo | null; elapsedTime: number }) {
  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  const totalSteps = step?.total || 4;
  const currentStep = step?.number || 0;
  const label = step?.label || 'Starting...';

  return (
    <div className="flex items-center gap-3" data-testid="reingest-progress">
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

function AdminBar({ post: initialPost, context, csrfToken }: AdminBarProps) {
  const [post, setPost] = useState(initialPost);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revisionInstructions, setRevisionInstructions] = useState(initialPost.user_prompt || '');
  const [reviseOpen, setReviseOpen] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [stepInfo, setStepInfo] = useState<StepInfo | null>(null);
  const pollingRef = useRef<number | null>(null);
  const startTimeRef = useRef<number | null>(null);

  const isGenerating = post.generation_status !== null && PROCESSING_STATUSES.includes(post.generation_status);
  const isReingesting = isGenerating && (
    post.generation_status === 'reingesting' ||
    post.generation_status?.startsWith('step_') ||
    post.generation_status?.startsWith('phase_')
  );

  // Polling for generation status
  useEffect(() => {
    if (!isGenerating) {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
      startTimeRef.current = null;
      setElapsedTime(0);
      return;
    }

    startTimeRef.current = Date.now();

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

        if (!PROCESSING_STATUSES.includes(data.status)) {
          // Generation complete - redirect or reload based on context
          if (context === 'edit') {
            // From edit page, redirect to show page
            window.location.href = post.view_url;
          } else {
            // From show page, reload to see updated content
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
      if (startTimeRef.current) {
        setElapsedTime(Math.floor((Date.now() - startTimeRef.current) / 1000));
      }
    }, 1000);

    return () => {
      if (pollingRef.current) clearInterval(pollingRef.current);
      clearInterval(timeInterval);
    };
  }, [isGenerating, post.id, csrfToken]);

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
        setPost(data.post);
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
        body: JSON.stringify({ user_prompt: revisionInstructions }),
      });

      if (!response.ok) throw new Error('Regenerate failed');

      const data = await response.json();
      if (data.post) {
        setPost(data.post);
        startTimeRef.current = Date.now();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Regenerate failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, revisionInstructions]);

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
        body: JSON.stringify({ user_prompt: revisionInstructions }),
      });

      if (!response.ok) throw new Error('Reingest failed');

      const data = await response.json();
      if (data.post) {
        setPost(data.post);
        startTimeRef.current = Date.now();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reingest failed');
      setTimeout(() => setError(null), 5000);
    } finally {
      setLoading(null);
    }
  }, [post.id, csrfToken, revisionInstructions]);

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
        body: JSON.stringify({ post_id: post.id, direction: revisionInstructions }),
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

  const btnNav = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-white/20 hover:bg-white/30 rounded transition-colors";
  const btnGreen = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-green-600 hover:bg-green-700 rounded transition-colors";
  const btnRed = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-red-600 hover:bg-red-700 rounded transition-colors";
  const btnOrange = "inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium bg-orange-600 hover:bg-orange-700 rounded transition-colors";

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };

  return (
    <div className="bg-earth-dark text-white rounded-lg p-4 mb-6">
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium opacity-80">Admin</span>
          <StatusBadge status={post.status} />
          {isReingesting ? (
            <ReingestProgress step={stepInfo} elapsedTime={elapsedTime} />
          ) : (
            <>
              <GenerationStatusBadge status={post.generation_status} />
              {isGenerating && elapsedTime > 0 && (
                <span className="text-xs opacity-70">{formatTime(elapsedTime)}</span>
              )}
            </>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-2">
          {error && <span className="text-xs text-red-400 mr-2">{error}</span>}

          {isGenerating ? (
            !isReingesting && (
              <div className="flex items-center gap-2 px-3 py-1.5 bg-white/10 rounded">
                <Spinner />
                <span className="text-sm">Generating...</span>
              </div>
            )
          ) : (
            <>
              {/* Navigation */}
              {context === 'edit' ? (
                <a href={post.view_url} target="_blank" rel="noopener noreferrer" className={btnNav}>
                  View {post.status === 'draft' ? 'Draft' : 'Post'}
                </a>
              ) : (
                <a href={post.edit_url} className={btnNav}>Edit</a>
              )}

              {/* Draft actions */}
              {post.status === 'draft' && (
                <>
                  <ActionButton
                    onClick={() => performAction('approve')}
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
          <summary className="cursor-pointer text-sm font-medium opacity-90 hover:opacity-100 flex items-center list-none select-none">
            <span className={`inline-block transition-transform duration-200 mr-1 text-[10px] ${reviseOpen ? 'rotate-90' : ''}`}>
              ▶
            </span>
            Revise Post
            {(post.user_prompt || (post.linked_bundles && post.linked_bundles.length > 0)) && (
              <span className="ml-2 text-xs opacity-70">
                ({post.user_prompt ? 'has instructions' : ''}
                {post.user_prompt && post.linked_bundles && post.linked_bundles.length > 0 ? ', ' : ''}
                {post.linked_bundles && post.linked_bundles.length > 0 ? `${post.linked_bundles.length} linked` : ''})
              </span>
            )}
          </summary>

          <div className="mt-3 p-3 bg-black/20 rounded text-sm">
            {/* Debug info from last generation */}
            {post.generation_meta && (post.generation_meta.confidence_reason || post.generation_meta.missing_info?.length || post.generation_meta.confusion?.length) && (
              <div className="mb-4 p-2 bg-black/20 rounded text-xs">
                {post.generation_meta.confidence_reason && (
                  <div className="mb-1 opacity-80">
                    <strong>Last gen:</strong> {post.generation_meta.confidence_reason}
                  </div>
                )}
                {post.generation_meta.missing_info && post.generation_meta.missing_info.length > 0 && (
                  <div className="mb-1 text-yellow-400">
                    <strong>Missing info:</strong>
                    <ul className="ml-4 list-disc">
                      {post.generation_meta.missing_info.map((item, i) => <li key={i}>{item}</li>)}
                    </ul>
                  </div>
                )}
                {post.generation_meta.confusion && post.generation_meta.confusion.length > 0 && (
                  <div className="text-orange-400">
                    <strong>Unclear:</strong>
                    <ul className="ml-4 list-disc">
                      {post.generation_meta.confusion.map((item, i) => <li key={i}>{item}</li>)}
                    </ul>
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

            {/* Revision instructions */}
            {post.can_regenerate ? (
              <>
                <textarea
                  value={revisionInstructions}
                  onChange={(e) => setRevisionInstructions(e.target.value)}
                  placeholder={`Add instructions or URLs. URLs are automatically processed on Regen/Reingest.

Examples:
The author is John Smith, not Jane Doe
https://x.com/garrytan/status/123456
Make the tone more measured`}
                  className="w-full text-sm p-3 rounded bg-white/10 border border-white/20 text-white placeholder-white/40"
                  style={{ minHeight: '100px' }}
                  disabled={isGenerating}
                />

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
