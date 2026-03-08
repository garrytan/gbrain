import React, { useState, useCallback, useRef, useEffect } from 'react';

// ─── Types ─────────────────────────────────────────────────────

export type TargetAccount = 'personal' | 'org';

export interface ThreadListItem {
  id: number;
  target_account: TargetAccount;
  status: string;
  generation_status: string | null;
  posting_mode: 'auto' | 'manual' | 'single';
  tweet_count: number;
  first_tweet_preview: string | null;
  thread_url: string | null;
  posted_at: string | null;
  created_at: string;
}

export interface OrgConnection {
  connected: boolean;
  has_valid_token: boolean;
  avatar_url: string | null;
  username: string | null;
  display_name: string | null;
  char_limit: number;
  account_url: string;
}

// ─── Theme Constants (matching XThreadDesigner) ────────────────

const X_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const X_BG_PANEL = '#16181c';
const X_BORDER = '#2f3336';
const X_TEXT = '#e7e9ea';
const X_TEXT_SECONDARY = '#71767b';
const X_BLUE = '#1d9bf0';

// ─── Helpers ───────────────────────────────────────────────────

function timeAgo(dateStr: string): string {
  const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function StatusDot({ status }: { status: string }) {
  const color = {
    draft: X_TEXT_SECONDARY,
    scheduled: '#ffd400',
    posting: X_BLUE,
    posted: '#00ba7c',
    failed: '#f4212e',
    cancelled: X_TEXT_SECONDARY,
  }[status] || X_TEXT_SECONDARY;

  return (
    <span style={{
      display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%',
      background: color, flexShrink: 0,
    }} />
  );
}

function AccountBadge({ account, label }: { account: TargetAccount; label: string }) {
  return (
    <span style={{
      fontSize: '10px', fontWeight: 700, letterSpacing: '0.02em',
      color: account === 'org' ? X_BLUE : X_TEXT_SECONDARY,
      fontFamily: X_FONT,
    }}>
      {label}
    </span>
  );
}

// ─── Thread Entry ──────────────────────────────────────────────

interface ThreadEntryProps {
  item: ThreadListItem;
  selected: boolean;
  onSelect: (id: number) => void;
  onDelete: (id: number) => void;
  personalUsername: string;
  orgUsername: string;
}

function ThreadEntry({ item, selected, onSelect, onDelete, personalUsername, orgUsername }: ThreadEntryProps) {
  const [hovered, setHovered] = useState(false);

  return (
    <div
      data-testid={`thread-entry-${item.id}`}
      onClick={() => onSelect(item.id)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        padding: '10px 12px',
        borderBottom: `1px solid ${X_BORDER}`,
        borderLeft: selected ? `3px solid ${X_BLUE}` : '3px solid transparent',
        background: selected ? 'rgba(29,155,240,0.08)' : hovered ? 'rgba(231,233,234,0.03)' : 'transparent',
        cursor: 'pointer',
        transition: 'background 0.1s, border-color 0.1s',
        fontFamily: X_FONT,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <AccountBadge account={item.target_account} label={item.target_account === 'org' ? orgUsername : personalUsername} />
          <StatusDot status={item.status} />
          <span style={{ fontSize: '11px', color: X_TEXT_SECONDARY, textTransform: 'capitalize' }}>
            {item.status}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {item.posting_mode === 'manual' && (
            <span style={{ fontSize: '9px', fontWeight: 700, color: '#ffd400', letterSpacing: '0.05em', textTransform: 'uppercase' }}>
              Manual
            </span>
          )}
          {hovered && (
            <button
              data-testid={`delete-thread-${item.id}`}
              onClick={(e) => {
                e.stopPropagation();
                if (window.confirm('Delete this thread? This cannot be undone.')) {
                  onDelete(item.id);
                }
              }}
              style={{
                background: 'none', border: 'none', cursor: 'pointer', padding: '2px',
                color: X_TEXT_SECONDARY, display: 'flex', alignItems: 'center',
              }}
              title="Delete thread"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <path d="M16 9v10H8V9h8m-1.5-6h-5l-1 1H5v2h14V4h-3.5l-1-1zM18 7H6v12c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7z"/>
              </svg>
            </button>
          )}
        </div>
      </div>

      <div style={{
        fontSize: '12px', color: X_TEXT, lineHeight: '1.4',
        overflow: 'hidden', textOverflow: 'ellipsis',
        display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' as const,
      }}>
        {item.first_tweet_preview || (item.generation_status === 'generating' ? 'Generating...' : 'Empty thread')}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
        <span style={{ fontSize: '11px', color: X_TEXT_SECONDARY }}>
          {item.tweet_count} {item.tweet_count === 1 ? 'tweet' : 'tweets'}
        </span>
        <span style={{ fontSize: '11px', color: X_BORDER }}>&middot;</span>
        <span style={{ fontSize: '11px', color: X_TEXT_SECONDARY }}>
          {timeAgo(item.posted_at || item.created_at)}
        </span>
      </div>
    </div>
  );
}

// ─── Account Target Dropdown (reusable for New Thread / New Post) ──

interface AccountTargetDropdownProps {
  label: string;
  onSelect: (targetAccount: TargetAccount) => void;
  creating: boolean;
  orgConnected: boolean;
  personalUsername: string;
  orgUsername: string;
}

function AccountTargetDropdown({ label, onSelect, creating, orgConnected, personalUsername, orgUsername }: AccountTargetDropdownProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        data-testid={`${label.toLowerCase().replace(/[^a-z]+/g, '-')}-button`}
        onClick={() => setOpen(!open)}
        disabled={creating}
        style={{
          width: '100%', padding: '8px 12px', fontSize: '13px', fontWeight: 700, fontFamily: X_FONT,
          background: X_BLUE, color: '#fff', border: 'none', borderRadius: '9999px',
          cursor: creating ? 'not-allowed' : 'pointer',
          opacity: creating ? 0.6 : 1,
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
        }}
      >
        {creating ? (
          <>
            <span className="inline-block w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
            Creating...
          </>
        ) : (
          <>{label}</>
        )}
      </button>

      {open && !creating && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, marginTop: '4px',
          background: X_BG_PANEL, border: `1px solid ${X_BORDER}`, borderRadius: '12px',
          overflow: 'hidden', zIndex: 10,
          boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
        }}>
          <button
            data-testid={`${label.toLowerCase().replace(/[^a-z]+/g, '-')}-personal`}
            onClick={() => { setOpen(false); onSelect('personal'); }}
            style={{
              width: '100%', padding: '10px 14px', fontSize: '13px', fontFamily: X_FONT,
              color: X_TEXT, background: 'transparent', border: 'none', borderBottom: `1px solid ${X_BORDER}`,
              cursor: 'pointer', textAlign: 'left', display: 'flex', alignItems: 'center', gap: '8px',
            }}
            onMouseEnter={(e) => e.currentTarget.style.background = 'rgba(231,233,234,0.05)'}
            onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
          >
            <span style={{ fontSize: '15px' }}>👤</span>
            {personalUsername}
          </button>
          <button
            data-testid={`${label.toLowerCase().replace(/[^a-z]+/g, '-')}-org`}
            onClick={() => { setOpen(false); onSelect('org'); }}
            style={{
              width: '100%', padding: '10px 14px', fontSize: '13px', fontFamily: X_FONT,
              color: orgConnected ? X_TEXT : X_TEXT_SECONDARY, background: 'transparent', border: 'none',
              cursor: 'pointer', textAlign: 'left', display: 'flex', alignItems: 'center', gap: '8px',
            }}
            onMouseEnter={(e) => e.currentTarget.style.background = 'rgba(231,233,234,0.05)'}
            onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
          >
            <span style={{ fontSize: '15px' }}>🏢</span>
            {orgUsername}
            {!orgConnected && (
              <span style={{ fontSize: '11px', color: '#d97706', marginLeft: 'auto' }}>
                not connected
              </span>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Empty State ───────────────────────────────────────────────

function EmptyState({ onCreateThread, orgConnected, creating, personalUsername, orgUsername }: { onCreateThread: (t: TargetAccount) => void; orgConnected: boolean; creating: boolean; personalUsername: string; orgUsername: string }) {
  return (
    <div data-testid="empty-thread-state" style={{
      padding: '24px 16px', textAlign: 'center', fontFamily: X_FONT,
    }}>
      <div style={{ fontSize: '14px', color: X_TEXT, fontWeight: 600, marginBottom: '4px' }}>
        No threads yet
      </div>
      <div style={{ fontSize: '12px', color: X_TEXT_SECONDARY, marginBottom: '16px' }}>
        Create your first thread for this post
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <button
          data-testid="create-first-personal"
          onClick={() => onCreateThread('personal')}
          disabled={creating}
          style={{
            padding: '12px', background: 'rgba(29,155,240,0.1)', border: `1px solid ${X_BORDER}`,
            borderRadius: '12px', cursor: 'pointer', textAlign: 'left',
            display: 'flex', alignItems: 'center', gap: '10px',
          }}
          onMouseEnter={(e) => e.currentTarget.style.borderColor = X_BLUE}
          onMouseLeave={(e) => e.currentTarget.style.borderColor = X_BORDER}
        >
          <span style={{ fontSize: '20px' }}>👤</span>
          <div>
            <div style={{ fontSize: '13px', fontWeight: 600, color: X_TEXT }}>{personalUsername}</div>
            <div style={{ fontSize: '11px', color: X_TEXT_SECONDARY }}>Personal account</div>
          </div>
        </button>

        <button
          data-testid="create-first-org"
          onClick={() => onCreateThread('org')}
          disabled={creating}
          style={{
            padding: '12px', background: orgConnected ? 'rgba(29,155,240,0.1)' : 'transparent',
            border: `1px solid ${X_BORDER}`, borderRadius: '12px', cursor: 'pointer', textAlign: 'left',
            display: 'flex', alignItems: 'center', gap: '10px',
          }}
          onMouseEnter={(e) => e.currentTarget.style.borderColor = X_BLUE}
          onMouseLeave={(e) => e.currentTarget.style.borderColor = X_BORDER}
        >
          <span style={{ fontSize: '20px' }}>🏢</span>
          <div>
            <div style={{ fontSize: '13px', fontWeight: 600, color: X_TEXT }}>{orgUsername}</div>
            <div style={{ fontSize: '11px', color: orgConnected ? X_TEXT_SECONDARY : '#d97706' }}>
              {orgConnected ? 'Organization account' : 'Not connected'}
            </div>
          </div>
        </button>
      </div>
    </div>
  );
}

// ─── Main Sidebar Component ──────────────────────────────────

interface XThreadListSidebarProps {
  threads: ThreadListItem[];
  selectedThreadId: number | null;
  onSelectThread: (id: number) => void;
  onCreateThread: (targetAccount: TargetAccount) => void;
  onCreatePost: (targetAccount: TargetAccount) => void;
  onDeleteThread: (id: number) => void;
  creating: boolean;
  orgConnected: boolean;
  personalUsername: string;
  orgUsername: string;
}

export function XThreadListSidebar({
  threads,
  selectedThreadId,
  onSelectThread,
  onCreateThread,
  onCreatePost,
  onDeleteThread,
  creating,
  orgConnected,
  personalUsername,
  orgUsername,
}: XThreadListSidebarProps) {
  return (
    <div
      data-testid="thread-list-sidebar"
      style={{
        display: 'flex', flexDirection: 'column', height: '100%',
        fontFamily: X_FONT, color: X_TEXT,
      }}
    >
      {/* Header + New buttons */}
      <div style={{ padding: '12px', borderBottom: `1px solid ${X_BORDER}`, display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <AccountTargetDropdown
          label="+ New Thread"
          onSelect={onCreateThread}
          creating={creating}
          orgConnected={orgConnected}
          personalUsername={personalUsername}
          orgUsername={orgUsername}
        />
        <AccountTargetDropdown
          label="+ New Post"
          onSelect={onCreatePost}
          creating={creating}
          orgConnected={orgConnected}
          personalUsername={personalUsername}
          orgUsername={orgUsername}
        />
      </div>

      {/* Thread list */}
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {threads.length === 0 ? (
          <EmptyState onCreateThread={onCreateThread} orgConnected={orgConnected} creating={creating} personalUsername={personalUsername} orgUsername={orgUsername} />
        ) : (
          threads.map((item) => (
            <ThreadEntry
              key={item.id}
              item={item}
              selected={item.id === selectedThreadId}
              onSelect={onSelectThread}
              onDelete={onDeleteThread}
              personalUsername={personalUsername}
              orgUsername={orgUsername}
            />
          ))
        )}
      </div>
    </div>
  );
}
