import React, { useState, useCallback } from 'react';
import { mountReactComponent } from './shared/reactMount';
import type { PostStatus, GenerationStatus, Tier } from './types';
import type { BookmarkFolder, AdminUser } from './shared/types';
import { ActionButton, Spinner } from './shared/AdminButtons';
import { NewFolderForm } from './shared/NewFolderForm';

declare global {
  interface Window {
    Turbo?: { visit: (url: string) => void };
  }
}

/** Sticky-note style bookmark note — renders for all bookmarks, even without body */
function PostItNote({ body, priority, authorName, folderName }: { body?: string; priority?: number; authorName?: string; folderName?: string }) {
  return (
    <div className="relative mt-1.5 mb-0.5 inline-block max-w-[320px]">
      <div
        style={{
          background: 'linear-gradient(135deg, #fef9c3 0%, #fef08a 100%)',
          borderLeft: '3px solid #eab308',
          padding: '6px 10px 6px 8px',
          fontSize: '12px',
          lineHeight: '1.4',
          color: '#713f12',
          borderRadius: '1px 4px 4px 1px',
          boxShadow: '1px 2px 4px rgba(0,0,0,0.08), 0 1px 2px rgba(0,0,0,0.06)',
          fontStyle: 'italic',
          wordBreak: 'break-word' as const,
        }}
      >
        {folderName && (
          <span style={{ display: 'inline-block', fontSize: '10px', fontWeight: 600, fontStyle: 'normal', background: '#fbbf24', color: '#78350f', padding: '1px 5px', borderRadius: '3px', marginBottom: '3px' }}>
            {folderName}
          </span>
        )}
        {(priority || body) && (
          <div>
            {priority && (
              <span
                style={{
                  display: 'inline-block',
                  width: '16px',
                  height: '16px',
                  lineHeight: '16px',
                  textAlign: 'center',
                  fontSize: '10px',
                  fontWeight: 700,
                  fontStyle: 'normal',
                  borderRadius: '50%',
                  background: priority <= 2 ? '#dc2626' : priority <= 3 ? '#ea580c' : '#ca8a04',
                  color: '#fff',
                  marginRight: '5px',
                  verticalAlign: 'middle',
                }}
              >
                {priority}
              </span>
            )}
            {body && (body.length > 120 ? `${body.slice(0, 120)}...` : body)}
          </div>
        )}
        {authorName && (
          <span style={{ display: 'flex', alignItems: 'center', gap: '3px', fontSize: '10px', fontWeight: 600, opacity: 0.6, marginTop: '2px', fontStyle: 'normal' }}>
            <svg style={{ width: '10px', height: '10px', flexShrink: 0 }} fill="currentColor" viewBox="0 0 24 24">
              <path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
            </svg>
            {authorName}
          </span>
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

interface Post {
  id: number;
  title: string;
  status: PostStatus;
  generation_status?: GenerationStatus;
  tldr?: string;
  published_at?: string;
  publish_at?: string;
  channels?: { id: number; name: string }[];
  pinned?: boolean;
  view_count?: number;
  view_count_7d?: number;
  median_time_on_page?: number;
  median_time_on_page_7d?: number;
  last_error?: { error_class: string; message: string } | null;
  edit_url: string;
  view_url: string;
  pin_url?: string;
  unpin_url?: string;
  generation_tier?: Tier | null;
  versions_url?: string;
  fact_check_url?: string;
  fact_check_summary?: {
    status: 'pending_review' | 'reviewed' | null;
    actionable: number;
    advisory: number;
    red: number;
    yellow: number;
  } | null;
  cached_cost_cents?: number | null;
  bookmarked?: boolean;
  bookmarks?: Bookmark[];
  my_bookmark?: boolean;
  bookmark?: Bookmark | null;
  merge_group_id?: number | null;
  similar_count?: number;
}

interface Bookmark {
  id: number;
  body?: string;
  priority?: number;
  resolved_at?: string;
  created_at?: string;
  author_name?: string;
  folder?: BookmarkFolder | null;
}


// Get human-readable label for generation status
function getGenerationLabel(status: GenerationStatus): string {
  switch (status) {
    case 'reingesting':
      return '🔄 Reingesting...';
    case 'step_1_urls':
      return '🔄 Step 1/4: URLs';
    case 'step_2_discovery':
      return '🔄 Step 2/4: Discovery';
    case 'step_3_parallel_io':
      return '🔄 Step 3/4: I/O';
    case 'step_4_generation':
      return '🔄 Step 4/4: Generate';
    case 'phase_1_research':
      return '🔄 Research (LLM)';
    case 'phase_2_write':
      return '🔄 Writing (LLM)';
    case 'generating':
      return '🔄 Generating...';
    case 'failed':
      return '❌ Failed';
    default:
      return status || '';
  }
}

// Get success message for an action
function getSuccessMessage(action: string, title: string, scheduled?: boolean, scheduledTime?: string): string {
  const truncatedTitle = title.length > 40 ? title.slice(0, 40) + '...' : title;
  switch (action) {
    case 'approve':
      if (scheduled && scheduledTime) {
        const date = new Date(scheduledTime);
        return `"${truncatedTitle}" scheduled for ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} at ${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
      }
      return `"${truncatedTitle}" was approved`;
    case 'reject':
      return `"${truncatedTitle}" was rejected`;
    case 'archive':
      return `"${truncatedTitle}" was archived`;
    case 'unreject':
      return `"${truncatedTitle}" moved to drafts`;
    case 'hide':
      return `"${truncatedTitle}" was hidden`;
    case 'unhide':
      return `"${truncatedTitle}" is now visible`;
    case 'reingest':
      return `"${truncatedTitle}" queued for reingest`;
    case 'pin':
      return `"${truncatedTitle}" pinned as hero`;
    case 'unpin':
      return `"${truncatedTitle}" unpinned`;
    default:
      return `Action completed`;
  }
}

// Determine if a post should be removed from the current view based on its new status
function shouldRemoveFromView(context: string, newStatus: PostStatus): boolean {
  switch (context) {
    case 'pending':
      // Pending shows only drafts - approve, reject, or schedule removes from this view
      return newStatus !== 'draft';
    case 'published':
      // Published shows published AND hidden posts - only archive removes
      return newStatus === 'archived';
    case 'rejected':
      // Rejected shows only rejected posts - unreject moves to draft
      return newStatus !== 'rejected';
    case 'archived':
      // Archived shows only archived posts - republish moves to published
      return newStatus !== 'archived';
    case 'scheduled':
      // Scheduled shows only scheduled posts - publishing removes
      return newStatus !== 'scheduled';
    case 'all':
      // All posts view - never remove, just update status
      return false;
    default:
      return false;
  }
}

interface AdminPostRowProps {
  post: Post;
  context: 'all' | 'published' | 'pending' | 'rejected' | 'archived' | 'scheduled';
  csrfToken: string;
  bookmarkFolders?: BookmarkFolder[];
  adminUsers?: AdminUser[];
  writerChatMode?: boolean;
  onRemove?: () => void;
  onUpdate?: (post: Post) => void;
  onFolderCreated?: (folder: BookmarkFolder) => void;
}

function AdminPostRow({ post, context, csrfToken, bookmarkFolders, adminUsers, writerChatMode, onRemove, onUpdate, onFolderCreated }: AdminPostRowProps) {
  const [currentPost, setCurrentPost] = useState(post);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [showFolderMenu, setShowFolderMenu] = useState(false);
  const [showNewFolderForm, setShowNewFolderForm] = useState(false);
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);
  const [scheduleDateTime, setScheduleDateTime] = useState('');

  const performBookmark = useCallback(async (folderId?: number) => {
    setLoading('bookmark');
    setError(null);
    setShowFolderMenu(false);
    try {
      const body: Record<string, unknown> = {};
      if (folderId) body.bookmark_folder_id = folderId;
      const response = await fetch(`/admin/posts/${currentPost.id}/bookmark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`Action failed: ${response.statusText}`);
      const data = await response.json();
      if (data.post) { setCurrentPost(data.post); onUpdate?.(data.post); }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setLoading(null);
    }
  }, [currentPost.id, csrfToken, onUpdate]);

  const handleApprove = useCallback(() => {
    const fc = currentPost.fact_check_summary;
    if (fc && fc.status === 'pending_review') {
      const total = (fc.actionable || 0) + (fc.advisory || 0);
      const red = fc.red || 0;
      const yellow = fc.yellow || 0;
      const detail = red > 0 ? ` (${red} red, ${yellow} yellow)` : yellow > 0 ? ` (${yellow} yellow)` : '';
      const msg = `This post has ${total} unreviewed fact-check issue(s)${detail}.\n\nApprove anyway?`;
      if (!window.confirm(msg)) return;
    }
    performAction('approve');
  }, [currentPost]);

  const performAction = useCallback(async (action: string, method: string = 'PATCH', body?: Record<string, unknown>) => {
    setLoading(action);
    setError(null);

    try {
      const response = await fetch(`/admin/posts/${currentPost.id}/${action}`, {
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

      if (data.removed || (data.post && shouldRemoveFromView(context, data.post.status as PostStatus))) {
        // Show success message, then animate out after delay
        const message = getSuccessMessage(action, currentPost.title, data.scheduled, body?.publish_at as string);
        setSuccessMessage(message);
        setTimeout(() => {
          setRemoving(true);
          setTimeout(() => {
            onRemove?.();
          }, 300);
        }, 1500); // Show message for 1.5 seconds before fading
      } else if (data.post) {
        setCurrentPost(data.post);
        onUpdate?.(data.post);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setLoading(null);
      setShowSchedulePicker(false);
      setScheduleDateTime('');
    }
  }, [currentPost.id, csrfToken, context, onRemove, onUpdate]);

  const btnSecondary = "inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium bg-fog text-earth-mid border border-fog-dark rounded hover:bg-fog-dark transition-colors";
  const btnSuccess = "inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white rounded hover:bg-emerald-700 transition-colors";
  const btnDanger = "inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium bg-red-600 text-white rounded hover:bg-red-700 transition-colors";
  const btnWarning = "inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium bg-orange-500 text-white rounded hover:bg-orange-600 transition-colors";

  const rowStyle = removing ? {
    opacity: 0,
    transform: 'translateX(-20px)',
    transition: 'opacity 0.3s ease-out, transform 0.3s ease-out',
  } : {};

  const columnCount = context === 'pending' ? 6 : 11;

  // Show success message row
  if (successMessage) {
    return (
      <tr id={`post_row_${currentPost.id}`} style={rowStyle}>
        <td colSpan={columnCount} className="px-3 py-4 border-b border-fog">
          <div className="flex items-center gap-2 text-emerald-700">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
            <span className="font-medium">{successMessage}</span>
          </div>
        </td>
      </tr>
    );
  }

  return (
    <tr id={`post_row_${currentPost.id}`} style={rowStyle}>
      <td className="px-3 py-2.5 border-b border-fog align-top">
        <div className="font-medium text-earth-dark flex items-start gap-1.5">
          <a href={currentPost.view_url} target="_blank" rel="noopener noreferrer" className="text-bridge hover:underline">
            {currentPost.title}
          </a>
          {currentPost.cached_cost_cents != null && currentPost.cached_cost_cents > 0 && (
            <span className="text-xs text-hills ml-1.5" style={{ fontWeight: 400 }}>
              ${(currentPost.cached_cost_cents / 100).toFixed(2)}
            </span>
          )}
        </div>
        {currentPost.bookmarks?.map(b => (
          <PostItNote key={b.id} body={b.body} priority={b.priority} authorName={b.author_name} folderName={b.folder?.name} />
        ))}
        {currentPost.tldr && (
          <div className="text-xs text-hills mt-1" style={{ maxWidth: '400px' }}>
            {currentPost.tldr.length > 100 ? `${currentPost.tldr.slice(0, 100)}...` : currentPost.tldr}
          </div>
        )}
      </td>
      <td className="px-3 py-2.5 border-b border-fog align-top">
        <ListTierBadge post={currentPost} />
      </td>
      <td className="px-3 py-2.5 border-b border-fog align-top">
        <FactCheckBadge post={currentPost} />
      </td>
      {context !== 'pending' && (
        <td className="px-3 py-2.5 border-b border-fog align-top">
          {currentPost.channels && currentPost.channels.length > 0 ? (
            currentPost.channels.map((channel) => (
              <span key={channel.id} className="inline-block px-2 py-0.5 text-xs font-medium bg-blue-50 text-blue-700 rounded mr-1">
                {channel.name}
              </span>
            ))
          ) : (
            <span className="text-hills">-</span>
          )}
        </td>
      )}
      <td className="px-3 py-2.5 border-b border-fog align-top text-hills text-xs">
        {context === 'pending'
          ? (currentPost.created_at ? new Date(currentPost.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '-')
          : (currentPost.published_at ? new Date(currentPost.published_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '-')}
      </td>
      <td className="px-3 py-2.5 border-b border-fog align-top">
        {/* Show generation status when actively processing */}
        {currentPost.generation_status && !['generated', 'pending', null].includes(currentPost.generation_status) ? (
          <div className="flex flex-col gap-1">
            <span className="inline-block px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 rounded animate-pulse">
              {getGenerationLabel(currentPost.generation_status)}
            </span>
            <span className="text-xs text-hills">{currentPost.status}</span>
          </div>
        ) : (
          <>
            {currentPost.status === 'hidden' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-orange-100 text-orange-700 rounded">Hidden</span>
            )}
            {currentPost.status === 'published' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 rounded">Published</span>
            )}
            {currentPost.status === 'scheduled' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 rounded" title={currentPost.publish_at ? `Scheduled for ${new Date(currentPost.publish_at).toLocaleString()}` : 'Scheduled'}>
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                {currentPost.publish_at ? new Date(currentPost.publish_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Scheduled'}
              </span>
            )}
            {currentPost.status === 'draft' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded">Draft</span>
            )}
            {currentPost.status === 'rejected' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded">Rejected</span>
            )}
            {currentPost.status === 'archived' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-700 rounded">Archived</span>
            )}
            {currentPost.generation_status === 'failed' && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded ml-1">Gen Failed</span>
            )}
            {currentPost.pinned && (
              <span className="inline-block px-2 py-0.5 text-xs font-medium bg-bridge text-white rounded ml-1">HERO</span>
            )}
          </>
        )}
        {currentPost.generation_status === 'failed' && currentPost.last_error && (
          <div className="text-xs text-red-600 mt-1 font-mono" style={{ maxWidth: '300px', wordBreak: 'break-all' }}>
            <span className="font-semibold">{currentPost.last_error.error_class}:</span>{' '}
            {currentPost.last_error.message}
          </div>
        )}
      </td>
      {context !== 'pending' && (
        <td className="px-3 py-2.5 border-b border-fog align-top text-hills text-xs">
          {currentPost.view_count_7d !== undefined && currentPost.view_count_7d > 0 ? (
            currentPost.view_count_7d.toLocaleString()
          ) : (
            <span className="text-water">-</span>
          )}
        </td>
      )}
      {context !== 'pending' && (
        <td className="px-3 py-2.5 border-b border-fog align-top text-hills text-xs">
          {currentPost.view_count !== undefined && currentPost.view_count > 0 ? (
            currentPost.view_count.toLocaleString()
          ) : (
            <span className="text-water">-</span>
          )}
        </td>
      )}
      {context !== 'pending' && (
        <td className="hidden xl:table-cell px-3 py-2.5 border-b border-fog align-top text-hills text-xs">
          {currentPost.median_time_on_page_7d != null && currentPost.median_time_on_page_7d > 0 ? (
            formatDuration(currentPost.median_time_on_page_7d)
          ) : (
            <span className="text-water">-</span>
          )}
        </td>
      )}
      {context !== 'pending' && (
        <td className="hidden xl:table-cell px-3 py-2.5 border-b border-fog align-top text-hills text-xs">
          {currentPost.median_time_on_page != null && currentPost.median_time_on_page > 0 ? (
            formatDuration(currentPost.median_time_on_page)
          ) : (
            <span className="text-water">-</span>
          )}
        </td>
      )}
      <td className="px-3 py-2.5 border-b border-fog align-top text-right">
        {error && (
          <span className="text-xs text-red-600 mr-2">{error}</span>
        )}
        <div className="flex items-center justify-end gap-2">
          <div className="relative">
            <div className="inline-flex">
              <button
                onClick={() => currentPost.my_bookmark ? performAction('unbookmark', 'DELETE') : performBookmark()}
                className={`inline-flex items-center justify-center px-2 py-1.5 text-xs transition-colors ${
                  currentPost.my_bookmark
                    ? 'bg-amber-100 text-amber-700 border border-amber-200 hover:bg-amber-200'
                    : 'bg-fog text-hills border border-fog-dark hover:bg-fog-dark'
                } ${bookmarkFolders?.length ? 'rounded-l border-r-0' : 'rounded'}`}
                title={currentPost.my_bookmark ? 'Remove bookmark' : 'Bookmark'}
                disabled={loading === 'bookmark' || loading === 'unbookmark'}
              >
                {loading === 'bookmark' || loading === 'unbookmark' ? (
                  <Spinner />
                ) : (
                  <svg className="h-3.5 w-3.5" fill={currentPost.my_bookmark ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
                  </svg>
                )}
              </button>
              {bookmarkFolders && bookmarkFolders.length > 0 && (
                <button
                  onClick={() => setShowFolderMenu(!showFolderMenu)}
                  className={`inline-flex items-center justify-center px-1 py-1.5 text-xs rounded-r transition-colors ${
                    currentPost.my_bookmark
                      ? 'bg-amber-100 text-amber-700 border border-amber-200 border-l-amber-300 hover:bg-amber-200'
                      : 'bg-fog text-hills border border-fog-dark border-l-fog hover:bg-fog-dark'
                  }`}
                  title="Bookmark to folder"
                >
                  <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </button>
              )}
            </div>
            {showFolderMenu && bookmarkFolders && (
              <div
                className="absolute right-0 top-full mt-1 bg-white border border-fog-dark rounded shadow-lg z-50 py-1 min-w-[220px]"
                onMouseLeave={() => { if (!showNewFolderForm) setShowFolderMenu(false); }}
              >
                {!showNewFolderForm ? (
                  <>
                    {bookmarkFolders.map(f => (
                      <button
                        key={f.id}
                        onClick={() => performBookmark(f.id)}
                        className="block w-full text-left px-3 py-1.5 text-xs text-earth-dark hover:bg-fog transition-colors"
                      >
                        {f.name}
                      </button>
                    ))}
                    <div className="border-t border-fog my-1" />
                    <button
                      onClick={() => setShowNewFolderForm(true)}
                      className="block w-full text-left px-3 py-1.5 text-xs text-amber-700 font-medium hover:bg-amber-50 transition-colors"
                    >
                      + New Folder
                    </button>
                  </>
                ) : (
                  <NewFolderForm
                    csrfToken={csrfToken}
                    adminUsers={adminUsers || []}
                    onCreated={(folder) => {
                      onFolderCreated?.(folder);
                      setShowNewFolderForm(false);
                      performBookmark(folder.id);
                    }}
                    onCancel={() => { setShowNewFolderForm(false); setShowFolderMenu(false); }}
                  />
                )}
              </div>
            )}
          </div>
          <a href={currentPost.view_url} target="_blank" rel="noopener noreferrer" className={btnSecondary}>
            View
          </a>
          <a href={currentPost.edit_url} className={btnSecondary}>
            Edit
          </a>
          {writerChatMode && (
            <a href={`/admin/posts/${currentPost.id}/writer_chat`} className={btnSecondary}>
              Writer Chat
            </a>
          )}

          {/* Draft actions */}
          {currentPost.status === 'draft' && (
            <>
              <ActionButton
                onClick={handleApprove}
                loading={loading === 'approve' && !showSchedulePicker}
                loadingText="Approving..."
                className={btnSuccess}
              >
                Approve
              </ActionButton>
              <div className="relative">
                <ActionButton
                  onClick={() => setShowSchedulePicker(!showSchedulePicker)}
                  loading={loading === 'approve' && showSchedulePicker}
                  loadingText="Scheduling..."
                  className={btnSecondary}
                >
                  <svg className="w-3.5 h-3.5 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  Schedule
                </ActionButton>
                {showSchedulePicker && (
                  <div className="absolute right-0 top-full mt-1 bg-white border border-fog-dark rounded shadow-lg z-50 p-3 min-w-[260px]">
                    <div className="text-xs font-medium text-earth-dark mb-2">Schedule publish time</div>
                    <input
                      type="datetime-local"
                      value={scheduleDateTime}
                      onChange={(e) => setScheduleDateTime(e.target.value)}
                      min={new Date(Date.now() + 60000).toISOString().slice(0, 16)}
                      className="w-full px-2 py-1.5 text-sm border border-fog-dark rounded mb-2"
                    />
                    <div className="text-xs text-hills mb-2">Posts go live within 5 minutes of scheduled time</div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          if (scheduleDateTime) {
                            performAction('approve', 'PATCH', { publish_at: scheduleDateTime });
                          }
                        }}
                        disabled={!scheduleDateTime || loading === 'approve'}
                        className="flex-1 px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {loading === 'approve' ? 'Scheduling...' : 'Schedule'}
                      </button>
                      <button
                        onClick={() => { setShowSchedulePicker(false); setScheduleDateTime(''); }}
                        className="px-3 py-1.5 text-xs font-medium bg-fog text-earth-mid rounded hover:bg-fog-dark"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <ActionButton
                onClick={() => performAction('reject')}
                loading={loading === 'reject'}
                loadingText="Rejecting..."
                className={btnDanger}
                confirm="Reject this post?"
              >
                Reject
              </ActionButton>
            </>
          )}

          {/* Published actions */}
          {currentPost.status === 'published' && (
            <>
              {currentPost.pinned ? (
                <ActionButton
                  onClick={() => performAction('unpin')}
                  loading={loading === 'unpin'}
                  loadingText="..."
                  className={btnSecondary}
                  confirm="Unpin this post as hero?"
                >
                  Unpin
                </ActionButton>
              ) : (
                <ActionButton
                  onClick={() => performAction('pin')}
                  loading={loading === 'pin'}
                  loadingText="..."
                  className={btnSecondary}
                  confirm="Pin this post as hero? (Current hero will be unpinned)"
                >
                  Pin
                </ActionButton>
              )}
              <ActionButton
                onClick={() => performAction('hide')}
                loading={loading === 'hide'}
                loadingText="Hiding..."
                className={btnWarning}
              >
                Hide
              </ActionButton>
              <ActionButton
                onClick={() => performAction('archive')}
                loading={loading === 'archive'}
                loadingText="Archiving..."
                className={btnDanger}
                confirm="Archive this post?"
              >
                Archive
              </ActionButton>
            </>
          )}

          {/* Hidden actions */}
          {currentPost.status === 'hidden' && (
            <>
              <ActionButton
                onClick={() => performAction('unhide')}
                loading={loading === 'unhide'}
                loadingText="Unhiding..."
                className={btnSuccess}
              >
                Unhide
              </ActionButton>
              <ActionButton
                onClick={() => performAction('archive')}
                loading={loading === 'archive'}
                loadingText="Archiving..."
                className={btnDanger}
                confirm="Archive this post?"
              >
                Archive
              </ActionButton>
            </>
          )}

          {/* Rejected actions */}
          {currentPost.status === 'rejected' && (
            <ActionButton
              onClick={() => performAction('unreject')}
              loading={loading === 'unreject'}
              loadingText="Unrejecting..."
              className={btnWarning}
            >
              Unreject
            </ActionButton>
          )}

          {/* Archived actions */}
          {currentPost.status === 'archived' && (
            <ActionButton
              onClick={() => performAction('approve')}
              loading={loading === 'approve'}
              loadingText="Republishing..."
              className={btnSuccess}
              confirm="Republish this post?"
            >
              Republish
            </ActionButton>
          )}

          {/* Failed generation - show reingest button */}
          {currentPost.generation_status === 'failed' && (
            <ActionButton
              onClick={() => performAction('reingest', 'POST')}
              loading={loading === 'reingest'}
              loadingText="Reingesting..."
              className={btnWarning}
              confirm="Reingest this post? This will re-fetch content and regenerate."
            >
              Reingest
            </ActionButton>
          )}
        </div>
      </td>
    </tr>
  );
}

function StatusBadge({ post }: { post: Post }) {
  if (post.generation_status && !['generated', 'pending', null].includes(post.generation_status)) {
    return (
      <div className="flex items-center gap-1">
        <span className="inline-block px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 rounded animate-pulse">
          {getGenerationLabel(post.generation_status)}
        </span>
        <span className="text-xs text-hills">{post.status}</span>
      </div>
    );
  }
  return (
    <span className="flex items-center gap-1 flex-wrap">
      {post.status === 'hidden' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-orange-100 text-orange-700 rounded">Hidden</span>}
      {post.status === 'published' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 rounded">Published</span>}
      {post.status === 'scheduled' && (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 rounded" title={post.publish_at ? `Scheduled for ${new Date(post.publish_at).toLocaleString()}` : 'Scheduled'}>
          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          {post.publish_at ? new Date(post.publish_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Scheduled'}
        </span>
      )}
      {post.status === 'draft' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded">Draft</span>}
      {post.status === 'rejected' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded">Rejected</span>}
      {post.status === 'archived' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-700 rounded">Archived</span>}
      {post.generation_status === 'failed' && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded">Gen Failed</span>}
      {post.pinned && <span className="inline-block px-2 py-0.5 text-xs font-medium bg-bridge text-white rounded">HERO</span>}
      <ListTierBadge post={post} />
      <FactCheckBadge post={post} />
    </span>
  );
}

function ListTierBadge({ post }: { post: Post }) {
  if (!post.generation_tier) return null;

  const config: Record<string, { label: string; cls: string }> = {
    quick: { label: 'Quick', cls: 'bg-sky-100 text-sky-700' },
    lfg: { label: 'Opus 4.6', cls: 'bg-violet-100 text-violet-700' },
    mega: { label: 'Synthesis', cls: 'bg-amber-100 text-amber-700' },
    lfg_mega: { label: 'Opus\u2192Synthesis', cls: 'bg-gradient-to-r from-violet-100 to-amber-100 text-violet-700' },
    revise: { label: 'Revise', cls: 'bg-emerald-100 text-emerald-700' },
  };

  const { label, cls } = config[post.generation_tier] || { label: post.generation_tier, cls: 'bg-gray-100 text-gray-700' };

  if (post.versions_url) {
    return <a href={post.versions_url} className={`inline-block px-2 py-0.5 text-xs font-medium rounded hover:opacity-80 ${cls}`}>{label}</a>;
  }
  return <span className={`inline-block px-2 py-0.5 text-xs font-medium rounded ${cls}`}>{label}</span>;
}

function FactCheckBadge({ post }: { post: Post }) {
  const fc = post.fact_check_summary;
  if (!fc) return <span className="text-hills text-xs">-</span>;

  const red = fc.red || 0;
  const yellow = fc.yellow || 0;

  const badge = fc.status === 'reviewed' ? (
    <span className="inline-block px-2 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 rounded">Reviewed</span>
  ) : (red > 0 || yellow > 0) ? (
    <span className="inline-block px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700 rounded">
      {red > 0 && <span>{red}R</span>}{red > 0 && yellow > 0 && ' '}{yellow > 0 && <span>{yellow}Y</span>}
    </span>
  ) : (
    <span className="inline-block px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 rounded">Pending</span>
  );

  return post.fact_check_url ? <a href={post.fact_check_url} className="hover:opacity-80">{badge}</a> : badge;
}

function AdminPostCard({ post, context, csrfToken, writerChatMode, onRemove, onUpdate }: AdminPostRowProps) {
  const [currentPost, setCurrentPost] = useState(post);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const performAction = useCallback(async (action: string, method: string = 'PATCH') => {
    setLoading(action);
    setError(null);
    try {
      const response = await fetch(`/admin/posts/${currentPost.id}/${action}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error(`Action failed: ${response.statusText}`);
      const data = await response.json();
      if (data.removed || (data.post && shouldRemoveFromView(context, data.post.status as PostStatus))) {
        setSuccessMessage(getSuccessMessage(action, currentPost.title));
        setTimeout(() => { setRemoving(true); setTimeout(() => { onRemove?.(); }, 300); }, 1500);
      } else if (data.post) {
        setCurrentPost(data.post);
        onUpdate?.(data.post);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setLoading(null);
    }
  }, [currentPost.id, csrfToken, onRemove, onUpdate]);

  const btnSm = "inline-flex items-center justify-center px-2.5 py-1 text-xs font-medium rounded transition-colors";
  const btnSecondary = `${btnSm} bg-fog text-earth-mid border border-fog-dark hover:bg-fog-dark`;
  const btnSuccess = `${btnSm} bg-emerald-600 text-white hover:bg-emerald-700`;
  const btnDanger = `${btnSm} bg-red-600 text-white hover:bg-red-700`;
  const btnWarning = `${btnSm} bg-orange-500 text-white hover:bg-orange-600`;

  const cardStyle = removing ? { opacity: 0, transform: 'translateX(-20px)', transition: 'opacity 0.3s ease-out, transform 0.3s ease-out' } : {};

  if (successMessage) {
    return (
      <div style={{ ...cardStyle, padding: '12px 16px', borderBottom: '1px solid var(--fog)' }}>
        <div className="flex items-center gap-2 text-emerald-700">
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
          <span className="font-medium">{successMessage}</span>
        </div>
      </div>
    );
  }

  return (
    <div style={{ ...cardStyle, padding: '10px 14px', borderBottom: '1px solid var(--fog)' }}>
      {/* Row 1: Title + status */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-1.5" style={{ flex: 1, minWidth: 0 }}>
          <a href={currentPost.edit_url} className="text-bridge hover:underline font-medium text-sm leading-snug">
            {currentPost.title}
          </a>
          {currentPost.similar_count != null && currentPost.similar_count > 0 && currentPost.merge_group_id && (
            <a
              href={`/admin/bundle_merge_groups/${currentPost.merge_group_id}`}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-xs bg-violet-100 text-violet-700 rounded hover:bg-violet-200 ml-1.5 whitespace-nowrap"
            >
              Similar ({currentPost.similar_count})
            </a>
          )}
          {currentPost.cached_cost_cents != null && currentPost.cached_cost_cents > 0 && (
            <span className="text-xs text-hills ml-1.5" style={{ fontWeight: 400 }}>
              ${(currentPost.cached_cost_cents / 100).toFixed(2)}
            </span>
          )}
        </div>
        <div className="flex-shrink-0"><StatusBadge post={currentPost} /></div>
      </div>
      {currentPost.bookmarks?.map(b => (
        <PostItNote key={b.id} body={b.body} priority={b.priority} authorName={b.author_name} folderName={b.folder?.name} />
      ))}

      {/* Error context for failed generation */}
      {currentPost.generation_status === 'failed' && currentPost.last_error && (
        <div className="text-xs text-red-600 mt-1 font-mono" style={{ wordBreak: 'break-all' }}>
          <span className="font-semibold">{currentPost.last_error.error_class}:</span>{' '}
          {currentPost.last_error.message}
        </div>
      )}

      {/* Row 2: Meta line — date · channels */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-1 text-xs text-hills">
        {(context === 'pending' ? currentPost.created_at : currentPost.published_at) && (
          <span>{new Date((context === 'pending' ? currentPost.created_at : currentPost.published_at)!).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
        )}
        {context !== 'pending' && currentPost.channels && currentPost.channels.length > 0 && currentPost.channels.map((ch) => (
          <span key={ch.id} className="px-1.5 py-px bg-blue-50 text-blue-700 rounded text-xs">{ch.name}</span>
        ))}
      </div>

      {/* Row 3: Stats (hidden for pending — no analytics data) */}
      {context !== 'pending' && (
        <div className="flex flex-wrap gap-x-3 mt-1 text-xs text-hills">
          <span>7d: {currentPost.view_count_7d != null && currentPost.view_count_7d > 0 ? currentPost.view_count_7d.toLocaleString() : '-'}</span>
          <span>Total: {currentPost.view_count != null && currentPost.view_count > 0 ? currentPost.view_count.toLocaleString() : '-'}</span>
          <span>Avg: {currentPost.median_time_on_page != null && currentPost.median_time_on_page > 0 ? formatDuration(currentPost.median_time_on_page) : '-'}</span>
        </div>
      )}

      {/* Row 3: Action buttons */}
      {error && <div className="text-xs text-red-600 mt-1">{error}</div>}
      <div className="flex items-center gap-1.5 mt-2 flex-wrap">
        <a href={currentPost.view_url} target="_blank" rel="noopener noreferrer" className={btnSecondary}>View</a>
        <a href={currentPost.edit_url} className={btnSecondary}>Edit</a>
        {writerChatMode && (
          <a href={`/admin/posts/${currentPost.id}/writer_chat`} className={btnSecondary}>Writer Chat</a>
        )}
        {currentPost.status === 'draft' && (
          <>
            <ActionButton onClick={() => performAction('approve')} loading={loading === 'approve'} loadingText="..." className={btnSuccess}>Approve</ActionButton>
            <ActionButton onClick={() => performAction('reject')} loading={loading === 'reject'} loadingText="..." className={btnDanger} confirm="Reject this post?">Reject</ActionButton>
          </>
        )}
        {currentPost.status === 'published' && (
          <>
            {currentPost.pinned ? (
              <ActionButton onClick={() => performAction('unpin')} loading={loading === 'unpin'} loadingText="..." className={btnSecondary} confirm="Unpin this post as hero?">Unpin</ActionButton>
            ) : (
              <ActionButton onClick={() => performAction('pin')} loading={loading === 'pin'} loadingText="..." className={btnSecondary} confirm="Pin this post as hero?">Pin</ActionButton>
            )}
            <ActionButton onClick={() => performAction('hide')} loading={loading === 'hide'} loadingText="..." className={btnWarning}>Hide</ActionButton>
            <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="..." className={btnDanger} confirm="Archive this post?">Archive</ActionButton>
          </>
        )}
        {currentPost.status === 'hidden' && (
          <>
            <ActionButton onClick={() => performAction('unhide')} loading={loading === 'unhide'} loadingText="..." className={btnSuccess}>Unhide</ActionButton>
            <ActionButton onClick={() => performAction('archive')} loading={loading === 'archive'} loadingText="..." className={btnDanger} confirm="Archive this post?">Archive</ActionButton>
          </>
        )}
        {currentPost.status === 'rejected' && (
          <ActionButton onClick={() => performAction('unreject')} loading={loading === 'unreject'} loadingText="..." className={btnWarning}>Unreject</ActionButton>
        )}
        {currentPost.status === 'archived' && (
          <ActionButton onClick={() => performAction('approve')} loading={loading === 'approve'} loadingText="..." className={btnSuccess} confirm="Republish this post?">Republish</ActionButton>
        )}
        {currentPost.generation_status === 'failed' && (
          <ActionButton onClick={() => performAction('reingest', 'POST')} loading={loading === 'reingest'} loadingText="..." className={btnWarning} confirm="Reingest this post?">Reingest</ActionButton>
        )}
      </div>
    </div>
  );
}

interface AdminPostTableProps {
  initialPosts: Post[];
  context: 'all' | 'published' | 'pending' | 'rejected' | 'archived' | 'scheduled';
  csrfToken: string;
  bookmarkFolders?: BookmarkFolder[];
  adminUsers?: AdminUser[];
  writerChatMode?: boolean;
  // Server-side filter state (pending context only)
  serverTierFilter?: TierFilter;
  serverBookmarkedFilter?: boolean;
  serverBookmarkFolderFilter?: number | null;
  serverTierCounts?: Record<string, number>;
  serverBookmarkedCount?: number;
  serverFolderCounts?: Record<string, number>;
  serverMergedFilter?: boolean;
  serverMergedCount?: number;
}

type TierFilter = 'all' | 'quick' | 'lfg' | 'mega' | 'lfg_mega' | 'revise';

function buildFilterUrl(tier: TierFilter, bookmarked: boolean, bookmarkFolderId?: number | null, merged?: boolean): string {
  const url = new URL(window.location.href);
  if (tier && tier !== 'all') {
    url.searchParams.set('tier', tier);
  } else {
    url.searchParams.delete('tier');
  }
  if (merged) {
    url.searchParams.set('merged', '1');
  } else {
    url.searchParams.delete('merged');
  }
  if (bookmarked) {
    url.searchParams.set('bookmarked', '1');
  } else {
    url.searchParams.delete('bookmarked');
  }
  if (bookmarkFolderId) {
    url.searchParams.set('bookmark_folder_id', String(bookmarkFolderId));
  } else {
    url.searchParams.delete('bookmark_folder_id');
  }
  url.searchParams.delete('page'); // reset pagination on filter change
  return url.toString();
}

function TierFilterPills({ value, bookmarked, bookmarkFolderId, merged, counts, bookmarkedCount, mergedCount, bookmarkFolders, folderCounts }: {
  value: TierFilter;
  bookmarked: boolean;
  bookmarkFolderId?: number | null;
  merged: boolean;
  counts: Record<string, number>;
  bookmarkedCount: number;
  mergedCount: number;
  bookmarkFolders?: BookmarkFolder[];
  folderCounts?: Record<string, number>;
}) {
  const pills: { key: TierFilter; label: string; cls: string }[] = [
    { key: 'all', label: `All (${counts.all || 0})`, cls: 'bg-fog text-earth-mid border-fog-dark' },
    { key: 'quick', label: `Quick (${counts.quick || 0})`, cls: 'bg-sky-100 text-sky-700 border-sky-200' },
    { key: 'lfg', label: `Opus 4.6 (${counts.lfg || 0})`, cls: 'bg-violet-100 text-violet-700 border-violet-200' },
    { key: 'mega', label: `Synthesis (${counts.mega || 0})`, cls: 'bg-amber-100 text-amber-700 border-amber-200' },
    { key: 'lfg_mega', label: `Opus\u2192Synth (${counts.lfg_mega || 0})`, cls: 'bg-gradient-to-r from-violet-100 to-amber-100 text-violet-700 border-violet-200' },
    { key: 'revise', label: `Revise (${counts.revise || 0})`, cls: 'bg-emerald-100 text-emerald-700 border-emerald-200' },
  ];

  const navigate = (url: string) => {
    if (typeof window.Turbo !== 'undefined') {
      window.Turbo.visit(url);
    } else {
      window.location.href = url;
    }
  };

  const bookmarkPillCls = 'bg-amber-100 text-amber-700 border-amber-200';

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <button
        onClick={() => navigate(buildFilterUrl(value, bookmarked && !bookmarkFolderId ? false : true, null, merged))}
        className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
          bookmarked && !bookmarkFolderId
            ? bookmarkPillCls + ' ring-1 ring-offset-1 ring-amber-400'
            : 'bg-white text-hills border-fog hover:bg-fog'
        }`}
      >
        <svg className="h-3 w-3" fill="currentColor" viewBox="0 0 24 24">
          <path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
        </svg>
        All Bookmarked ({bookmarkedCount})
      </button>
      {bookmarkFolders?.map(f => {
        const count = (folderCounts && folderCounts[String(f.id)]) || 0;
        const isActive = bookmarked && bookmarkFolderId === f.id;
        return (
          <button
            key={`folder-${f.id}`}
            onClick={() => navigate(buildFilterUrl(value, isActive ? false : true, isActive ? null : f.id, merged))}
            className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
              isActive
                ? bookmarkPillCls + ' ring-1 ring-offset-1 ring-amber-400'
                : 'bg-white text-hills border-fog hover:bg-fog'
            }`}
          >
            <svg className="h-3 w-3" fill="currentColor" viewBox="0 0 24 24">
              <path d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z" />
            </svg>
            {f.name} ({count})
          </button>
        );
      })}
      {mergedCount > 0 && (
        <button
          onClick={() => navigate(buildFilterUrl(value, false, null, !merged))}
          className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
            merged
              ? 'bg-fog text-earth border-fog-dark ring-1 ring-offset-1 ring-fog-dark'
              : 'bg-white text-hills border-fog hover:bg-fog'
          }`}
        >
          Auto-merged ({mergedCount})
        </button>
      )}
      {pills.map(({ key, label, cls }) => (
        <button
          key={key}
          onClick={() => navigate(buildFilterUrl(key, bookmarked, bookmarkFolderId, merged))}
          className={`px-2.5 py-1 text-xs font-medium rounded border transition-colors ${value === key ? cls + ' ring-1 ring-offset-1 ring-current' : 'bg-white text-hills border-fog hover:bg-fog'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function AdminPostTable({ initialPosts, context, csrfToken, bookmarkFolders: initialBookmarkFolders, adminUsers, writerChatMode, serverTierFilter, serverBookmarkedFilter, serverBookmarkFolderFilter, serverTierCounts, serverBookmarkedCount, serverFolderCounts, serverMergedFilter, serverMergedCount }: AdminPostTableProps) {
  const [posts, setPosts] = useState(initialPosts);
  const [bookmarkFolders, setBookmarkFolders] = useState(initialBookmarkFolders);

  const handleRemove = useCallback((postId: number) => {
    setPosts((current) => current.filter((p) => p.id !== postId));
  }, []);

  const handleUpdate = useCallback((updatedPost: Post) => {
    setPosts((current) =>
      current.map((p) => (p.id === updatedPost.id ? updatedPost : p))
    );
  }, []);

  const handleFolderCreated = useCallback((folder: BookmarkFolder) => {
    setBookmarkFolders(prev => [...(prev || []), folder]);
  }, []);

  const thBase = "px-3 py-2 text-xs font-medium text-hills uppercase tracking-wide border-b border-fog-dark";

  return (
    <>
      {/* Filters — always visible so users can clear filters when 0 results */}
      {context === 'pending' && serverTierCounts && (
        <div className="flex justify-end items-center px-3 py-2 border-b border-fog">
          <TierFilterPills
            value={serverTierFilter || 'all'}
            bookmarked={serverBookmarkedFilter || false}
            bookmarkFolderId={serverBookmarkFolderFilter}
            merged={serverMergedFilter || false}
            counts={serverTierCounts}
            bookmarkedCount={serverBookmarkedCount || 0}
            mergedCount={serverMergedCount || 0}
            bookmarkFolders={bookmarkFolders}
            folderCounts={serverFolderCounts}
          />
        </div>
      )}

      {/* Desktop table */}
      <div className="hidden md:block">
        <table className="w-full">
          <thead>
            <tr className="bg-fog">
              <th className={`${thBase} text-left`}>Title</th>
              <th className={`${thBase} text-left`}>Gen Mode</th>
              <th className={`${thBase} text-left`}>Fact Check</th>
              {context !== 'pending' && <th className={`${thBase} text-left`}>Channels</th>}
              <th className={`${thBase} text-left`}>{context === 'pending' ? 'Generated on' : 'Published'}</th>
              <th className={`${thBase} text-left`}>Status</th>
              {context !== 'pending' && <th className={`${thBase} text-left`}>7d Views</th>}
              {context !== 'pending' && <th className={`${thBase} text-left`}>Total Views</th>}
              {context !== 'pending' && <th className={`${thBase} text-left hidden xl:table-cell`}>7d Time</th>}
              {context !== 'pending' && <th className={`${thBase} text-left hidden xl:table-cell`}>Time on Page</th>}
              <th className={`${thBase} text-right`}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {posts.map((post) => (
              <AdminPostRow
                key={post.id}
                post={post}
                context={context}
                csrfToken={csrfToken}
                bookmarkFolders={bookmarkFolders}
                adminUsers={adminUsers}
                writerChatMode={writerChatMode}
                onRemove={() => handleRemove(post.id)}
                onUpdate={handleUpdate}
                onFolderCreated={handleFolderCreated}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile card layout */}
      <div className="md:hidden">
        {posts.map((post) => (
          <AdminPostCard
            key={post.id}
            post={post}
            context={context}
            csrfToken={csrfToken}
            bookmarkFolders={bookmarkFolders}
            adminUsers={adminUsers}
            writerChatMode={writerChatMode}
            onRemove={() => handleRemove(post.id)}
            onUpdate={handleUpdate}
            onFolderCreated={handleFolderCreated}
          />
        ))}
      </div>

      {posts.length === 0 && (
        <div className="text-center py-8 text-hills">
          <p>No matching posts</p>
        </div>
      )}
    </>
  );
}

// Mount function for Rails views
function mountAdminPostTable(elementId: string) {
  const container = document.getElementById(elementId);
  if (!container) return;

  const postsData = container.dataset.posts;
  const context = container.dataset.context as 'all' | 'published' | 'pending' | 'rejected' | 'archived' | 'scheduled';
  const csrfToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  if (!postsData) {
    console.error('No posts data found');
    return;
  }

  const posts: Post[] = JSON.parse(postsData);

  // Server-side filter state (pending context only)
  const serverTierFilter = (container.dataset.tierFilter as TierFilter) || undefined;
  const serverBookmarkedFilter = container.dataset.bookmarkedFilter === '1';
  const serverTierCounts = container.dataset.tierCounts ? JSON.parse(container.dataset.tierCounts) : undefined;
  const serverBookmarkedCount = container.dataset.bookmarkedCount ? parseInt(container.dataset.bookmarkedCount, 10) : undefined;
  const bookmarkFolders: BookmarkFolder[] | undefined = container.dataset.bookmarkFolders ? JSON.parse(container.dataset.bookmarkFolders) : undefined;
  const adminUsers: AdminUser[] | undefined = container.dataset.adminUsers ? JSON.parse(container.dataset.adminUsers) : undefined;
  const serverBookmarkFolderFilter = container.dataset.bookmarkFolderFilter ? parseInt(container.dataset.bookmarkFolderFilter, 10) : undefined;
  const serverFolderCounts = container.dataset.folderCounts ? JSON.parse(container.dataset.folderCounts) : undefined;
  const serverMergedFilter = container.dataset.mergedFilter === '1';
  const serverMergedCount = container.dataset.mergedCount ? parseInt(container.dataset.mergedCount, 10) : undefined;
  const writerChatMode = container.dataset.writerChatMode === 'true';

  mountReactComponent(container, <AdminPostTable
    initialPosts={posts}
    context={context}
    csrfToken={csrfToken}
    serverTierFilter={serverTierFilter}
    serverBookmarkedFilter={serverBookmarkedFilter}
    serverBookmarkFolderFilter={serverBookmarkFolderFilter}
    serverTierCounts={serverTierCounts}
    serverBookmarkedCount={serverBookmarkedCount}
    serverFolderCounts={serverFolderCounts}
    serverMergedFilter={serverMergedFilter}
    serverMergedCount={serverMergedCount}
    bookmarkFolders={bookmarkFolders}
    adminUsers={adminUsers}
    writerChatMode={writerChatMode}
  />, 'AdminPostTable');
}

// Auto-mount on DOMContentLoaded and Turbo navigations
function initReactComponents() {
  document.querySelectorAll('[data-react-component="AdminPostTable"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountAdminPostTable(el.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', initReactComponents);
document.addEventListener('turbo:load', initReactComponents);
document.addEventListener('turbo:render', initReactComponents);

export { AdminPostTable, mountAdminPostTable };
