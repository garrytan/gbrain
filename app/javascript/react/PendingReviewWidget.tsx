import React, { useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

interface PendingPost {
  id: number;
  title: string;
  view_url: string;
  created_at: string;
}

interface PendingReviewWidgetProps {
  initialPosts: PendingPost[];
  totalCount: number;
  csrfToken: string;
  draftsUrl: string;
}

function Spinner() {
  return (
    <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
    </svg>
  );
}

// Format relative time like "2 days ago"
function timeAgo(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) {
    return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`;
  } else if (diffHours > 0) {
    return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
  } else if (diffMins > 0) {
    return `${diffMins} minute${diffMins === 1 ? '' : 's'} ago`;
  } else {
    return 'just now';
  }
}

interface PendingPostRowProps {
  post: PendingPost;
  csrfToken: string;
  onRemove: () => void;
}

function PendingPostRow({ post, csrfToken, onRemove }: PendingPostRowProps) {
  const [loading, setLoading] = useState<'approve' | 'reject' | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const performAction = useCallback(async (action: 'approve' | 'reject') => {
    setLoading(action);

    try {
      const response = await fetch(`/admin/posts/${post.id}/${action}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Action failed: ${response.statusText}`);
      }

      // Show success message
      const truncatedTitle = post.title.length > 40 ? post.title.slice(0, 40) + '...' : post.title;
      const message = action === 'approve'
        ? `"${truncatedTitle}" was approved`
        : `"${truncatedTitle}" was rejected`;
      setSuccessMessage(message);

      // Wait 2.5 seconds (enough to read the message), then fade out and remove
      setTimeout(() => {
        setRemoving(true);
        setTimeout(() => {
          onRemove();
        }, 300);
      }, 2500);
    } catch (err) {
      console.error('Action failed:', err);
      setLoading(null);
    }
  }, [post.id, post.title, csrfToken, onRemove]);

  const rowStyle = removing ? {
    opacity: 0,
    transform: 'translateX(-20px)',
    transition: 'opacity 0.3s ease-out, transform 0.3s ease-out',
  } : {};

  // Show success message row
  if (successMessage) {
    return (
      <div
        className="flex items-center justify-between py-2 border-b border-fog-dark/50 last:border-0"
        style={rowStyle}
      >
        <div className="flex items-center gap-2 text-emerald-700">
          <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
          <span className="font-medium text-sm">{successMessage}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex items-center justify-between py-2 border-b border-fog-dark/50 last:border-0"
      style={rowStyle}
    >
      <div className="min-w-0 flex-1 mr-4">
        <a href={post.view_url} className="text-earth-dark hover:text-bridge font-medium line-clamp-1">
          {post.title}
        </a>
        <div className="text-xs text-hills mt-0.5">{timeAgo(post.created_at)}</div>
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        {/* Approve button */}
        <button
          onClick={() => performAction('approve')}
          disabled={loading !== null}
          title="Approve"
          className={`inline-flex items-center justify-center w-8 h-8 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full transition-colors ${loading === 'approve' ? 'opacity-75 cursor-wait' : ''}`}
        >
          {loading === 'approve' ? (
            <Spinner />
          ) : (
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7"/>
            </svg>
          )}
        </button>

        {/* Reject button */}
        <button
          onClick={() => performAction('reject')}
          disabled={loading !== null}
          title="Reject"
          className={`inline-flex items-center justify-center w-8 h-8 bg-earth-dark/40 hover:bg-earth-dark/60 text-white rounded-full transition-colors ${loading === 'reject' ? 'opacity-75 cursor-wait' : ''}`}
        >
          {loading === 'reject' ? (
            <Spinner />
          ) : (
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"/>
            </svg>
          )}
        </button>
      </div>
    </div>
  );
}

function PendingReviewWidget({ initialPosts, totalCount, csrfToken, draftsUrl }: PendingReviewWidgetProps) {
  const [posts, setPosts] = useState(initialPosts);
  const [currentCount, setCurrentCount] = useState(totalCount);

  const handleRemove = useCallback((postId: number) => {
    setPosts((current) => current.filter((p) => p.id !== postId));
    setCurrentCount((count) => Math.max(0, count - 1));
  }, []);

  // Don't render if no posts
  if (posts.length === 0 && currentCount === 0) {
    return null;
  }

  return (
    <div className="mb-8">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-bridge text-white text-xs font-bold">
            {currentCount}
          </span>
          <h2 className="text-lg font-display text-earth-dark">Pending Review</h2>
        </div>
        {currentCount > 5 && (
          <a href={draftsUrl} className="text-sm text-bridge hover:text-bridge-dark font-medium">
            View all drafts →
          </a>
        )}
      </div>
      <div className="space-y-0">
        {posts.map((post) => (
          <PendingPostRow
            key={post.id}
            post={post}
            csrfToken={csrfToken}
            onRemove={() => handleRemove(post.id)}
          />
        ))}
      </div>
      {currentCount > 5 && (
        <div className="mt-4 text-center">
          <a href={draftsUrl} className="text-sm text-bridge hover:text-bridge-dark font-medium">
            View all {currentCount} drafts →
          </a>
        </div>
      )}
      <hr className="border-fog-dark mt-8" />
    </div>
  );
}

// Mount function for Rails views
function mountPendingReviewWidget(elementId: string) {
  const container = document.getElementById(elementId);
  if (!container) return;

  const postsData = container.dataset.posts;
  const totalCount = parseInt(container.dataset.totalCount || '0', 10);
  const draftsUrl = container.dataset.draftsUrl || '/posts/drafts';
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  if (!postsData) {
    console.error('No posts data found');
    return;
  }

  const posts: PendingPost[] = JSON.parse(postsData);

  const root = createRoot(container);
  root.render(
    <PendingReviewWidget
      initialPosts={posts}
      totalCount={totalCount}
      csrfToken={csrfToken}
      draftsUrl={draftsUrl}
    />
  );
}

// Auto-mount on DOMContentLoaded and Turbo navigations
function initPendingReviewWidget() {
  document.querySelectorAll('[data-react-component="PendingReviewWidget"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountPendingReviewWidget(el.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', initPendingReviewWidget);
document.addEventListener('turbo:load', initPendingReviewWidget);
document.addEventListener('turbo:render', initPendingReviewWidget);

export { PendingReviewWidget, mountPendingReviewWidget };
