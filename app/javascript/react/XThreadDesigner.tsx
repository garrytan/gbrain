import React, { useState, useCallback, useEffect, useRef, useReducer, useMemo } from 'react';
import { mountReactComponent } from './shared/reactMount';
import twitterText from 'twitter-text';
const { parseTweet } = twitterText;
import { useToast, Toast } from './shared/useToast';
import { ActionButton } from './shared/AdminButtons';
import { formatLocalDatetime, localDatetimeToISO, formatScheduleLabel } from './shared/dateUtils';
import { useDebounce } from './shared/useDebounce';
import { useMediaQuery } from './shared/useMediaQuery';
import { MobileOverlay } from './shared/MobileLayout';
import { XThreadListSidebar, type ThreadListItem, type OrgConnection, type TargetAccount } from './XThreadListSidebar';
import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
// dnd-kit doesn't re-export this from top-level; pinned to @dnd-kit/core@6.x
import type { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities';
import { SortableContext, verticalListSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';


// ─── Types ─────────────────────────────────────────────────────

type ThreadStatus = 'draft' | 'scheduled' | 'posting' | 'posted' | 'failed' | 'cancelled';
type GenerationStatus = 'idle' | 'generating' | 'generated' | 'failed' | null;

interface TweetMedia {
  id: number;
  url: string;
  content_type: string;
}

interface Tweet {
  position: number;
  text: string;
  media_content_media_ids: number[];
  media?: TweetMedia[];
  quote_tweet_url: string | null;
  card_url: string | null;
  x_tweet_id: string | null;
  posted_at: string | null;
}

interface XThread {
  id: number;
  post_id: number;
  post_title: string;
  post_url: string;
  tweets: Tweet[];
  status: ThreadStatus;
  direction: string | null;
  target_account: TargetAccount;
  scheduled_at: string | null;
  posted_at: string | null;
  generation_status: GenerationStatus;
  generation_response: string | null;
  generation_prompt: string | null;
  tool_call_log: ToolCallLog | null;
  generated_at: string | null;
  root_tweet_id: string | null;
  thread_url: string | null;
  last_error: string | null;
  error_count: number;
  atoms: Record<string, unknown>[];
  avatar_url: string | null;
  alt_tweets: Record<string, Tweet[]> | null;
  post_to_org: boolean;
  org_status: string | null;
  org_thread_url: string | null;
  org_last_error: string | null;
  stale: boolean;
  posting_mode: 'auto' | 'manual' | 'single';
  max_tweet_chars: number | null;
  target_tweet_count: number | null;
  created_at: string;
  updated_at: string;
  writing_voice_id: number | null;
}

interface EligiblePoster {
  id: number;
  name: string;
  username: string;
  avatar_url: string | null;
}

interface XConnection {
  connected: boolean;
  has_valid_token: boolean;
  avatar_url: string | null;
  username: string | null;
  display_name: string | null;
  char_limit: number;
  account_url: string;
}

interface ToolCallEntry {
  name: string;
  input: Record<string, unknown>;
  duration_ms: number;
  result_length: number;
  result_count: number | null;
}

interface ToolCallLog {
  tool_calls: ToolCallEntry[];
  messages: Array<{ role: string; content?: string; tool_use?: unknown[]; tool_result?: unknown }>;
  model: string;
  duration_ms: number;
}

// ─── Reducer ───────────────────────────────────────────────────

type ThreadAction =
  | { type: 'SET_THREAD'; thread: XThread }
  | { type: 'UPDATE_TWEET_TEXT'; position: number; text: string }
  | { type: 'ADD_TWEET'; afterPosition: number }
  | { type: 'DELETE_TWEET'; position: number }
  | { type: 'ADD_MEDIA'; position: number; media: TweetMedia }
  | { type: 'REMOVE_MEDIA'; position: number; mediaId: number }
  | { type: 'SET_QUOTE_URL'; position: number; url: string | null }
  | { type: 'SET_DIRECTION'; direction: string }
  | { type: 'SET_STATUS'; status: ThreadStatus }
  | { type: 'SET_GENERATION_STATUS'; status: GenerationStatus }
  | { type: 'SET_SCHEDULED_AT'; scheduledAt: string | null }
  | { type: 'MOVE_TWEET'; fromIndex: number; toIndex: number };

function renumberTweets(tweets: Tweet[]): Tweet[] {
  return tweets.map((t, i) => ({ ...t, position: i }));
}

function threadReducer(state: XThread, action: ThreadAction): XThread {
  switch (action.type) {
    case 'SET_THREAD':
      return action.thread;

    case 'UPDATE_TWEET_TEXT':
      return {
        ...state,
        tweets: state.tweets.map(t =>
          t.position === action.position ? { ...t, text: action.text } : t
        ),
      };

    case 'ADD_TWEET': {
      const idx = state.tweets.findIndex(t => t.position === action.afterPosition);
      const newTweet: Tweet = {
        position: 0,
        text: '',
        media_content_media_ids: [],
        quote_tweet_url: null,
        card_url: null,
        x_tweet_id: null,
        posted_at: null,
      };
      const newTweets = [...state.tweets];
      newTweets.splice(idx + 1, 0, newTweet);
      return { ...state, tweets: renumberTweets(newTweets) };
    }

    case 'DELETE_TWEET':
      if (state.tweets.length <= 1) return state;
      return {
        ...state,
        tweets: renumberTweets(state.tweets.filter(t => t.position !== action.position)),
      };

    case 'ADD_MEDIA':
      return {
        ...state,
        tweets: state.tweets.map(t =>
          t.position === action.position
            ? {
                ...t,
                media: [...(t.media || []), action.media],
                media_content_media_ids: [...t.media_content_media_ids, action.media.id],
              }
            : t
        ),
      };

    case 'REMOVE_MEDIA':
      return {
        ...state,
        tweets: state.tweets.map(t =>
          t.position === action.position
            ? {
                ...t,
                media: (t.media || []).filter(m => m.id !== action.mediaId),
                media_content_media_ids: t.media_content_media_ids.filter(id => id !== action.mediaId),
              }
            : t
        ),
      };

    case 'SET_QUOTE_URL':
      return {
        ...state,
        tweets: state.tweets.map(t =>
          t.position === action.position ? { ...t, quote_tweet_url: action.url } : t
        ),
      };

    case 'SET_DIRECTION':
      return { ...state, direction: action.direction };

    case 'SET_STATUS':
      return { ...state, status: action.status };

    case 'SET_GENERATION_STATUS':
      return { ...state, generation_status: action.status };

    case 'SET_SCHEDULED_AT':
      return { ...state, scheduled_at: action.scheduledAt };

    case 'MOVE_TWEET': {
      const { fromIndex, toIndex } = action;
      if (fromIndex === toIndex) return state;
      const reordered = [...state.tweets];
      const [moved] = reordered.splice(fromIndex, 1);
      reordered.splice(toIndex, 0, moved);
      return { ...state, tweets: renumberTweets(reordered) };
    }

    default:
      return state;
  }
}

const EMPTY_THREAD: XThread = {
  id: 0, post_id: 0, post_title: '', post_url: '', tweets: [],
  status: 'draft', direction: null, target_account: 'personal',
  scheduled_at: null, posted_at: null,
  generation_status: null, generation_response: null, generation_prompt: null,
  tool_call_log: null, generated_at: null,
  root_tweet_id: null, thread_url: null, last_error: null, error_count: 0,
  atoms: [], avatar_url: null, alt_tweets: null, post_to_org: false,
  org_status: null, org_thread_url: null, org_last_error: null, stale: false,
  posting_mode: 'auto', max_tweet_chars: null, target_tweet_count: null,
  writing_voice_id: null, created_at: '', updated_at: '',
};

// ─── Helpers ─────────────────────────────────────────────────────

/** Extract the first tweet URL from text (x.com or twitter.com status links). */
function extractTweetUrl(text: string): string | null {
  const match = text.match(/https?:\/\/(?:x\.com|twitter\.com)\/\w+\/status\/\d+/);
  return match ? match[0] : null;
}

// ─── X.com Dark Theme Constants ───────────────────────────────

const X_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const X_BG = '#000000';
const X_BORDER = '#2f3336';
const X_TEXT = '#e7e9ea';
const X_TEXT_SECONDARY = '#71767b';
const X_BLUE = '#1d9bf0';

// ─── Quote Tweet Preview ──────────────────────────────────────

interface QuoteTweetPreviewData {
  found: boolean;
  author_username?: string;
  author_name?: string;
  author_avatar_url?: string | null;
  text?: string;
  media_url?: string | null;
  tweet_url?: string;
  error?: string;
}

function QuoteTweetPreview({
  url, data, loading, onRemove, isLocked, copiedId, onCopyUrl,
}: {
  url: string;
  data: QuoteTweetPreviewData | null;
  loading: boolean;
  onRemove: () => void;
  isLocked: boolean;
  copiedId?: string | null;
  onCopyUrl?: (url: string, id: string) => void;
}) {
  // Loading skeleton
  if (loading) {
    return (
      <div
        data-testid="quote-tweet-loading"
        style={{
          marginTop: '8px', padding: '12px', borderRadius: '16px',
          border: `1px solid ${X_BORDER}`, background: 'transparent',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div style={{ width: '20px', height: '20px', borderRadius: '50%', background: X_BORDER, animation: 'pulse 1.5s infinite' }} />
          <div style={{ width: '120px', height: '12px', borderRadius: '4px', background: X_BORDER, animation: 'pulse 1.5s infinite' }} />
        </div>
        <div style={{ marginTop: '8px', width: '80%', height: '12px', borderRadius: '4px', background: X_BORDER, animation: 'pulse 1.5s infinite' }} />
      </div>
    );
  }

  // Fallback: URL link when not found
  if (!data || !data.found) {
    return (
      <div
        data-testid="quote-tweet-fallback"
        style={{
          marginTop: '8px', padding: '10px 12px', borderRadius: '16px',
          border: `1px solid ${X_BORDER}`, background: 'transparent',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        }}
      >
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: X_BLUE, fontSize: '13px', fontFamily: X_FONT, textDecoration: 'none' }}
        >
          {url}
        </a>
        {!isLocked && (
          <button
            onClick={onRemove}
            style={{ color: X_TEXT_SECONDARY, background: 'none', border: 'none', cursor: 'pointer', fontSize: '16px', padding: '0 4px' }}
            title="Remove quote tweet"
            data-testid="quote-tweet-remove"
          >
            ×
          </button>
        )}
      </div>
    );
  }

  // Rich preview card
  const initial = (data.author_name || data.author_username || '?')[0].toUpperCase();

  return (
    <div
      data-testid="quote-tweet-preview"
      style={{
        marginTop: '8px', padding: '12px', borderRadius: '16px',
        border: `1px solid ${X_BORDER}`, background: 'transparent',
        position: 'relative',
      }}
    >
      {/* Action buttons */}
      <div style={{ position: 'absolute', top: '8px', right: '8px', display: 'flex', gap: '4px', alignItems: 'center' }}>
        {onCopyUrl && (
          <button
            onClick={() => onCopyUrl(url, `quote-${url}`)}
            style={{
              color: copiedId === `quote-${url}` ? X_BLUE : X_TEXT_SECONDARY,
              background: 'none', border: 'none', cursor: 'pointer',
              fontSize: '12px', padding: '0 4px',
            }}
            title="Copy quote tweet URL"
            data-testid="quote-tweet-copy"
          >
            {copiedId === `quote-${url}` ? '✓' : '📋'}
          </button>
        )}
        {!isLocked && (
          <button
            onClick={onRemove}
            style={{
              color: X_TEXT_SECONDARY, background: 'none', border: 'none',
              cursor: 'pointer', fontSize: '16px', padding: '0 4px',
            }}
            title="Remove quote tweet"
            data-testid="quote-tweet-remove"
          >
            ×
          </button>
        )}
      </div>

      {/* Author row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
        {data.author_avatar_url ? (
          <img
            src={data.author_avatar_url}
            alt={data.author_username}
            style={{ width: '20px', height: '20px', borderRadius: '50%' }}
          />
        ) : (
          <div style={{
            width: '20px', height: '20px', borderRadius: '50%',
            background: X_BORDER, color: X_TEXT, fontSize: '11px', fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            {initial}
          </div>
        )}
        <span style={{ fontSize: '13px', fontWeight: 700, color: X_TEXT, fontFamily: X_FONT }}>
          {data.author_name}
        </span>
        <span style={{ fontSize: '13px', color: X_TEXT_SECONDARY, fontFamily: X_FONT }}>
          @{data.author_username}
        </span>
      </div>

      {/* Tweet text */}
      {data.text && (
        <div style={{
          fontSize: '13px', color: X_TEXT, fontFamily: X_FONT, lineHeight: '1.4',
          display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
        }}>
          {data.text}
        </div>
      )}

      {/* Media thumbnail */}
      {data.media_url && (
        <img
          src={data.media_url}
          alt="Tweet media"
          style={{ marginTop: '8px', borderRadius: '12px', width: '100%', height: 'auto' }}
        />
      )}
    </div>
  );
}

// ─── Link Card Preview ───────────────────────────────────────
//
// Renders card_url as a compact link card (for non-tweet URLs like article links).
// Tweet URLs are handled by QuoteTweetPreview — this handles everything else.

function LinkCardPreview({ url, isLocked }: { url: string; isLocked: boolean }) {
  let hostname = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.replace(/^www\./, '');
    pathname = parsed.pathname;
  } catch {
    hostname = url;
  }

  return (
    <div
      data-testid="link-card-preview"
      style={{
        marginTop: '8px',
        padding: '12px',
        borderRadius: '16px',
        border: `1px solid ${X_BORDER}`,
        background: 'transparent',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
      }}
    >
      {/* Link icon */}
      <svg width="18" height="18" viewBox="0 0 24 24" fill={X_TEXT_SECONDARY} style={{ flexShrink: 0 }}>
        <path d="M11.96 10.32a1 1 0 00-1.41 1.41l.7.7a3.56 3.56 0 005.02 0l2.83-2.83a3.56 3.56 0 000-5.02 3.56 3.56 0 00-5.02 0l-1.6 1.6a1 1 0 001.41 1.41l1.6-1.6a1.56 1.56 0 012.2 0 1.56 1.56 0 010 2.2l-2.83 2.83a1.56 1.56 0 01-2.2 0l-.7-.7zm.08 3.36a1 1 0 001.41-1.41l-.7-.7a3.56 3.56 0 00-5.02 0L4.9 14.4a3.56 3.56 0 000 5.02 3.56 3.56 0 005.02 0l1.6-1.6a1 1 0 00-1.41-1.41l-1.6 1.6a1.56 1.56 0 01-2.2 0 1.56 1.56 0 010-2.2l2.83-2.83a1.56 1.56 0 012.2 0l.7.7z" />
      </svg>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        style={{
          color: X_TEXT,
          fontSize: '13px',
          fontFamily: X_FONT,
          textDecoration: 'none',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        <span style={{ color: X_TEXT_SECONDARY }}>{hostname}</span>
        <span>{pathname}</span>
      </a>
    </div>
  );
}

// ─── Debug Panel ──────────────────────────────────────────────

type DebugTab = 'reasoning' | 'prompt' | 'tools' | 'messages';

function DebugPanel({ thread }: { thread: XThread }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DebugTab>('reasoning');

  const hasData = thread.generation_response || thread.generation_prompt || thread.tool_call_log;
  if (!hasData) return null;

  const toolCalls = thread.tool_call_log?.tool_calls || [];
  const messages = thread.tool_call_log?.messages || [];
  const totalDuration = thread.tool_call_log?.duration_ms;
  const model = thread.tool_call_log?.model;

  const tabStyle = (t: DebugTab) => ({
    padding: '4px 12px',
    fontSize: '11px',
    fontFamily: 'monospace',
    border: 'none',
    borderBottom: tab === t ? `2px solid ${X_BLUE}` : '2px solid transparent',
    background: 'transparent',
    color: tab === t ? X_TEXT : X_TEXT_SECONDARY,
    cursor: 'pointer' as const,
  });

  return (
    <div style={{ marginTop: '8px' }}>
      <button
        onClick={() => setOpen(!open)}
        style={{ fontSize: '12px', color: X_TEXT_SECONDARY, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'monospace' }}
        data-testid="debug-toggle"
      >
        {open ? '[-]' : '[+]'} Debug
        {totalDuration ? ` (${(totalDuration / 1000).toFixed(1)}s` : ''}
        {model ? `, ${model}` : ''}
        {toolCalls.length > 0 ? `, ${toolCalls.length} tool calls)` : totalDuration ? ')' : ''}
      </button>

      {open && (
        <div style={{
          marginTop: '6px',
          border: `1px solid ${X_BORDER}`,
          borderRadius: '8px',
          background: '#0a0a0a',
          height: '75vh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }} data-testid="debug-panel">
          {/* Tab bar */}
          <div style={{ display: 'flex', borderBottom: `1px solid ${X_BORDER}`, padding: '0 8px', flexShrink: 0 }}>
            <button style={tabStyle('reasoning')} onClick={() => setTab('reasoning')} data-testid="debug-tab-reasoning">Reasoning</button>
            <button style={tabStyle('prompt')} onClick={() => setTab('prompt')} data-testid="debug-tab-prompt">Prompt</button>
            <button style={tabStyle('tools')} onClick={() => setTab('tools')} data-testid="debug-tab-tools">
              Tools{toolCalls.length > 0 ? ` (${toolCalls.length})` : ''}
            </button>
            <button style={tabStyle('messages')} onClick={() => setTab('messages')} data-testid="debug-tab-messages">
              Messages{messages.length > 0 ? ` (${messages.length})` : ''}
            </button>
          </div>

          {/* Tab content */}
          <div style={{ flex: 1, overflow: 'auto', padding: '10px', fontSize: '11px', fontFamily: 'monospace', color: X_TEXT_SECONDARY, lineHeight: '1.5' }}>
            {tab === 'reasoning' && (
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {thread.generation_response || '(no reasoning data)'}
              </pre>
            )}

            {tab === 'prompt' && (
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {thread.generation_prompt || '(no prompt data)'}
              </pre>
            )}

            {tab === 'tools' && (
              <div>
                {toolCalls.length === 0 ? (
                  <span>(no tool calls recorded)</span>
                ) : (
                  toolCalls.map((tc, i) => (
                    <ToolCallDetail key={i} tc={tc} index={i} />
                  ))
                )}
              </div>
            )}

            {tab === 'messages' && (
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {messages.length === 0 ? '(no messages recorded)' : JSON.stringify(messages, null, 2)}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ToolCallDetail({ tc, index }: { tc: ToolCallEntry; index: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div style={{ marginBottom: '8px', borderBottom: `1px solid ${X_BORDER}`, paddingBottom: '8px' }}>
      <div
        style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px' }}
        onClick={() => setExpanded(!expanded)}
      >
        <span style={{ color: X_TEXT }}>{expanded ? '[-]' : '[+]'}</span>
        <span style={{ color: X_BLUE, fontWeight: 600 }}>{tc.name}</span>
        <span style={{ color: X_TEXT_SECONDARY }}>
          {tc.duration_ms}ms
          {tc.result_count != null ? ` · ${tc.result_count} results` : ''}
          {` · ${(tc.result_length / 1024).toFixed(1)}KB`}
        </span>
      </div>
      {expanded && (
        <pre style={{ margin: '6px 0 0 20px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: X_TEXT_SECONDARY }}>
          {JSON.stringify(tc.input, null, 2)}
        </pre>
      )}
    </div>
  );
}

// ─── Character Counter ─────────────────────────────────────────

function CharacterCounter({ text, charLimit = 280 }: { text: string; charLimit?: number }) {
  const { weightedLength } = parseTweet(text);
  const remaining = charLimit - weightedLength;
  const color = remaining < 0 ? '#f4212e'
    : remaining <= 20 ? '#ffd400'
    : X_TEXT_SECONDARY;

  // X.com uses a circular progress indicator
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const progress = Math.min(weightedLength / charLimit, 1);
  const strokeDashoffset = circumference * (1 - progress);

  return (
    <div className="flex items-center gap-1.5">
      <svg width="24" height="24" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r={radius} fill="none" stroke={X_BORDER} strokeWidth="2" />
        <circle
          cx="12" cy="12" r={radius} fill="none" stroke={color} strokeWidth="2"
          strokeDasharray={circumference} strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          style={{ transform: 'rotate(-90deg)', transformOrigin: 'center', transition: 'stroke-dashoffset 0.2s' }}
        />
      </svg>
      {remaining <= 20 && (
        <span style={{ color, fontSize: '13px', fontFamily: X_FONT }} className="tabular-nums">
          {remaining}
        </span>
      )}
    </div>
  );
}

// ─── Status Badge ──────────────────────────────────────────────

function StatusBadge({ status }: { status: ThreadStatus }) {
  const styles: Record<ThreadStatus, string> = {
    draft: 'bg-gray-100 text-gray-700',
    scheduled: 'bg-amber-100 text-amber-800',
    posting: 'bg-blue-100 text-blue-800',
    posted: 'bg-green-100 text-green-800',
    failed: 'bg-red-100 text-red-800',
    cancelled: 'bg-gray-100 text-gray-500',
  };

  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${styles[status] || styles.draft}`}>
      {status.charAt(0).toUpperCase() + status.slice(1)}
      {status === 'posting' && '...'}
    </span>
  );
}


// ─── Media Grid ───────────────────────────────────────────────
//
// X.com-style media layout: 1=full, 2=side-by-side, 3=1+2 row, 4=2x2.
// ~200px height, rounded corners, hover-to-remove.

function MediaGrid({
  media, isLocked, onRemove,
}: {
  media: TweetMedia[];
  isLocked: boolean;
  onRemove: (mediaId: number) => void;
}) {
  if (!media || media.length === 0) return null;

  const count = media.length;

  return (
    <div
      className="mt-3"
      style={{ borderRadius: '16px', border: `1px solid ${X_BORDER}`, overflow: 'hidden' }}
      data-testid="media-grid"
      data-media-count={count}
    >
      {count === 1 ? (
        <div className="relative group">
          <img src={media[0].url} alt="" style={{ width: '100%', display: 'block' }} />
          <div className="absolute top-1.5 right-1.5 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
            <button
              onClick={() => window.open(media[0].url, '_blank')}
              className="w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center"
              title="Open image in new tab"
              data-testid={`open-media-${media[0].id}`}
            >
              ↗
            </button>
            {!isLocked && (
              <button
                onClick={() => onRemove(media[0].id)}
                className="w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center"
                data-testid={`remove-media-${media[0].id}`}
              >
                &times;
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid gap-0.5" style={{ gridTemplateColumns: '1fr 1fr' }}>
          {media.map((m, idx) => (
            <div
              key={m.id}
              className="relative group overflow-hidden"
              style={{
                aspectRatio: count <= 2 ? '16/9' : '1/1',
                ...(count === 3 && idx === 0 ? { gridRow: 'span 2', aspectRatio: '9/16' } : {}),
              }}
            >
              <img src={m.url} alt="" className="w-full h-full object-cover" />
              <div className="absolute top-1.5 right-1.5 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                <button
                  onClick={() => window.open(m.url, '_blank')}
                  className="w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center"
                  title="Open image in new tab"
                  data-testid={`open-media-${m.id}`}
                >
                  ↗
                </button>
                {!isLocked && (
                  <button
                    onClick={() => onRemove(m.id)}
                    className="w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center"
                    data-testid={`remove-media-${m.id}`}
                  >
                    &times;
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Tweet Card (X.com Composer Style) ────────────────────────
//
// ─── Sortable wrapper for drag-to-reorder ──────────────────────
function SortableTweetCard({ id, disabled, children }: { id: string; disabled: boolean; children: (dragListeners: SyntheticListenerMap | undefined) => React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    position: 'relative' as const,
  };
  return (
    <div ref={setNodeRef} style={style} {...attributes}>
      {children(disabled ? undefined : listeners)}
    </div>
  );
}

// Visual structure:
//   ┌─ Number circle ──── Thread connector line
//   │   Borderless textarea (paste tweet URLs here → auto-detected)
//   │   MediaGrid (full-width images)
//   │   QuoteTweetPreview (auto-detected from text URL; remove strips URL from text)
//   │   Toolbar: [upload] [remove-quote?] --- [char count] [regen] [fit] [split] [delete]
//   └── "add tweet" dashed button

function TweetCard({
  tweet, isGenerating, isLast, tweetActionLoading, onTextChange, onDelete, onAddAfter,
  onRegenerate, onRewriteToFit, onSplit, onPaste, onUpload, onRemoveMedia, onQuoteUrlChange,
  quotePreviewData, quotePreviewLoading, dragListeners, avatarUrl, charLimit, copiedId, onCopy,
  postingMode,
}: {
  tweet: Tweet;
  isGenerating: boolean;
  isLast: boolean;
  tweetActionLoading: number | null;
  onTextChange: (position: number, text: string) => void;
  onDelete: (position: number) => void;
  onAddAfter: (position: number) => void;
  onRegenerate: (position: number) => void;
  onRewriteToFit: (position: number) => void;
  onSplit: (position: number) => void;
  onPaste: (e: React.ClipboardEvent, position: number) => void;
  onUpload: (file: File, position: number) => void;
  onRemoveMedia: (position: number, mediaId: number) => void;
  onQuoteUrlChange: (position: number, url: string | null) => void;
  quotePreviewData: Map<string, QuoteTweetPreviewData>;
  quotePreviewLoading: Set<string>;
  dragListeners?: SyntheticListenerMap;
  avatarUrl?: string | null;
  charLimit?: number;
  copiedId: string | null;
  onCopy: (text: string, id: string) => void;
  postingMode?: 'auto' | 'manual' | 'single';
}) {
  const isPosted = !!tweet.x_tweet_id;
  const isLocked = isPosted || isGenerating;
  const isThisTweetLoading = tweetActionLoading === tweet.position;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Detect quote tweet URL from the tweet text (or fall back to quote_tweet_url field for LLM-generated tweets)
  const detectedQuoteUrl = extractTweetUrl(tweet.text) || tweet.quote_tweet_url;

  // Auto-resize textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 'px';
    }
  }, [tweet.text]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUpload(file, tweet.position);
      e.target.value = '';
    }
  };

  return (
    <div className="relative" data-testid={`tweet-card-${tweet.position}`} style={{ fontFamily: X_FONT }}>
      {/* Thread layout: avatar + connector line + content */}
      <div className="flex gap-3">
        {/* Left column: avatar circle + connector line */}
        <div className="flex flex-col items-center" style={{ width: '40px', flexShrink: 0 }}>
          <div
            {...(dragListeners || {})}
            data-testid={dragListeners ? `drag-handle-${tweet.position}` : undefined}
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '50%',
              background: isPosted ? '#00ba7c' : '#333639',
              color: X_TEXT,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '15px',
              fontWeight: 700,
              fontFamily: X_FONT,
              cursor: dragListeners ? 'grab' : 'default',
              overflow: 'hidden',
            }}
          >
            {isPosted ? '\u2713' : avatarUrl ? (
              <img
                src={avatarUrl}
                alt="Avatar"
                data-testid="tweet-avatar-img"
                style={{ width: '40px', height: '40px', borderRadius: '50%', objectFit: 'cover' }}
              />
            ) : tweet.position + 1}
          </div>
          {/* Thread connector line */}
          {!isLast && (
            <div
              style={{ width: '2px', flex: 1, background: X_BORDER, marginTop: '4px' }}
              data-testid="thread-connector"
            />
          )}
        </div>

        {/* Right column: tweet content */}
        <div className="flex-1 min-w-0" style={{ paddingBottom: '16px', opacity: isThisTweetLoading ? 0.5 : 1 }}>
          {/* Posted indicator */}
          {isPosted && (
            <span style={{ color: '#00ba7c', fontSize: '13px', fontWeight: 500, fontFamily: X_FONT }} className="mb-1 inline-flex items-center gap-1">
              Posted
            </span>
          )}

          {/* Borderless textarea — X.com style */}
          <textarea
            ref={textareaRef}
            value={tweet.text}
            onChange={(e) => onTextChange(tweet.position, e.target.value)}
            onPaste={(e) => onPaste(e, tweet.position)}
            disabled={isLocked}
            placeholder="What's happening?"
            style={{
              width: '100%',
              resize: 'none',
              border: 'none',
              background: 'transparent',
              padding: 0,
              fontSize: '17px',
              lineHeight: '1.5',
              letterSpacing: 'normal',
              color: isLocked ? X_TEXT_SECONDARY : X_TEXT,
              fontFamily: X_FONT,
              minHeight: '40px',
              outline: 'none',
              cursor: isLocked ? 'not-allowed' : 'text',
            }}
            data-testid={`tweet-textarea-${tweet.position}`}
          />

          {/* Media grid */}
          <MediaGrid
            media={tweet.media || []}
            isLocked={isLocked}
            onRemove={(mediaId) => onRemoveMedia(tweet.position, mediaId)}
          />

          {/* Quote tweet preview — auto-detected from tweet text URL (manual mode only) */}
          {postingMode === 'manual' && detectedQuoteUrl && (
            <QuoteTweetPreview
              url={detectedQuoteUrl}
              data={quotePreviewData.get(detectedQuoteUrl) || null}
              loading={quotePreviewLoading.has(detectedQuoteUrl)}
              onRemove={() => {
                // Remove the URL from the tweet text
                const urlInText = extractTweetUrl(tweet.text);
                if (urlInText) {
                  onTextChange(tweet.position, tweet.text.replace(urlInText, '').trim());
                }
                onQuoteUrlChange(tweet.position, null);
              }}
              isLocked={isLocked}
              copiedId={copiedId}
              onCopyUrl={onCopy}
            />
          )}

          {/* Link card preview — for article URLs (non-tweet URLs like garryslist.org) */}
          {tweet.card_url && !extractTweetUrl(tweet.card_url) && (
            <LinkCardPreview url={tweet.card_url} isLocked={isLocked} />
          )}

          {/* Toolbar — X.com style icons */}
          {!isPosted && (
            <div className="flex items-center gap-0.5" style={{ marginTop: '8px', paddingTop: '8px', borderTop: `1px solid ${X_BORDER}` }}>
              {/* Left: media icons in X blue */}
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={isLocked || (tweet.media || []).length >= 4}
                style={{ padding: '6px', borderRadius: '50%', color: X_BLUE, background: 'transparent', border: 'none', cursor: 'pointer', opacity: (isLocked || (tweet.media || []).length >= 4) ? 0.3 : 1 }}
                title="Upload image"
                data-testid={`upload-button-${tweet.position}`}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M3 5.5C3 4.119 4.119 3 5.5 3h13C19.881 3 21 4.119 21 5.5v13c0 1.381-1.119 2.5-2.5 2.5h-13C4.119 21 3 19.881 3 18.5v-13zM5.5 5c-.276 0-.5.224-.5.5v9.086l3.293-3.293a1 1 0 011.414 0L13 14.586l1.293-1.293a1 1 0 011.414 0L19 16.586V5.5c0-.276-.224-.5-.5-.5h-13zM19 18.414l-3.793-3.793-1.293 1.293a1 1 0 01-1.414 0L9.207 12.62 5 16.828V18.5c0 .276.224.5.5.5h13c.276 0 .5-.224.5-.5v-.086zM9.5 9a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0z" />
                </svg>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleFileSelect}
                className="hidden"
                data-testid={`file-input-${tweet.position}`}
              />
              {/* Show remove-quote button only when a quote URL is detected */}
              {detectedQuoteUrl && (
                <button
                  onClick={() => {
                    const urlInText = extractTweetUrl(tweet.text);
                    if (urlInText) {
                      onTextChange(tweet.position, tweet.text.replace(urlInText, '').trim());
                    }
                    onQuoteUrlChange(tweet.position, null);
                  }}
                  style={{ padding: '6px', borderRadius: '50%', color: X_BLUE, background: 'transparent', border: 'none', cursor: 'pointer' }}
                  title="Remove quote tweet"
                  data-testid={`quote-button-${tweet.position}`}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M14.23 2.854c.98-.977 2.56-.977 3.54 0l3.376 3.372c.98.977.98 2.559 0 3.536L9.296 21.614c-.2.2-.47.312-.75.312H5.172c-.584 0-1.058-.474-1.058-1.059v-3.37c0-.282.112-.551.312-.751L14.23 2.854zm2.12 1.415a.5.5 0 00-.706 0L5.84 14.076v2.6h2.606L18.35 6.868a.5.5 0 000-.707L15.976 2.79l.375 1.48z" />
                  </svg>
                </button>
              )}

              {/* Spacer */}
              <div className="flex-1" />

              {/* Right: char counter + action buttons */}
              <CharacterCounter text={tweet.text} charLimit={charLimit} />

              <div style={{ width: '1px', height: '20px', background: X_BORDER, margin: '0 4px' }} />

              <button
                onClick={() => onCopy(tweet.text, `tweet-${tweet.position}`)}
                style={{ fontSize: '12px', padding: '4px 8px', color: copiedId === `tweet-${tweet.position}` ? X_BLUE : X_TEXT_SECONDARY, fontFamily: X_FONT, fontWeight: 500, background: 'none', border: 'none', cursor: 'pointer' }}
                className="hover:opacity-80"
                title="Copy tweet text"
                data-testid={`copy-tweet-${tweet.position}`}
              >
                {copiedId === `tweet-${tweet.position}` ? 'Copied!' : 'Copy'}
              </button>
              <ActionButton
                onClick={() => onRegenerate(tweet.position)}
                loading={isThisTweetLoading}
                loadingText="..."
                disabled={isGenerating}
                className="hover:opacity-80"
                title="Regenerate this tweet with AI"
              >
                <span style={{ fontSize: '12px', padding: '4px 8px', color: X_TEXT_SECONDARY, fontFamily: X_FONT, fontWeight: 500 }}>Regen</span>
              </ActionButton>
              <ActionButton
                onClick={() => onRewriteToFit(tweet.position)}
                loading={isThisTweetLoading}
                disabled={isGenerating}
                className="hover:opacity-80"
                title="Rewrite to fit under 280 characters"
              >
                <span style={{ fontSize: '12px', padding: '4px 8px', color: X_TEXT_SECONDARY, fontFamily: X_FONT, fontWeight: 500 }}>Shorten</span>
              </ActionButton>
              <ActionButton
                onClick={() => onSplit(tweet.position)}
                loading={isThisTweetLoading}
                disabled={isGenerating}
                className="hover:opacity-80"
                title="Split this tweet into multiple tweets"
              >
                <span style={{ fontSize: '12px', padding: '4px 8px', color: X_TEXT_SECONDARY, fontFamily: X_FONT, fontWeight: 500 }}>Split up</span>
              </ActionButton>
              <ActionButton
                onClick={() => onDelete(tweet.position)}
                disabled={isGenerating}
                className="hover:opacity-80"
                title="Delete this tweet"
              >
                <span style={{ fontSize: '12px', padding: '4px 8px', color: X_TEXT_SECONDARY, fontFamily: X_FONT, fontWeight: 500 }}>Delete</span>
              </ActionButton>
            </div>
          )}
        </div>
      </div>

      {/* Add tweet + button on connector line */}
      {!isPosted && !isGenerating && (
        <div style={{ display: 'flex', justifyContent: 'flex-start', paddingLeft: '6px', marginTop: '-4px', marginBottom: isLast ? '0' : '-4px', position: 'relative', zIndex: 1 }}>
          <button
            onClick={() => onAddAfter(tweet.position)}
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '50%',
              border: `1px solid ${X_BORDER}`,
              background: X_BG,
              color: X_BLUE,
              fontSize: '18px',
              lineHeight: '1',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              transition: 'all 0.15s',
              fontFamily: X_FONT,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = X_BLUE; e.currentTarget.style.color = '#fff'; e.currentTarget.style.borderColor = X_BLUE; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = X_BG; e.currentTarget.style.color = X_BLUE; e.currentTarget.style.borderColor = X_BORDER; }}
            title="Add tweet after this one"
            data-testid={`add-tweet-after-${tweet.position}`}
          >
            +
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Mobile Action Bar (bottom bar for <768px) ───────────────────

// ─── Mobile Action Bar ────────────────────────────────────────
//
//   Layout: [ settings ]  [ stats · save ]  ────  [ ██ POST ██ ]
//
//   Post button is the dominant element — full pill, right-aligned.
//   Settings (gear) is a small icon, left side.
//   Stats + save status sit in the middle, secondary.

function MobileActionBar({ thread, threadStats, isPosting, postDisabled, postNowLoading, scheduleLoading, scheduledAt, saveStatus, postedCount, totalCount, onPostNow, onSchedule, onOpenSidebar }: {
  thread: XThread;
  threadStats: { tweetCount: number; totalChars: number; overLimitTweets: number[] };
  isPosting: boolean;
  postDisabled: boolean;
  postNowLoading: boolean;
  scheduleLoading: boolean;
  scheduledAt: string;
  saveStatus: 'saved' | 'saving' | 'unsaved' | 'error';
  postedCount: number;
  totalCount: number;
  onPostNow: () => void;
  onSchedule: () => void;
  onOpenSidebar: () => void;
}) {
  const saveColor = saveStatus === 'saved' ? '#00ba7c'
    : saveStatus === 'error' ? '#f4212e'
    : saveStatus === 'saving' ? X_TEXT_SECONDARY
    : '#ffd400';

  return (
    <div
      style={{
        borderTop: `1px solid ${X_BORDER}`, background: '#16181c',
        padding: '10px 12px calc(10px + env(safe-area-inset-bottom, 0px))',
        fontFamily: X_FONT, display: 'flex',
        alignItems: 'center', gap: '12px', flexShrink: 0,
      }}
      data-testid="mobile-action-bar"
    >
      {/* Settings — opens full sidebar overlay */}
      <button
        onClick={onOpenSidebar}
        style={{
          color: X_TEXT_SECONDARY, background: 'none', border: 'none',
          cursor: 'pointer', padding: '6px', flexShrink: 0,
        }}
        data-testid="mobile-sidebar-toggle"
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M12 15.5A3.5 3.5 0 1 0 12 8.5a3.5 3.5 0 0 0 0 7z" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>

      {/* Stats + save status */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: X_TEXT_SECONDARY }}>
        <span>{threadStats.tweetCount}t</span>
        {threadStats.overLimitTweets.length > 0 && (
          <span style={{ color: '#f4212e' }}>{threadStats.overLimitTweets.length} over</span>
        )}
        <span style={{
          width: '6px', height: '6px', borderRadius: '50%',
          background: saveColor,
        }} />
      </div>

      {/* Spacer */}
      <div style={{ flex: 1 }} />

      {/* Posting progress — shown during active post */}
      {isPosting && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span className="inline-block w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" style={{ color: X_BLUE }} />
          <span style={{ fontSize: '13px', color: X_BLUE, fontWeight: 600 }}>
            {postedCount}/{totalCount}
          </span>
        </div>
      )}

      {/* ── Primary CTA: dynamic Post Now / Schedule (auto mode only on mobile) ── */}
      {(thread.status === 'draft' || thread.status === 'scheduled') && (() => {
        const isScheduleAction = !!scheduledAt;
        const loading = isScheduleAction ? scheduleLoading : postNowLoading;
        const disabled = postDisabled || loading;
        return (
          <button
            onClick={isScheduleAction ? onSchedule : onPostNow}
            disabled={disabled}
            style={{
              padding: '10px 28px', fontSize: '15px', fontWeight: 700,
              fontFamily: X_FONT,
              background: isScheduleAction ? '#ffd400' : X_BLUE,
              color: isScheduleAction ? '#0f1419' : '#fff',
              borderRadius: '9999px', border: 'none', flexShrink: 0,
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.5 : 1,
            }}
            data-testid="mobile-post-now"
          >
            {loading
              ? (isScheduleAction ? 'Scheduling...' : 'Posting...')
              : (isScheduleAction ? `Schedule ${formatScheduleLabel(scheduledAt)}` : 'Post')}
          </button>
        );
      })()}

      {/* Posted state: View on X */}
      {thread.status === 'posted' && thread.thread_url && (
        <a
          href={thread.thread_url}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            padding: '10px 24px', fontSize: '15px', fontWeight: 700, fontFamily: X_FONT,
            background: X_BLUE, color: '#fff', borderRadius: '9999px', textDecoration: 'none',
            flexShrink: 0,
          }}
          data-testid="mobile-view-on-x"
        >
          View on X
        </a>
      )}

      {/* Failed state: Retry */}
      {thread.status === 'failed' && (
        <button
          onClick={onPostNow}
          disabled={postDisabled || postNowLoading}
          style={{
            padding: '10px 24px', fontSize: '15px', fontWeight: 700,
            fontFamily: X_FONT, background: '#f4212e', color: '#fff',
            borderRadius: '9999px', border: 'none', flexShrink: 0,
            cursor: (postDisabled || postNowLoading) ? 'not-allowed' : 'pointer',
            opacity: (postDisabled || postNowLoading) ? 0.5 : 1,
          }}
          data-testid="mobile-post-now"
        >
          {postNowLoading ? 'Retrying...' : 'Retry'}
        </button>
      )}
    </div>
  );
}

// ─── Connection Status Sub-Component ────────────────────────────

function ConnectionStatus({ connection, label }: { connection: XConnection | OrgConnection | null; label: string }) {
  if (connection?.connected) {
    return (
      <div className="flex items-center gap-3">
        <div style={{ position: 'relative' }}>
          {connection.avatar_url ? (
            <img src={connection.avatar_url} alt="" style={{ width: '36px', height: '36px', borderRadius: '50%' }} />
          ) : (
            <div style={{ width: '36px', height: '36px', borderRadius: '50%', background: X_BORDER, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill={X_TEXT_SECONDARY}><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 3c1.66 0 3 1.34 3 3s-1.34 3-3 3-3-1.34-3-3 1.34-3 3-3zm0 14.2c-2.5 0-4.71-1.28-6-3.22.03-1.99 4-3.08 6-3.08 1.99 0 5.97 1.09 6 3.08-1.29 1.94-3.5 3.22-6 3.22z"/></svg>
            </div>
          )}
          <div style={{
            position: 'absolute', bottom: '-1px', right: '-1px', width: '12px', height: '12px',
            borderRadius: '50%', border: '2px solid #16181c',
            background: connection.has_valid_token ? '#00ba7c' : '#d97706',
          }} />
        </div>
        <div>
          <div style={{ fontSize: '13px', color: X_TEXT, fontWeight: 600 }}>
            {connection.display_name || label}
          </div>
          {connection.username && (
            <div style={{ fontSize: '12px', color: X_TEXT_SECONDARY }}>
              @{connection.username}
            </div>
          )}
          {!connection.has_valid_token && (
            <a href={connection.account_url || '/account'} style={{ fontSize: '12px', color: '#d97706', textDecoration: 'underline' }}>
              Reconnect &rarr;
            </a>
          )}
          {connection.has_valid_token && (
            <a href={connection.account_url || '/account'} style={{ fontSize: '12px', color: X_TEXT_SECONDARY, textDecoration: 'none' }}>
              Manage &rarr;
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <div style={{ fontSize: '13px', color: '#f4212e', marginBottom: '6px' }}>
        {label} not connected
      </div>
      <a
        href={connection?.account_url || '/account'}
        style={{
          display: 'inline-block', padding: '6px 14px', fontSize: '13px', fontWeight: 600,
          color: X_TEXT, background: X_BORDER, borderRadius: '9999px', textDecoration: 'none',
        }}
      >
        Connect {label} &rarr;
      </a>
    </div>
  );
}

// ─── Main Component ────────────────────────────────────────────

interface VoiceOption {
  id: number;
  name: string;
  owner_name: string;
  is_primary: boolean;
}

interface XThreadDesignerProps {
  postId: number;
  initialThreadId: number | null;
  csrfToken: string;
  availableVoices: VoiceOption[];
  initialVoiceId: number | null;
}

export function XThreadDesigner({ postId, initialThreadId, csrfToken, availableVoices = [], initialVoiceId = null }: XThreadDesignerProps) {
  const [thread, dispatch] = useReducer(threadReducer, EMPTY_THREAD);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  const [tweetActionLoading, setTweetActionLoading] = useState<number | null>(null);
  const [regenLoading, setRegenLoading] = useState(false);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [postNowLoading, setPostNowLoading] = useState(false);
  const [direction, setDirection] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [xConnection, setXConnection] = useState<XConnection | null>(null);

  const [elapsedTime, setElapsedTime] = useState(0);
  const { toast, showToast } = useToast();

  // Quote tweet preview state
  const [quotePreviewData, setQuotePreviewData] = useState<Map<string, QuoteTweetPreviewData>>(new Map());
  const [quotePreviewLoading, setQuotePreviewLoading] = useState<Set<string>>(new Set());
  const quotePreviewCacheRef = useRef<Map<string, QuoteTweetPreviewData>>(new Map());

  const pollingRef = useRef<number | null>(null);
  const postingPollingRef = useRef<number | null>(null);
  const startTimeRef = useRef<number | null>(null);
  const postingStartTimeRef = useRef<number | null>(null);
  const saveVersionRef = useRef(0);
  const [postingElapsed, setPostingElapsed] = useState(0);
  const [resetLoading, setResetLoading] = useState(false);
  const [orgConnection, setOrgConnection] = useState<OrgConnection | null>(null);
  const [postingMode, setPostingMode] = useState<'auto' | 'manual' | 'single'>('auto');
  const [modeChangeLoading, setModeChangeLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [voiceId, setVoiceId] = useState<number | null>(initialVoiceId);
  const [eligiblePosters, setEligiblePosters] = useState<EligiblePoster[]>([]);
  const [selectedPosterId, setSelectedPosterId] = useState<number | null>(null);

  // ─── Dynamic account labels (from connection data) ──────────
  const personalUsername = xConnection?.username ? `@${xConnection.username}` : 'Personal account';
  const orgUsername = orgConnection?.username ? `@${orgConnection.username}` : 'Org account';

  // ─── Multi-thread sidebar state ─────────────────────────────
  const [selectedThreadId, setSelectedThreadId] = useState<number | null>(initialThreadId);
  const [threadList, setThreadList] = useState<ThreadListItem[]>([]);
  const [threadListLoading, setThreadListLoading] = useState(true);
  const [createLoading, setCreateLoading] = useState(false);
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(false);

  const isGenerating = thread.generation_status === 'generating';
  const isPosting = thread.status === 'posting';
  const isEditable = thread.status === 'draft' && !isGenerating;

  // ─── Responsive layout ──────────────────────────────────────────
  //   Mobile (<768px):     both sidebars hidden, bottom action bar + fullscreen overlays
  //   Tablet (768-1023px): left sidebar collapsed to drawer, right sidebar at 200px
  //   Desktop (≥1024px):   left sidebar at 220px, right sidebar at 280px
  const isMobile = useMediaQuery('(max-width: 767px)');
  const isTablet = useMediaQuery('(min-width: 768px) and (max-width: 1023px)');
  const showLeftSidebar = !isMobile && !isTablet;
  const leftSidebarWidth = 220;
  const rightSidebarWidth = isMobile ? 0 : isTablet ? 200 : 280;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const copyToClipboard = useCallback((text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  }, []);

  // Single source of truth — used by sidebar Post button + mobile action bar
  // For org threads, check org connection instead of personal
  const targetConnection = thread.target_account === 'org' ? orgConnection : xConnection;
  const postDisabled = isGenerating || thread.tweets.length === 0 ||
    !targetConnection?.connected || !targetConnection?.has_valid_token;

  // Default selectedPosterId to current user's connection when eligible posters load
  useEffect(() => {
    if (eligiblePosters.length > 0 && selectedPosterId === null) {
      // Prefer the current user's connection (matching xConnection.username)
      const currentUserPoster = xConnection?.username
        ? eligiblePosters.find(p => p.username === xConnection.username)
        : null;
      setSelectedPosterId(currentUserPoster?.id ?? eligiblePosters[0].id);
    }
  }, [eligiblePosters, selectedPosterId, xConnection]);

  // ─── Drag-to-reorder sensors ──────────────────────────────────
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor),
  );

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const fromIndex = thread.tweets.findIndex(t => `tweet-${t.position}` === active.id);
    const toIndex = thread.tweets.findIndex(t => `tweet-${t.position}` === over.id);
    if (fromIndex !== -1 && toIndex !== -1) {
      dispatch({ type: 'MOVE_TWEET', fromIndex, toIndex });
    }
  }, [thread.tweets]);

  // ─── Quote tweet preview fetching ──────────────────────────────

  const previewUrl = useMemo(() => {
    return `/admin/x_threads/quote_tweet_preview`;
  }, []);

  const fetchQuotePreview = useCallback(async (url: string) => {
    // Already cached?
    if (quotePreviewCacheRef.current.has(url)) {
      setQuotePreviewData(prev => new Map(prev).set(url, quotePreviewCacheRef.current.get(url)!));
      return;
    }

    // Mark loading
    setQuotePreviewLoading(prev => new Set(prev).add(url));

    try {
      const response = await fetch(`${previewUrl}?url=${encodeURIComponent(url)}`, {
        headers: { 'Accept': 'application/json' },
      });
      const data: QuoteTweetPreviewData = await response.json();
      quotePreviewCacheRef.current.set(url, data);
      setQuotePreviewData(prev => new Map(prev).set(url, data));
    } catch {
      const fallback: QuoteTweetPreviewData = { found: false };
      quotePreviewCacheRef.current.set(url, fallback);
      setQuotePreviewData(prev => new Map(prev).set(url, fallback));
    } finally {
      setQuotePreviewLoading(prev => {
        const next = new Set(prev);
        next.delete(url);
        return next;
      });
    }
  }, [previewUrl]);

  // Auto-fetch previews for tweets with quote tweet URLs (detected from text or set on field)
  useEffect(() => {
    for (const tweet of thread.tweets) {
      const url = extractTweetUrl(tweet.text) || tweet.quote_tweet_url;
      if (url && !quotePreviewCacheRef.current.has(url)) {
        fetchQuotePreview(url);
      }
    }
  }, [thread.tweets, fetchQuotePreview]);

  // ─── Debounced auto-save ─────────────────────────────────────

  const tweetsJson = useMemo(() => JSON.stringify(thread.tweets), [thread.tweets]);
  const debouncedTweets = useDebounce(tweetsJson, 500);
  const constraintsKey = `${thread.max_tweet_chars ?? ''}-${thread.target_tweet_count ?? ''}`;
  const debouncedConstraints = useDebounce(constraintsKey, 500);

  useEffect(() => {
    if (!thread.id || loading || isGenerating) return;
    // Skip first render (initial load)
    if (saveVersionRef.current === 0) {
      saveVersionRef.current = 1;
      return;
    }

    const doSave = async () => {
      setSaveStatus('saving');
      try {
        const response = await fetch(`/admin/x_threads/${thread.id}.json`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
            'Accept': 'application/json',
          },
          body: JSON.stringify({
            x_thread: {
              tweets: JSON.parse(debouncedTweets),
              direction: thread.direction,
              max_tweet_chars: thread.max_tweet_chars,
              target_tweet_count: thread.target_tweet_count,
            },
          }),
        });
        if (!response.ok) throw new Error('Save failed');
        setSaveStatus('saved');
      } catch {
        setSaveStatus('error');
      }
    };

    doSave();
  }, [debouncedTweets, debouncedConstraints]); // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Fetch thread ────────────────────────────────────────────

  // Fetch the thread list for this post
  const fetchThreadList = useCallback(async () => {
    try {
      const response = await fetch(`/admin/x_threads/by_post?post_id=${postId}`, {
        headers: { 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error('Failed to load threads');
      const data = await response.json();
      setThreadList(data.threads || []);
      if (data.x_connection) setXConnection(data.x_connection);
      if (data.org_connection) setOrgConnection(data.org_connection);
      if (data.eligible_posters) setEligiblePosters(data.eligible_posters);
      return data.threads as ThreadListItem[];
    } catch (err) {
      console.error('Failed to load thread list:', err);
      return [];
    } finally {
      setThreadListLoading(false);
    }
  }, [postId]);

  // Fetch a single thread by ID
  const fetchThread = useCallback(async (threadId: number) => {
    try {
      const response = await fetch(`/admin/x_threads/${threadId}.json`, {
        headers: { 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error('Failed to load thread');
      const data = await response.json();
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      if (data.org_connection) setOrgConnection(data.org_connection);
      if (data.eligible_posters) setEligiblePosters(data.eligible_posters);
      if (data.thread.posted_by_id) setSelectedPosterId(data.thread.posted_by_id);
      setDirection(data.thread.direction || '');
      setPostingMode(data.thread.posting_mode || 'auto');
      setVoiceId(data.thread.writing_voice_id ?? null);
      if (data.thread.scheduled_at) {
        setScheduledAt(formatLocalDatetime(new Date(data.thread.scheduled_at)));
      }
      saveVersionRef.current = 0; // Reset save tracking for new thread
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial load: fetch thread list, then load the selected thread
  useEffect(() => {
    const init = async () => {
      const threads = await fetchThreadList();
      const threadId = selectedThreadId || threads[0]?.id;
      if (threadId) {
        setSelectedThreadId(threadId);
        await fetchThread(threadId);
      } else {
        setLoading(false);
      }
    };
    init();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Handle thread switching
  const handleSelectThread = useCallback(async (threadId: number) => {
    if (threadId === selectedThreadId) return;
    // Clear polling
    if (pollingRef.current) { clearInterval(pollingRef.current); pollingRef.current = null; }
    if (postingPollingRef.current) { clearInterval(postingPollingRef.current); postingPollingRef.current = null; }

    setSelectedThreadId(threadId);
    setLoading(true);
    setError(null);
    await fetchThread(threadId);
  }, [selectedThreadId, fetchThread]);

  // Shared helper for creating threads/posts via different endpoints
  const createXThread = useCallback(async (url: string, targetAccount: TargetAccount, label: string) => {
    setCreateLoading(true);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ post_id: postId, target_account: targetAccount, writing_voice_id: voiceId }),
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to create ${label.toLowerCase()}`);
      }
      const data = await response.json();
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      if (data.org_connection) setOrgConnection(data.org_connection);
      setSelectedThreadId(data.thread.id);
      setDirection(data.thread.direction || '');
      setPostingMode(data.thread.posting_mode || 'auto');
      setVoiceId(data.thread.writing_voice_id ?? null);
      saveVersionRef.current = 0;
      setLoading(false);
      await fetchThreadList();
      const username = targetAccount === 'org' ? orgConnection?.username : xConnection?.username;
      showToast(`${label} created for @${username || targetAccount}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : `Failed to create ${label.toLowerCase()}`);
    } finally {
      setCreateLoading(false);
    }
  }, [postId, csrfToken, fetchThreadList, showToast, orgConnection, xConnection]);

  // Handle thread creation (multi-tweet, AI-designed)
  const handleCreateThread = useCallback((targetAccount: TargetAccount) =>
    createXThread('/admin/x_threads', targetAccount, 'Thread'), [createXThread]);

  // Handle post creation (single-tweet via quick compose)
  const handleCreatePost = useCallback((targetAccount: TargetAccount) =>
    createXThread('/admin/x_threads/quick_compose', targetAccount, 'Post'), [createXThread]);

  // Handle thread deletion
  const handleDeleteThread = useCallback(async (threadId: number) => {
    try {
      const response = await fetch(`/admin/x_threads/${threadId}.json`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error('Failed to delete thread');

      const threads = await fetchThreadList();
      if (threadId === selectedThreadId) {
        if (pollingRef.current) { clearInterval(pollingRef.current); pollingRef.current = null; }
        if (postingPollingRef.current) { clearInterval(postingPollingRef.current); postingPollingRef.current = null; }
        const next = threads[0];
        if (next) {
          setSelectedThreadId(next.id);
          setLoading(true);
          setError(null);
          await fetchThread(next.id);
        } else {
          setSelectedThreadId(null);
          dispatch({ type: 'SET_THREAD', thread: EMPTY_THREAD });
        }
      }
      showToast('Thread deleted');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Delete failed');
    }
  }, [csrfToken, selectedThreadId, fetchThreadList, fetchThread, showToast]);


  // ─── Polling for generation ──────────────────────────────────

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
        const response = await fetch(`/admin/x_threads/${thread.id}/generation_status.json`, {
          headers: { 'Accept': 'application/json' },
        });
        const data = await response.json();

        if (data.generation_status !== 'generating') {
          dispatch({ type: 'SET_THREAD', thread: data.thread });
          if (data.x_connection) setXConnection(data.x_connection);
          if (data.generation_status === 'failed') {
            showToast(data.thread.last_error || 'Generation failed');
          } else {
            showToast(`Thread designed (${data.thread.tweets.length} tweets)`);
          }
          fetchThreadList(); // Refresh sidebar
        }
      } catch (err) {
        console.error('Polling error:', err);
      }
    };

    pollingRef.current = window.setInterval(poll, 2000);

    const timeInterval = setInterval(() => {
      if (startTimeRef.current) {
        setElapsedTime(Math.floor((Date.now() - startTimeRef.current) / 1000));
      }
    }, 1000);

    return () => {
      if (pollingRef.current) clearInterval(pollingRef.current);
      clearInterval(timeInterval);
    };
  }, [isGenerating, thread.id, showToast, fetchThreadList]);

  // ─── Polling for posting status ────────────────────────────────

  useEffect(() => {
    if (!isPosting) {
      if (postingPollingRef.current) {
        clearInterval(postingPollingRef.current);
        postingPollingRef.current = null;
      }
      postingStartTimeRef.current = null;
      setPostingElapsed(0);
      return;
    }

    postingStartTimeRef.current = Date.now();

    const poll = async () => {
      try {
        const response = await fetch(`/admin/x_threads/${thread.id}/generation_status.json`, {
          headers: { 'Accept': 'application/json' },
        });
        const data = await response.json();
        // Always update thread to get fresh tweet x_tweet_ids (for progress tracking)
        dispatch({ type: 'SET_THREAD', thread: data.thread });
        if (data.x_connection) setXConnection(data.x_connection);

        if (data.thread.status !== 'posting') {
          if (data.thread.status === 'posted') {
            showToast('Thread posted to X');
          } else if (data.thread.status === 'failed') {
            showToast(data.thread.last_error || 'Posting failed');
          }
          fetchThreadList(); // Refresh sidebar
        }
      } catch (err) {
        console.error('Posting poll error:', err);
      }
    };

    postingPollingRef.current = window.setInterval(poll, 2000);

    const timeInterval = setInterval(() => {
      if (postingStartTimeRef.current) {
        setPostingElapsed(Math.floor((Date.now() - postingStartTimeRef.current) / 1000));
      }
    }, 1000);

    return () => {
      if (postingPollingRef.current) clearInterval(postingPollingRef.current);
      clearInterval(timeInterval);
    };
  }, [isPosting, thread.id, showToast, fetchThreadList]);

  // ─── Keyboard shortcuts ──────────────────────────────────────

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        // Force immediate save by bumping version
        saveVersionRef.current++;
        setSaveStatus('unsaved');
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // ─── API helpers ─────────────────────────────────────────────

  const apiCall = useCallback(async (url: string, method: string, body?: Record<string, unknown>) => {
    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        'Accept': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.error || `Request failed: ${response.statusText}`);
    }
    return response.json();
  }, [csrfToken]);

  const threadActionUrl = useCallback((action: string) => {
    return `/admin/x_threads/${thread.id}/${action}.json`;
  }, [thread.id]);

  // ─── Tweet actions ───────────────────────────────────────────

  const handleTextChange = useCallback((position: number, text: string) => {
    dispatch({ type: 'UPDATE_TWEET_TEXT', position, text });

    // Auto-sync quote_tweet_url from detected tweet URL in text
    const detectedUrl = extractTweetUrl(text);
    const currentTweet = thread.tweets.find(t => t.position === position);
    const currentQuoteUrl = currentTweet?.quote_tweet_url || null;
    if (detectedUrl !== currentQuoteUrl) {
      dispatch({ type: 'SET_QUOTE_URL', position, url: detectedUrl });
    }

    setSaveStatus('unsaved');
  }, [thread.tweets]);

  const handleDelete = useCallback((position: number) => {
    dispatch({ type: 'DELETE_TWEET', position });
    setSaveStatus('unsaved');
  }, []);

  const handleAddAfter = useCallback((position: number) => {
    dispatch({ type: 'ADD_TWEET', afterPosition: position });
    setSaveStatus('unsaved');
  }, []);

  const handleTweetAction = useCallback(async (position: number, actionType: string) => {
    setTweetActionLoading(position);
    try {
      const data = await apiCall(threadActionUrl('edit_tweet'), 'POST', {
        position,
        action_type: actionType,
      });
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      showToast(actionType === 'split' ? 'Tweet split' : actionType === 'rewrite_to_fit' ? 'Rewritten to fit' : 'Tweet regenerated');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setTweetActionLoading(null);
    }
  }, [apiCall, threadActionUrl, showToast]);

  const handleRegenerate = useCallback((pos: number) => handleTweetAction(pos, 'regenerate'), [handleTweetAction]);
  const handleRewriteToFit = useCallback((pos: number) => handleTweetAction(pos, 'rewrite_to_fit'), [handleTweetAction]);
  const handleSplit = useCallback((pos: number) => handleTweetAction(pos, 'split'), [handleTweetAction]);

  const handleRemoveMedia = useCallback((position: number, mediaId: number) => {
    dispatch({ type: 'REMOVE_MEDIA', position, mediaId });
    setSaveStatus('unsaved');
  }, []);

  const handleQuoteUrlChange = useCallback((position: number, url: string | null) => {
    dispatch({ type: 'SET_QUOTE_URL', position, url });
    setSaveStatus('unsaved');
  }, []);

  // Upload a file (image) to a tweet position
  const uploadFile = useCallback(async (file: File, position: number) => {
    // Check max 4 images per tweet
    const currentMedia = thread.tweets.find(t => t.position === position)?.media || [];
    if (currentMedia.length >= 4) {
      showToast('Max 4 images per tweet');
      return;
    }

    const formData = new FormData();
    formData.append('file', file);

    try {
      const response = await fetch(threadActionUrl('upload_media'), {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
        body: formData,
      });
      if (!response.ok) throw new Error('Upload failed');
      const data = await response.json();
      dispatch({
        type: 'ADD_MEDIA',
        position,
        media: { id: data.id, url: data.url, content_type: data.content_type },
      });
      setSaveStatus('unsaved');
      showToast('Image uploaded');
    } catch {
      showToast('Upload failed');
    }
  }, [thread.tweets, csrfToken, threadActionUrl, showToast]);

  // Paste handler for images
  const handlePaste = useCallback(async (e: React.ClipboardEvent, position: number) => {
    const imageItem = Array.from(e.clipboardData.items).find(i => i.type.startsWith('image/'));
    if (!imageItem) return;

    e.preventDefault();
    const file = imageItem.getAsFile();
    if (!file) return;

    uploadFile(file, position);
  }, [uploadFile]);

  // File input upload handler (button click)
  const handleUpload = useCallback((file: File, position: number) => {
    uploadFile(file, position);
  }, [uploadFile]);

  // ─── Thread-level actions ────────────────────────────────────

  const handleRegenerateThread = useCallback(async () => {
    setRegenLoading(true);
    try {
      const data = await apiCall(threadActionUrl('regenerate'), 'POST', {
        direction: direction || undefined,
      });
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Regeneration failed');
    } finally {
      setRegenLoading(false);
    }
  }, [apiCall, threadActionUrl, direction, showToast]);

  const handleSchedule = useCallback(async () => {
    if (!scheduledAt) {
      showToast('Pick a date and time');
      return;
    }
    setScheduleLoading(true);
    try {
      const scheduleBody: Record<string, unknown> = {
        scheduled_at: localDatetimeToISO(scheduledAt),
      };
      if (selectedPosterId && thread.target_account !== 'org') {
        scheduleBody.post_as_user_id = selectedPosterId;
      }
      const data = await apiCall(threadActionUrl('schedule'), 'POST', scheduleBody);
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      showToast('Scheduled');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Schedule failed');
    } finally {
      setScheduleLoading(false);
    }
  }, [apiCall, threadActionUrl, scheduledAt, showToast, selectedPosterId, thread.target_account]);

  const handleUnschedule = useCallback(async () => {
    setScheduleLoading(true);
    try {
      const data = await apiCall(threadActionUrl('unschedule'), 'POST');
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      setScheduledAt('');
      showToast('Unscheduled');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unschedule failed');
    } finally {
      setScheduleLoading(false);
    }
  }, [apiCall, threadActionUrl, showToast]);

  const handlePostNow = useCallback(async () => {
    let accountLabel: string;
    if (thread.target_account === 'org') {
      accountLabel = orgUsername;
    } else if (selectedPosterId && eligiblePosters.length > 1) {
      const poster = eligiblePosters.find(p => p.id === selectedPosterId);
      accountLabel = poster ? `@${poster.username}` : personalUsername;
    } else {
      accountLabel = personalUsername;
    }
    if (!window.confirm(`Post this thread to X as ${accountLabel} now?`)) return;
    setPostNowLoading(true);
    try {
      // Use retry_post for failed threads (post_now! raises for failed status)
      const action = thread.status === 'failed' ? 'retry_post' : 'post_now';
      const body: Record<string, unknown> = {};
      if (selectedPosterId && thread.target_account !== 'org') {
        body.post_as_user_id = selectedPosterId;
      }
      const data = await apiCall(threadActionUrl(action), 'POST', body);
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      if (data.org_connection) setOrgConnection(data.org_connection);
      showToast('Posting started');
      fetchThreadList(); // Refresh sidebar status
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Post failed');
    } finally {
      setPostNowLoading(false);
    }
  }, [apiCall, threadActionUrl, thread.target_account, thread.status, showToast, fetchThreadList, selectedPosterId, eligiblePosters, personalUsername, orgUsername]);

  const handleResetToDraft = useCallback(async () => {
    if (!window.confirm('Reset this thread to draft? This clears all posting data so you can re-post.')) return;
    setResetLoading(true);
    try {
      const data = await apiCall(threadActionUrl('reset_to_draft'), 'POST');
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      if (data.x_connection) setXConnection(data.x_connection);
      showToast('Reset to draft');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Reset failed');
    } finally {
      setResetLoading(false);
    }
  }, [apiCall, threadActionUrl, showToast]);

  const MODE_LABELS: Record<string, string> = { single: 'Single Post', auto: 'Auto Thread', manual: 'Manual Thread' };

  const handleModeChange = useCallback(async (mode: 'auto' | 'manual' | 'single') => {
    if (mode === postingMode) return;
    setModeChangeLoading(true);
    setPostingMode(mode); // Optimistic update
    try {
      const res = await fetch(`/admin/x_threads/${thread.id}/update_posting_mode`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ posting_mode: mode }),
      });
      if (res.ok) {
        const data = await res.json();
        dispatch({ type: 'SET_THREAD', thread: data.thread });
        setPostingMode(data.thread.posting_mode || 'auto');
        saveVersionRef.current = 0; // Reset save tracking after swap
        const hasContent = data.thread.tweets && data.thread.tweets.length > 0 && data.thread.tweets[0]?.text;
        showToast(hasContent ? `Switched to ${MODE_LABELS[mode]}` : `Switched to ${MODE_LABELS[mode]} — generating...`);
      } else {
        setPostingMode(postingMode);
        showToast('Failed to update posting mode — please try again');
      }
    } catch {
      setPostingMode(postingMode);
      showToast('Failed to update posting mode — please try again');
    } finally {
      setModeChangeLoading(false);
    }
  }, [postingMode, thread.id, csrfToken, showToast]);

  const handleVoiceChange = useCallback(async (newVoiceId: number | null) => {
    if (newVoiceId === voiceId) return;
    const previousVoiceId = voiceId;
    setVoiceId(newVoiceId); // Optimistic update
    try {
      const res = await fetch(`/admin/x_threads/${thread.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ x_thread: { writing_voice_id: newVoiceId } }),
      });
      if (res.ok) {
        const voiceName = newVoiceId
          ? availableVoices.find(v => v.id === newVoiceId)?.name || 'Selected voice'
          : 'Default voice';
        showToast(`Voice: ${voiceName}`);
      } else {
        setVoiceId(previousVoiceId); // Revert on failure
        showToast('Failed to update voice — please try again');
      }
    } catch {
      setVoiceId(previousVoiceId); // Revert on failure
      showToast('Failed to update voice — please try again');
    }
  }, [voiceId, thread.id, csrfToken, availableVoices, showToast]);

  const handleCopyThread = useCallback(() => {
    const text = [...thread.tweets]
      .sort((a: Tweet, b: Tweet) => a.position - b.position)
      .map((t: Tweet, i: number, arr: Tweet[]) => `${i + 1}/${arr.length}\n${t.text}`)
      .join('\n\n');
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {
      showToast('Failed to copy — please copy manually');
    });
  }, [thread.tweets, showToast]);

  // ─── Thread stats ────────────────────────────────────────────

  const charLimit = xConnection?.char_limit || 280;
  const threadStats = useMemo(() => {
    const tweetCount = thread.tweets.length;
    const totalChars = thread.tweets.reduce((sum, t) => sum + parseTweet(t.text).weightedLength, 0);
    const overLimitTweets = thread.tweets
      .filter(t => parseTweet(t.text).weightedLength > charLimit)
      .map(t => t.position + 1); // 1-indexed for display
    return { tweetCount, totalChars, overLimitTweets };
  }, [thread.tweets, charLimit]);

  // ─── Render ──────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <span className="text-gray-400 text-sm">Loading thread...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-64">
        <span className="text-red-500 text-sm">{error}</span>
      </div>
    );
  }

  const postedCount = thread.tweets.filter(t => t.x_tweet_id).length;
  const totalCount = thread.tweets.length;
  const postingProgress = totalCount > 0 ? postedCount / totalCount : 0;

  // ─── Sidebar content (rendered in inline sidebar or mobile overlay) ───
  const sidebarContent = (
    <>
      {/* Target Account section — shows the connection for this thread's target */}
      <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
        <div style={{ fontSize: '11px', fontWeight: 600, color: X_TEXT_SECONDARY, letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '10px' }}>
          Target Account
        </div>
        <ConnectionStatus
          connection={thread.target_account === 'org' ? orgConnection : xConnection}
          label={thread.target_account === 'org' ? orgUsername : personalUsername}
        />
      </div>

      {/* Thread stats */}
      <div style={{ padding: '12px 16px', borderBottom: `1px solid ${X_BORDER}` }}>
        <div className="flex items-center justify-between" style={{ fontSize: '13px' }}>
          <span style={{ color: X_TEXT_SECONDARY }}>Tweets</span>
          <span style={{ color: X_TEXT, fontWeight: 600 }}>{threadStats.tweetCount}</span>
        </div>
        <div className="flex items-center justify-between" style={{ fontSize: '13px', marginTop: '4px' }}>
          <span style={{ color: X_TEXT_SECONDARY }}>Characters</span>
          <span style={{ color: threadStats.overLimitTweets.length > 0 ? '#f4212e' : X_TEXT, fontWeight: 600 }}>{threadStats.totalChars}</span>
        </div>
        {threadStats.overLimitTweets.length > 0 && (
          <div style={{ fontSize: '12px', color: '#f4212e', marginTop: '6px' }}>
            {threadStats.overLimitTweets.length === 1
              ? `Tweet ${threadStats.overLimitTweets[0]} exceeds ${charLimit.toLocaleString()} chars`
              : `Tweets ${threadStats.overLimitTweets.join(', ')} exceed ${charLimit.toLocaleString()} chars`}
          </div>
        )}
      </div>

      {/* Staleness warning */}
      {thread.stale && (
        <div style={{ padding: '12px 16px', background: '#78350f', borderBottom: `1px solid ${X_BORDER}`, fontSize: '13px', color: '#fbbf24' }}>
          Thread may be outdated — post content changed since generation.
          <button
            onClick={() => { window.location.href = threadActionUrl('regenerate').replace('.json', ''); }}
            style={{ marginLeft: '8px', textDecoration: 'underline', cursor: 'pointer', color: 'inherit', background: 'none', border: 'none', font: 'inherit' }}
          >
            Regenerate
          </button>
        </div>
      )}

      {/* Posting Mode toggle */}
      {(thread.status === 'draft' || thread.status === 'scheduled' || thread.status === 'failed') && (
        <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
          <div style={{ fontSize: '11px', fontWeight: 600, color: X_TEXT_SECONDARY, letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '8px' }}>
            Posting Mode
          </div>
          <div style={{ display: 'flex', gap: '4px' }}>
            {(['single', 'auto', 'manual'] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => handleModeChange(mode)}
                disabled={isGenerating || modeChangeLoading}
                data-testid={`mode-${mode}`}
                style={{
                  flex: 1, padding: '6px 12px', fontSize: '12px', fontWeight: 600, fontFamily: X_FONT,
                  borderRadius: '9999px', border: 'none', cursor: (isGenerating || modeChangeLoading) ? 'not-allowed' : 'pointer',
                  background: postingMode === mode ? X_BLUE : X_BORDER,
                  color: postingMode === mode ? '#fff' : X_TEXT_SECONDARY,
                  opacity: (isGenerating || modeChangeLoading) ? 0.5 : 1,
                  transition: 'all 0.15s ease',
                }}
              >
                {MODE_LABELS[mode]}
              </button>
            ))}
          </div>
          <div style={{ fontSize: '11px', color: X_TEXT_SECONDARY, marginTop: '6px' }}>
            {postingMode === 'single'
              ? 'One tweet + article link. Fast Sonnet generation.'
              : postingMode === 'auto'
              ? 'API-safe thread: no @mentions, no quote tweets. Posted via API.'
              : 'Full features: @mentions + quote tweets. Copy & post manually.'}
          </div>

          {/* Voice selector */}
          {availableVoices.length > 0 && (
            <div style={{ marginTop: '12px' }}>
              <label style={{ fontSize: '11px', color: X_TEXT_SECONDARY, display: 'block', marginBottom: '4px', fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase' }}>
                Voice
              </label>
              <select
                value={voiceId ?? ''}
                onChange={(e) => handleVoiceChange(e.target.value ? Number(e.target.value) : null)}
                disabled={isGenerating || thread.id === 0}
                data-testid="voice-select"
                style={{
                  width: '100%', fontSize: '13px', border: `1px solid ${X_BORDER}`, borderRadius: '8px',
                  padding: '6px 10px', background: 'transparent', color: X_TEXT, fontFamily: X_FONT,
                  outline: 'none', colorScheme: 'dark', boxSizing: 'border-box',
                  cursor: (isGenerating || thread.id === 0) ? 'not-allowed' : 'pointer',
                  opacity: (isGenerating || thread.id === 0) ? 0.5 : 1,
                }}
              >
                <option value="">Default voice</option>
                {availableVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} ({v.owner_name}){v.is_primary ? ' ★' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Constraint inputs */}
          <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div>
              <label style={{ fontSize: '11px', color: X_TEXT_SECONDARY, display: 'block', marginBottom: '4px' }}>
                Max chars per tweet
              </label>
              <input
                type="number"
                min={100}
                max={280}
                placeholder="280"
                value={thread.max_tweet_chars ?? ''}
                onChange={(e) => {
                  const val = e.target.value ? parseInt(e.target.value, 10) : null;
                  dispatch({ type: 'SET_THREAD', thread: { ...thread, max_tweet_chars: val } });
                }}
                data-testid="max-tweet-chars"
                style={{
                  width: '100%', fontSize: '13px', border: `1px solid ${X_BORDER}`, borderRadius: '8px',
                  padding: '6px 10px', background: 'transparent', color: X_TEXT, fontFamily: X_FONT,
                  outline: 'none', colorScheme: 'dark', boxSizing: 'border-box',
                }}
              />
            </div>
            {postingMode !== 'single' && (
              <div>
                <label style={{ fontSize: '11px', color: X_TEXT_SECONDARY, display: 'block', marginBottom: '4px' }}>
                  Target tweet count
                </label>
                <input
                  type="number"
                  min={1}
                  max={15}
                  placeholder="3-8"
                  value={thread.target_tweet_count ?? ''}
                  onChange={(e) => {
                    const val = e.target.value ? parseInt(e.target.value, 10) : null;
                    dispatch({ type: 'SET_THREAD', thread: { ...thread, target_tweet_count: val } });
                  }}
                  data-testid="target-tweet-count"
                  style={{
                    width: '100%', fontSize: '13px', border: `1px solid ${X_BORDER}`, borderRadius: '8px',
                    padding: '6px 10px', background: 'transparent', color: X_TEXT, fontFamily: X_FONT,
                    outline: 'none', colorScheme: 'dark', boxSizing: 'border-box',
                  }}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Actions — draft/scheduled */}
      {(thread.status === 'draft' || thread.status === 'scheduled') && (
        <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
          {/* Post as selector — shown for personal threads when multiple admins have X connections */}
          {thread.target_account !== 'org' && eligiblePosters.length >= 1 && (
            <div style={{ marginBottom: '12px' }}>
              <div style={{ fontSize: '11px', fontWeight: 600, color: X_TEXT_SECONDARY, letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '6px' }}>
                Post as
              </div>
              <select
                value={selectedPosterId ?? ''}
                onChange={(e) => setSelectedPosterId(e.target.value ? parseInt(e.target.value, 10) : null)}
                style={{
                  width: '100%', fontSize: '13px', border: `1px solid ${X_BORDER}`, borderRadius: '8px',
                  padding: '8px 10px', background: 'transparent', color: X_TEXT, fontFamily: X_FONT,
                  outline: 'none', colorScheme: 'dark', boxSizing: 'border-box',
                }}
              >
                {eligiblePosters.map(p => (
                  <option key={p.id} value={p.id}>@{p.username} ({p.name})</option>
                ))}
              </select>
            </div>
          )}

          {/* Primary action — single dynamic button (auto + single mode) */}
          {(postingMode === 'auto' || postingMode === 'single') && (
            <>
              <ActionButton
                onClick={scheduledAt ? handleSchedule : handlePostNow}
                loading={scheduledAt ? scheduleLoading : postNowLoading}
                loadingText={scheduledAt ? 'Scheduling...' : 'Posting...'}
                disabled={postDisabled || isGenerating}
                className=""
              >
                <div style={{
                  width: '100%', padding: '10px', fontSize: '15px', fontWeight: 700, fontFamily: X_FONT,
                  background: scheduledAt ? '#ffd400' : X_BLUE,
                  color: scheduledAt ? '#0f1419' : '#fff',
                  borderRadius: '9999px', textAlign: 'center',
                  opacity: (postDisabled || isGenerating) ? 0.5 : 1,
                  cursor: (postDisabled || isGenerating) ? 'not-allowed' : 'pointer',
                }}>
                  {scheduledAt
                    ? `${thread.status === 'scheduled' ? 'Reschedule' : 'Schedule'} for ${formatScheduleLabel(scheduledAt)}`
                    : 'Post Now'}
                </div>
              </ActionButton>

              {postDisabled && targetConnection && (!targetConnection.connected || !targetConnection.has_valid_token) && (
                <div style={{ fontSize: '12px', color: '#d97706', marginTop: '8px', textAlign: 'center' }}>
                  <a href={targetConnection.account_url || '/account'} style={{ textDecoration: 'underline', color: 'inherit' }}>
                    {thread.target_account === 'org' ? `Connect ${orgUsername}` : 'Connect X'}
                  </a>{' '}to enable posting
                </div>
              )}

              {/* Schedule time picker */}
              <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: `1px solid ${X_BORDER}` }}>
                <div style={{ fontSize: '11px', fontWeight: 600, color: X_TEXT_SECONDARY, letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '8px' }}>
                  Schedule
                </div>
                <input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  style={{
                    width: '100%', fontSize: '13px', border: `1px solid ${X_BORDER}`, borderRadius: '8px',
                    padding: '8px 10px', background: 'transparent', color: X_TEXT, fontFamily: X_FONT,
                    outline: 'none', colorScheme: 'dark', boxSizing: 'border-box',
                  }}
                  disabled={isGenerating}
                />
                {thread.status === 'scheduled' && (
                  <div style={{ marginTop: '8px' }}>
                    <ActionButton onClick={handleUnschedule} loading={scheduleLoading} loadingText="Unscheduling..." className="">
                      <div style={{
                        width: '100%', padding: '8px', fontSize: '13px', fontWeight: 700, fontFamily: X_FONT,
                        background: X_BORDER, color: X_TEXT, borderRadius: '9999px', textAlign: 'center',
                      }}>
                        Unschedule
                      </div>
                    </ActionButton>
                  </div>
                )}
              </div>
            </>
          )}

          {/* Copy Thread button (manual mode, draft only) */}
          {postingMode === 'manual' && thread.status === 'draft' && (
            <>
              <button
                onClick={handleCopyThread}
                style={{
                  width: '100%', padding: '10px', fontSize: '15px', fontWeight: 700, fontFamily: X_FONT,
                  background: '#ffd400', color: '#0f1419', borderRadius: '9999px', textAlign: 'center',
                  border: 'none', cursor: 'pointer',
                }}
              >
                {copied ? 'Copied!' : 'Copy Thread'}
              </button>
              <div style={{ fontSize: '11px', color: X_TEXT_SECONDARY, marginTop: '6px', textAlign: 'center' }}>
                Copy all tweets to clipboard, then paste into X
              </div>
            </>
          )}
        </div>
      )}

      {/* Live posting status */}
      {isPosting && (
        <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
          <div className="flex items-center gap-2" style={{ marginBottom: '12px' }}>
            <span className="inline-block w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" style={{ color: X_BLUE }} />
            <span style={{ fontSize: '14px', fontWeight: 700, color: X_TEXT }}>Posting to X...</span>
          </div>

          {/* Progress bar */}
          <div style={{ background: X_BORDER, borderRadius: '4px', height: '6px', overflow: 'hidden', marginBottom: '8px' }}>
            <div style={{
              background: X_BLUE, height: '100%', borderRadius: '4px',
              width: `${postingProgress * 100}%`,
              transition: 'width 0.5s ease-out',
            }} />
          </div>

          <div className="flex items-center justify-between" style={{ fontSize: '13px' }}>
            <span style={{ color: X_TEXT_SECONDARY }}>
              {postedCount} of {totalCount} tweets
            </span>
            {postingElapsed > 0 && (
              <span style={{ color: X_TEXT_SECONDARY }}>{postingElapsed}s</span>
            )}
          </div>
        </div>
      )}

      {/* Posted confirmation */}
      {thread.status === 'posted' && (
        <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
          <div className="flex items-center gap-2" style={{ marginBottom: '12px' }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="#00ba7c">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/>
            </svg>
            <span style={{ fontSize: '14px', fontWeight: 700, color: '#00ba7c' }}>Posted to X</span>
          </div>

          {thread.posted_at && (
            <div style={{ fontSize: '12px', color: X_TEXT_SECONDARY, marginBottom: '12px' }}>
              {new Date(thread.posted_at).toLocaleString()}
            </div>
          )}

          {thread.thread_url && (
            <a
              href={thread.thread_url}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'block', padding: '10px', fontSize: '14px', fontWeight: 700, fontFamily: X_FONT,
                background: X_BLUE, color: '#fff', borderRadius: '9999px', textAlign: 'center',
                textDecoration: 'none', marginBottom: '12px',
              }}
            >
              View on X &rarr;
            </a>
          )}

          {/* Org posting status */}
          {thread.org_status === 'posted' && thread.org_thread_url && (
            <a
              href={thread.org_thread_url}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'block', padding: '8px', fontSize: '12px', fontFamily: X_FONT,
                color: X_TEXT_SECONDARY, textAlign: 'center', textDecoration: 'underline',
                marginBottom: '12px',
              }}
            >
              Also posted to {orgUsername} &rarr;
            </a>
          )}
          {thread.org_status === 'failed' && (
            <div style={{ fontSize: '12px', color: '#f4212e', textAlign: 'center', marginBottom: '12px' }}>
              {orgUsername} post failed{thread.org_last_error ? `: ${thread.org_last_error}` : ''}
            </div>
          )}

          <ActionButton onClick={handleResetToDraft} loading={resetLoading} loadingText="Resetting..." className="">
            <div style={{
              width: '100%', padding: '6px', fontSize: '12px', fontFamily: X_FONT,
              color: X_TEXT_SECONDARY, textAlign: 'center', cursor: 'pointer',
            }}>
              Reset to draft
            </div>
          </ActionButton>
        </div>
      )}

      {/* Failed state */}
      {thread.status === 'failed' && (
        <div style={{ padding: '16px', borderBottom: `1px solid ${X_BORDER}` }}>
          <div className="flex items-center gap-2" style={{ marginBottom: '8px' }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="#f4212e">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
            </svg>
            <span style={{ fontSize: '14px', fontWeight: 700, color: '#f4212e' }}>Posting failed</span>
            {thread.error_count > 1 && (
              <span style={{ fontSize: '12px', color: X_TEXT_SECONDARY }}>({thread.error_count}x)</span>
            )}
          </div>

          {thread.last_error && (
            <div style={{
              fontSize: '12px', color: '#f4212e', padding: '8px 10px', marginBottom: '12px',
              background: 'rgba(244,33,46,0.08)', borderRadius: '6px', lineHeight: '1.4',
            }}>
              {thread.last_error}
            </div>
          )}

          <ActionButton
            onClick={handlePostNow}
            loading={postNowLoading}
            loadingText="Retrying..."
            disabled={!xConnection?.connected || !xConnection?.has_valid_token}
            className=""
          >
            <div style={{
              width: '100%', padding: '10px', fontSize: '14px', fontWeight: 700, fontFamily: X_FONT,
              background: X_BLUE, color: '#fff', borderRadius: '9999px', textAlign: 'center',
              opacity: (!xConnection?.connected || !xConnection?.has_valid_token) ? 0.5 : 1,
            }}>
              Retry Post
            </div>
          </ActionButton>

          <div style={{ marginTop: '8px' }}>
            <ActionButton onClick={handleResetToDraft} loading={resetLoading} loadingText="Resetting..." className="">
              <div style={{
                width: '100%', padding: '6px', fontSize: '12px', fontFamily: X_FONT,
                color: X_TEXT_SECONDARY, textAlign: 'center', cursor: 'pointer',
              }}>
                Reset to draft
              </div>
            </ActionButton>
          </div>
        </div>
      )}

      {/* Spacer */}
      <div style={{ flex: 1 }} />

      {/* Save indicator — footer */}
      <div style={{ padding: '12px 16px', borderTop: `1px solid ${X_BORDER}` }}>
        <span style={{
          fontSize: '12px', fontFamily: X_FONT,
          color: saveStatus === 'saved' ? '#00ba7c'
            : saveStatus === 'saving' ? X_TEXT_SECONDARY
            : saveStatus === 'error' ? '#f4212e'
            : '#ffd400',
        }}>
          {saveStatus === 'saved' && '\u2713 Saved'}
          {saveStatus === 'saving' && 'Saving...'}
          {saveStatus === 'error' && 'Save failed'}
          {saveStatus === 'unsaved' && 'Unsaved changes'}
        </span>
      </div>
    </>
  );

  // ─── Empty state (no threads selected) ─────────────────────
  if (!selectedThreadId && !loading) {
    return (
      <div className="flex flex-col h-full" data-testid="x-thread-designer">
        <div className="flex flex-1 min-h-0">
          {/* Left sidebar — always visible on desktop */}
          {showLeftSidebar && (
            <div style={{
              width: `${leftSidebarWidth}px`, flexShrink: 0, background: '#16181c',
              borderRight: `1px solid ${X_BORDER}`, fontFamily: X_FONT,
              display: 'flex', flexDirection: 'column', overflow: 'hidden',
            }}>
              <XThreadListSidebar
                threads={threadList}
                selectedThreadId={null}
                onSelectThread={handleSelectThread}
                onCreateThread={handleCreateThread}
                onCreatePost={handleCreatePost}
                onDeleteThread={handleDeleteThread}
                creating={createLoading}
                orgConnected={orgConnection?.connected ?? false}
                personalUsername={personalUsername}
                orgUsername={orgUsername}
              />
            </div>
          )}
          <div className="flex flex-1 items-center justify-center" style={{ background: X_BG, fontFamily: X_FONT }}>
            <div style={{ textAlign: 'center', maxWidth: '300px' }}>
              <div style={{ fontSize: '16px', fontWeight: 700, color: X_TEXT, marginBottom: '8px' }}>
                {threadList.length === 0 ? 'Create your first thread' : 'Select a thread'}
              </div>
              <div style={{ fontSize: '13px', color: X_TEXT_SECONDARY, marginBottom: '20px' }}>
                Choose an account to create a new thread for this post
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <button
                  onClick={() => handleCreateThread('personal')}
                  disabled={createLoading}
                  style={{
                    padding: '14px 20px', background: 'rgba(29,155,240,0.1)', border: `1px solid ${X_BORDER}`,
                    borderRadius: '12px', cursor: 'pointer', textAlign: 'left',
                    display: 'flex', alignItems: 'center', gap: '12px', fontFamily: X_FONT,
                  }}
                >
                  <span style={{ fontSize: '22px' }}>👤</span>
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 600, color: X_TEXT }}>{personalUsername}</div>
                    <div style={{ fontSize: '12px', color: X_TEXT_SECONDARY }}>Personal account</div>
                  </div>
                </button>
                <button
                  onClick={() => handleCreateThread('org')}
                  disabled={createLoading}
                  style={{
                    padding: '14px 20px', background: orgConnection?.connected ? 'rgba(29,155,240,0.1)' : 'transparent',
                    border: `1px solid ${X_BORDER}`, borderRadius: '12px', cursor: 'pointer', textAlign: 'left',
                    display: 'flex', alignItems: 'center', gap: '12px', fontFamily: X_FONT,
                  }}
                >
                  <span style={{ fontSize: '22px' }}>🏢</span>
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 600, color: X_TEXT }}>{orgUsername}</div>
                    <div style={{ fontSize: '12px', color: orgConnection?.connected ? X_TEXT_SECONDARY : '#d97706' }}>
                      {orgConnection?.connected ? 'Organization account' : 'Not connected'}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
        <Toast message={toast} />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full" data-testid="x-thread-designer">
      <div className="flex flex-1 min-h-0">
        {/* Left sidebar — thread list */}
        {showLeftSidebar && (
          <div style={{
            width: `${leftSidebarWidth}px`, flexShrink: 0, background: '#16181c',
            borderRight: `1px solid ${X_BORDER}`, fontFamily: X_FONT,
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
          }} data-testid="thread-list-panel">
            <XThreadListSidebar
              threads={threadList}
              selectedThreadId={selectedThreadId}
              onSelectThread={handleSelectThread}
              onCreateThread={handleCreateThread}
              onCreatePost={handleCreatePost}
              onDeleteThread={handleDeleteThread}
              creating={createLoading}
              orgConnected={orgConnection?.connected ?? false}
              personalUsername={personalUsername}
              orgUsername={orgUsername}
            />
          </div>
        )}

        {/* Center: editor column */}
        <div className="flex flex-col flex-1 min-w-0">
          {/* Header */}
          <div style={{ borderBottom: `1px solid ${X_BORDER}`, background: '#16181c', padding: isMobile ? '10px 12px' : '12px 24px', fontFamily: X_FONT }}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                {/* Hamburger for left sidebar on tablet/mobile */}
                {!showLeftSidebar && (
                  <button
                    onClick={() => setLeftSidebarOpen(true)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px', color: X_TEXT_SECONDARY }}
                    title="Thread list"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z"/>
                    </svg>
                  </button>
                )}
                <a href="/admin/x_threads" style={{ fontSize: '13px', color: X_TEXT_SECONDARY, textDecoration: 'none' }}>
                  &larr; Threads
                </a>
                <span style={{ color: X_TEXT, fontSize: '15px', fontWeight: 700 }}>Thread Designer</span>
                <StatusBadge status={thread.status} />
              </div>
              {/* Stats — hidden on mobile (shown in bottom bar instead) */}
              {!isMobile && (
                <div className="flex items-center gap-3" style={{ fontSize: '13px', color: X_TEXT_SECONDARY }}>
                  {thread.tweets.length > 0 && (
                    <>
                      <span>{threadStats.tweetCount} tweets</span>
                      <span style={{ color: X_BORDER }}>&middot;</span>
                      <span style={threadStats.overLimitTweets.length > 0 ? { color: '#f4212e', fontWeight: 600 } : {}}>
                        {threadStats.totalChars} chars
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
            <div style={{ marginTop: '4px' }}>
              <a href={thread.post_url} style={{ fontSize: '13px', color: X_BLUE, textDecoration: 'none' }}>
                {thread.post_title}
              </a>
            </div>

            {/* Generation error banner */}
            {thread.last_error && thread.generation_status === 'failed' && (
              <div style={{ marginTop: '10px', padding: '10px 12px', background: 'rgba(244,33,46,0.1)', border: `1px solid rgba(244,33,46,0.3)`, borderRadius: '8px', fontSize: '13px', color: '#f4212e' }}>
                <strong>Generation error:</strong> {thread.last_error}
              </div>
            )}

            {/* Generation indicator */}
            {isGenerating && (
              <div style={{ marginTop: '10px', padding: '10px 12px', background: 'rgba(29,155,240,0.1)', border: `1px solid rgba(29,155,240,0.3)`, borderRadius: '8px', fontSize: '13px', color: X_BLUE }} className="flex items-center gap-2">
                <span className="inline-block w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
                Designing thread... {elapsedTime > 0 && `(${elapsedTime}s)`}
              </div>
            )}
          </div>

          {/* Direction bar */}
          <div style={{ borderBottom: `1px solid ${X_BORDER}`, background: '#16181c', padding: isMobile ? '8px 12px' : '10px 24px', fontFamily: X_FONT }}>
            <div className="flex gap-3 items-start">
              <textarea
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
                placeholder="Give direction for regeneration..."
                style={{
                  flex: 1, fontSize: '14px', padding: '8px 12px', borderRadius: '12px',
                  border: `1px solid ${X_BORDER}`, background: X_BG, color: X_TEXT,
                  resize: 'none', minHeight: '40px', maxHeight: '100px', fontFamily: X_FONT, outline: 'none',
                }}
                onFocus={(e) => e.currentTarget.style.borderColor = X_BLUE}
                onBlur={(e) => e.currentTarget.style.borderColor = X_BORDER}
                disabled={isGenerating}
              />
              <ActionButton
                onClick={handleRegenerateThread}
                loading={regenLoading || isGenerating}
                loadingText={isGenerating ? `Generating (${elapsedTime}s)...` : 'Starting...'}
                disabled={isGenerating}
                className="whitespace-nowrap"
              >
                <span style={{
                  display: 'inline-block', padding: '8px 20px', fontSize: '14px', fontWeight: 700,
                  fontFamily: X_FONT, background: X_TEXT, color: '#0f1419', borderRadius: '9999px',
                  cursor: (isGenerating || regenLoading) ? 'not-allowed' : 'pointer',
                  opacity: (isGenerating || regenLoading) ? 0.5 : 1,
                }}>
                  {(regenLoading || isGenerating) ? (isGenerating ? `Generating (${elapsedTime}s)...` : 'Starting...') : 'Regenerate'}
                </span>
              </ActionButton>
            </div>
            <DebugPanel thread={thread} />
          </div>

          {/* Editor panel */}
          <div className="flex-1 overflow-auto" style={{ background: X_BG, padding: isMobile ? '12px 12px 48px' : '16px 24px' }}>
            <div style={{ maxWidth: isMobile ? '100%' : '500px', margin: '0 auto' }}>
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={thread.tweets.map(t => `tweet-${t.position}`)} strategy={verticalListSortingStrategy}>
                  {thread.tweets.map((tweet, idx) => (
                    <SortableTweetCard
                      key={`${tweet.position}-${thread.tweets.length}`}
                      id={`tweet-${tweet.position}`}
                      disabled={!!tweet.x_tweet_id || isGenerating}
                    >
                      {(dragListeners) => (
                        <TweetCard
                          tweet={tweet}
                          isGenerating={isGenerating}
                          isLast={idx === thread.tweets.length - 1}
                          tweetActionLoading={tweetActionLoading}
                          onTextChange={handleTextChange}
                          onDelete={handleDelete}
                          onAddAfter={handleAddAfter}
                          onRegenerate={handleRegenerate}
                          onRewriteToFit={handleRewriteToFit}
                          onSplit={handleSplit}
                          onPaste={handlePaste}
                          onUpload={handleUpload}
                          onRemoveMedia={handleRemoveMedia}
                          onQuoteUrlChange={handleQuoteUrlChange}
                          quotePreviewData={quotePreviewData}
                          quotePreviewLoading={quotePreviewLoading}
                          dragListeners={dragListeners}
                          avatarUrl={xConnection?.avatar_url || thread.avatar_url}
                          charLimit={xConnection?.char_limit || 280}
                          copiedId={copiedId}
                          onCopy={copyToClipboard}
                          postingMode={postingMode}
                        />
                      )}
                    </SortableTweetCard>
                  ))}
                </SortableContext>
              </DndContext>

              {thread.tweets.length === 0 && !isGenerating && (
                <div className="text-center py-8">
                  <p style={{ color: X_TEXT_SECONDARY, fontSize: '14px', marginBottom: '12px', fontFamily: X_FONT }}>No tweets yet.</p>
                  <button
                    onClick={() => dispatch({ type: 'ADD_TWEET', afterPosition: -1 })}
                    style={{ fontSize: '14px', color: X_BLUE, background: 'none', border: 'none', cursor: 'pointer', fontFamily: X_FONT }}
                  >
                    + Add first tweet
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Right sidebar — tablet + desktop only */}
        {!isMobile && (
          <div style={{
            width: `${rightSidebarWidth}px`, flexShrink: 0, background: '#16181c', borderLeft: `1px solid ${X_BORDER}`,
            fontFamily: X_FONT, display: 'flex', flexDirection: 'column', overflow: 'hidden',
          }} data-testid="posting-sidebar">
            {sidebarContent}
          </div>
        )}
      </div>

      {/* Mobile bottom action bar */}
      {isMobile && (
        <MobileActionBar
          thread={thread}
          threadStats={threadStats}
          isPosting={isPosting}
          postDisabled={postDisabled}
          postNowLoading={postNowLoading}
          scheduleLoading={scheduleLoading}
          scheduledAt={scheduledAt}
          saveStatus={saveStatus}
          postedCount={postedCount}
          totalCount={totalCount}
          onPostNow={handlePostNow}
          onSchedule={handleSchedule}
          onOpenSidebar={() => setSidebarOpen(true)}
        />
      )}

      {/* Mobile sidebar overlay */}
      {isMobile && (
        <MobileOverlay
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          mode="fullscreen"
          title="Thread Settings"
          headerClassName="bg-[#16181c] border-[#2f3336] text-[#e7e9ea]"
          contentClassName="bg-[#16181c]"
        >
          <div style={{ fontFamily: X_FONT, color: X_TEXT, display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
            {sidebarContent}
          </div>
        </MobileOverlay>
      )}

      {/* Left sidebar drawer for tablet + mobile */}
      {!showLeftSidebar && (
        <MobileOverlay
          open={leftSidebarOpen}
          onClose={() => setLeftSidebarOpen(false)}
          mode="fullscreen"
          title="Threads"
          headerClassName="bg-[#16181c] border-[#2f3336] text-[#e7e9ea]"
          contentClassName="bg-[#16181c]"
        >
          <div style={{ fontFamily: X_FONT, color: X_TEXT, display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
            <XThreadListSidebar
              threads={threadList}
              selectedThreadId={selectedThreadId}
              onSelectThread={(id) => { setLeftSidebarOpen(false); handleSelectThread(id); }}
              onCreateThread={(t) => { setLeftSidebarOpen(false); handleCreateThread(t); }}
              onCreatePost={(t) => { setLeftSidebarOpen(false); handleCreatePost(t); }}
              onDeleteThread={handleDeleteThread}
              creating={createLoading}
              orgConnected={orgConnection?.connected ?? false}
              personalUsername={personalUsername}
              orgUsername={orgUsername}
            />
          </div>
        </MobileOverlay>
      )}

      <Toast message={toast} />
    </div>
  );
}

// ─── Mount ─────────────────────────────────────────────────────

function mountXThreadDesigner(elementId: string) {
  const container = document.getElementById(elementId);
  if (!container) return;

  const dataset = (container as HTMLElement).dataset;
  const postId = parseInt(dataset.postId || '0', 10);
  const initialThreadId = dataset.initialThreadId ? parseInt(dataset.initialThreadId, 10) : null;
  const csrfToken = dataset.csrfToken ||
    document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  const availableVoices: VoiceOption[] = dataset.availableVoices ? JSON.parse(dataset.availableVoices) : [];
  const initialVoiceId = dataset.initialVoiceId ? parseInt(dataset.initialVoiceId, 10) : null;

  if (!postId) {
    console.error('XThreadDesigner: No post ID found');
    return;
  }

  mountReactComponent(container, <XThreadDesigner postId={postId} initialThreadId={initialThreadId} csrfToken={csrfToken} availableVoices={availableVoices} initialVoiceId={initialVoiceId} />, 'XThreadDesigner');
}

function initXThreadDesigner() {
  document.querySelectorAll('[data-react-component="XThreadDesigner"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountXThreadDesigner(el.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', initXThreadDesigner);
document.addEventListener('turbo:load', initXThreadDesigner);
document.addEventListener('turbo:render', initXThreadDesigner);

export { mountXThreadDesigner };
