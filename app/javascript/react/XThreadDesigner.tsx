import React, { useState, useCallback, useEffect, useRef, useReducer, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import twitterText from 'twitter-text';
const { parseTweet } = twitterText;
import { useToast, Toast } from './shared/useToast';
import { useDebounce } from './shared/useDebounce';
import { XThreadAtomSelector, ContentAtom } from './XThreadAtomSelector';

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
  scheduled_at: string | null;
  posted_at: string | null;
  generation_status: GenerationStatus;
  generation_response: string | null;
  generated_at: string | null;
  root_tweet_id: string | null;
  thread_url: string | null;
  last_error: string | null;
  error_count: number;
  atoms: ContentAtom[];
  created_at: string;
  updated_at: string;
}

type DesignerPhase = 'atoms' | 'editor';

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
  | { type: 'SET_SCHEDULED_AT'; scheduledAt: string | null };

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

    default:
      return state;
  }
}

const EMPTY_THREAD: XThread = {
  id: 0, post_id: 0, post_title: '', post_url: '', tweets: [],
  status: 'draft', direction: null, scheduled_at: null, posted_at: null,
  generation_status: null, generation_response: null, generated_at: null,
  root_tweet_id: null, thread_url: null, last_error: null, error_count: 0,
  atoms: [], created_at: '', updated_at: '',
};

// ─── Character Counter ─────────────────────────────────────────

function CharacterCounter({ text }: { text: string }) {
  const { weightedLength, valid } = parseTweet(text);
  const color = weightedLength > 280 ? 'text-red-500 font-bold'
    : weightedLength >= 260 ? 'text-yellow-600'
    : 'text-gray-400';

  return (
    <span className={`text-xs tabular-nums ${color}`}>
      {weightedLength}/280{!valid && weightedLength > 280 && ' (over limit)'}
    </span>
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

// ─── Action Button ─────────────────────────────────────────────

function ActionButton({
  onClick, loading, loadingText, disabled, className, children, title,
}: {
  onClick: () => void;
  loading?: boolean;
  loadingText?: string;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      className={`${className || ''} ${(disabled || loading) ? 'opacity-50 cursor-not-allowed' : ''}`}
      title={title}
    >
      {loading ? (loadingText || 'Loading...') : children}
    </button>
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
  const gridClass = count === 1
    ? 'grid-cols-1'
    : count === 2
      ? 'grid-cols-2'
      : count === 3
        ? 'grid-cols-2'
        : 'grid-cols-2';

  return (
    <div
      className={`grid gap-0.5 rounded-xl overflow-hidden mt-3`}
      style={{ maxHeight: '200px' }}
      data-testid="media-grid"
      data-media-count={count}
    >
      {media.map((m, idx) => (
        <div
          key={m.id}
          className={`relative group overflow-hidden ${
            count === 3 && idx === 0 ? 'row-span-2 col-span-1' : ''
          } ${count === 1 ? 'col-span-1' : ''}`}
          style={{ height: count === 1 ? '200px' : count <= 2 ? '200px' : '100px' }}
        >
          <img
            src={m.url}
            alt=""
            className="w-full h-full object-cover"
          />
          {!isLocked && (
            <button
              onClick={() => onRemove(m.id)}
              className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
              data-testid={`remove-media-${m.id}`}
            >
              &times;
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Tweet Card (X.com Composer Style) ────────────────────────
//
// Visual structure:
//   ┌─ Number circle ──── Thread connector line
//   │   Borderless textarea
//   │   MediaGrid (full-width images)
//   │   Quote tweet URL (collapsible)
//   │   Toolbar: [upload] [quote] --- [char count] [regen] [fit] [split] [delete]
//   └── "add tweet" dashed button

function TweetCard({
  tweet, isGenerating, isLast, tweetActionLoading, onTextChange, onDelete, onAddAfter,
  onRegenerate, onRewriteToFit, onSplit, onPaste, onUpload, onRemoveMedia, onQuoteUrlChange,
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
}) {
  const isPosted = !!tweet.x_tweet_id;
  const isLocked = isPosted || isGenerating;
  const isThisTweetLoading = tweetActionLoading === tweet.position;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showQuoteUrl, setShowQuoteUrl] = useState(!!tweet.quote_tweet_url);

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
      e.target.value = ''; // Reset so same file can be re-selected
    }
  };

  return (
    <div className="relative" data-testid={`tweet-card-${tweet.position}`}>
      {/* Thread layout: connector line + content */}
      <div className="flex gap-3">
        {/* Left column: number circle + connector line */}
        <div className="flex flex-col items-center" style={{ width: '32px', flexShrink: 0 }}>
          <div
            className={`inline-flex items-center justify-center w-8 h-8 rounded-full text-xs font-bold ${
              isPosted ? 'bg-green-600 text-white' : 'bg-gray-800 text-white'
            }`}
          >
            {tweet.position + 1}
          </div>
          {/* Connector line to next tweet */}
          {!isLast && (
            <div
              className="w-0.5 flex-1 bg-gray-200 mt-1"
              data-testid="thread-connector"
            />
          )}
        </div>

        {/* Right column: tweet content */}
        <div className={`flex-1 min-w-0 pb-4 ${isThisTweetLoading ? 'opacity-60' : ''}`}>
          {/* Posted indicator */}
          {isPosted && (
            <span className="text-green-600 text-xs font-medium mb-1 inline-flex items-center gap-1">
              &#10003; Posted
            </span>
          )}

          {/* Borderless textarea */}
          <textarea
            ref={textareaRef}
            value={tweet.text}
            onChange={(e) => onTextChange(tweet.position, e.target.value)}
            onPaste={(e) => onPaste(e, tweet.position)}
            disabled={isLocked}
            placeholder="Write your tweet..."
            className={`w-full resize-none border-0 bg-transparent p-0 text-[15px] leading-relaxed focus:outline-none focus:ring-0 ${
              isLocked ? 'text-gray-500 cursor-not-allowed' : 'text-gray-900'
            }`}
            style={{ minHeight: '56px' }}
            data-testid={`tweet-textarea-${tweet.position}`}
          />

          {/* Media grid */}
          <MediaGrid
            media={tweet.media || []}
            isLocked={isLocked}
            onRemove={(mediaId) => onRemoveMedia(tweet.position, mediaId)}
          />

          {/* Quote tweet URL */}
          {showQuoteUrl && (
            <div className="mt-2 p-2.5 rounded-lg border border-gray-200 bg-gray-50">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-xs text-gray-400 font-medium">Quote Tweet</span>
              </div>
              <input
                type="text"
                value={tweet.quote_tweet_url || ''}
                onChange={(e) => onQuoteUrlChange(tweet.position, e.target.value || null)}
                placeholder="https://x.com/user/status/..."
                disabled={isLocked}
                className="w-full text-sm p-0 border-0 bg-transparent focus:outline-none focus:ring-0 text-gray-700 placeholder-gray-300"
              />
            </div>
          )}

          {/* Toolbar */}
          {!isPosted && (
            <div className="flex items-center gap-1 mt-2 pt-2 border-t border-gray-100">
              {/* Left: upload + quote icons */}
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={isLocked || (tweet.media || []).length >= 4}
                className="p-1.5 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600 disabled:opacity-30 disabled:cursor-not-allowed"
                title="Upload image"
                data-testid={`upload-button-${tweet.position}`}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <polyline points="21 15 16 10 5 21" />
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
              <button
                onClick={() => setShowQuoteUrl(!showQuoteUrl)}
                className={`p-1.5 rounded hover:bg-gray-100 ${showQuoteUrl ? 'text-blue-500' : 'text-gray-400 hover:text-gray-600'}`}
                title="Toggle quote tweet URL"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
                  <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
                </svg>
              </button>

              {/* Spacer */}
              <div className="flex-1" />

              {/* Right: char counter + action buttons */}
              <CharacterCounter text={tweet.text} />

              <div className="w-px h-4 bg-gray-200 mx-1" />

              <ActionButton
                onClick={() => onRegenerate(tweet.position)}
                loading={isThisTweetLoading}
                loadingText="..."
                disabled={isGenerating}
                className="text-xs px-1.5 py-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600"
                title="Regenerate this tweet (Opus)"
              >
                &#8635;
              </ActionButton>
              <ActionButton
                onClick={() => onRewriteToFit(tweet.position)}
                loading={isThisTweetLoading}
                disabled={isGenerating}
                className="text-xs px-1.5 py-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600"
                title="Rewrite to fit 280 chars (Sonnet)"
              >
                &#9986;
              </ActionButton>
              <ActionButton
                onClick={() => onSplit(tweet.position)}
                loading={isThisTweetLoading}
                disabled={isGenerating}
                className="text-xs px-1.5 py-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600"
                title="Split into multiple tweets (Sonnet)"
              >
                &#8862;
              </ActionButton>
              <ActionButton
                onClick={() => onDelete(tweet.position)}
                disabled={isGenerating}
                className="text-xs px-1.5 py-1 rounded hover:bg-red-50 text-gray-300 hover:text-red-500"
                title="Delete tweet"
              >
                &#128465;
              </ActionButton>
            </div>
          )}
        </div>
      </div>

      {/* Add tweet button between cards */}
      {!isPosted && !isGenerating && !isLast && (
        <div className="flex items-center my-1 ml-4 pl-3">
          <button
            onClick={() => onAddAfter(tweet.position)}
            className="flex-1 py-1.5 border border-dashed border-gray-200 rounded-lg text-xs text-gray-400 hover:text-blue-500 hover:border-blue-300 transition-colors"
            title="Add tweet after this one"
            data-testid={`add-tweet-after-${tweet.position}`}
          >
            + add tweet
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Main Component ────────────────────────────────────────────

interface XThreadDesignerProps {
  threadUrl: string;
  csrfToken: string;
}

export function XThreadDesigner({ threadUrl, csrfToken }: XThreadDesignerProps) {
  const [thread, dispatch] = useReducer(threadReducer, EMPTY_THREAD);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  const [tweetActionLoading, setTweetActionLoading] = useState<number | null>(null);
  const [regenLoading, setRegenLoading] = useState(false);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [postNowLoading, setPostNowLoading] = useState(false);
  const [showReasoning, setShowReasoning] = useState(false);
  const [direction, setDirection] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [phase, setPhase] = useState<DesignerPhase>('atoms');
  const [elapsedTime, setElapsedTime] = useState(0);
  const { toast, showToast } = useToast();

  const pollingRef = useRef<number | null>(null);
  const startTimeRef = useRef<number | null>(null);
  const saveVersionRef = useRef(0);

  const isGenerating = thread.generation_status === 'generating';
  const isEditable = thread.status === 'draft' && !isGenerating;

  // ─── Debounced auto-save ─────────────────────────────────────

  const tweetsJson = useMemo(() => JSON.stringify(thread.tweets), [thread.tweets]);
  const debouncedTweets = useDebounce(tweetsJson, 500);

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
        const response = await fetch(threadUrl, {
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
  }, [debouncedTweets]); // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Fetch thread ────────────────────────────────────────────

  const fetchThread = useCallback(async () => {
    try {
      const response = await fetch(threadUrl, {
        headers: { 'Accept': 'application/json' },
      });
      if (!response.ok) throw new Error('Failed to load thread');
      const data = await response.json();
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      setDirection(data.thread.direction || '');
      if (data.thread.scheduled_at) {
        setScheduledAt(data.thread.scheduled_at.slice(0, 16));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, [threadUrl]);

  useEffect(() => { fetchThread(); }, [fetchThread]);

  // ─── Phase management ──────────────────────────────────────

  // When thread loads with tweets, go straight to editor (even if generating)
  useEffect(() => {
    if (!loading && thread.id && thread.tweets.length > 0) {
      setPhase('editor');
    }
  }, [loading, thread.id, thread.tweets.length]);

  // Auto-transition from atoms → editor when generation completes
  const prevGenStatus = useRef<GenerationStatus>(null);
  useEffect(() => {
    if (
      prevGenStatus.current === 'generating' &&
      thread.generation_status !== 'generating' &&
      thread.generation_status !== 'failed' &&
      thread.tweets.length > 0
    ) {
      setPhase('editor');
    }
    prevGenStatus.current = thread.generation_status;
  }, [thread.generation_status, thread.tweets.length]);

  // Callback for atom selector when assembly starts (generation kicks off)
  const handleAssemblyStarted = useCallback(() => {
    // Refetch thread to pick up generation_status = 'generating'
    fetchThread();
  }, [fetchThread]);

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
        const response = await fetch(`${threadUrl.replace('.json', '')}/generation_status.json`, {
          headers: { 'Accept': 'application/json' },
        });
        const data = await response.json();

        if (data.generation_status !== 'generating') {
          dispatch({ type: 'SET_THREAD', thread: data.thread });
          if (data.generation_status === 'failed') {
            showToast(data.thread.last_error || 'Generation failed');
          } else {
            showToast(`Thread designed (${data.thread.tweets.length} tweets)`);
          }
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
  }, [isGenerating, threadUrl, showToast]);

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
    return `${threadUrl.replace('.json', '')}/${action}.json`;
  }, [threadUrl]);

  // ─── Tweet actions ───────────────────────────────────────────

  const handleTextChange = useCallback((position: number, text: string) => {
    dispatch({ type: 'UPDATE_TWEET_TEXT', position, text });
    setSaveStatus('unsaved');
  }, []);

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
      const data = await apiCall(threadActionUrl('schedule'), 'POST', {
        scheduled_at: new Date(scheduledAt).toISOString(),
      });
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      showToast('Scheduled');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Schedule failed');
    } finally {
      setScheduleLoading(false);
    }
  }, [apiCall, threadActionUrl, scheduledAt, showToast]);

  const handleUnschedule = useCallback(async () => {
    setScheduleLoading(true);
    try {
      const data = await apiCall(threadActionUrl('unschedule'), 'POST');
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      setScheduledAt('');
      showToast('Unscheduled');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unschedule failed');
    } finally {
      setScheduleLoading(false);
    }
  }, [apiCall, threadActionUrl, showToast]);

  const handlePostNow = useCallback(async () => {
    if (!window.confirm('Post this thread to X now?')) return;
    setPostNowLoading(true);
    try {
      const data = await apiCall(threadActionUrl('post_now'), 'POST');
      dispatch({ type: 'SET_THREAD', thread: data.thread });
      showToast('Posting started');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Post failed');
    } finally {
      setPostNowLoading(false);
    }
  }, [apiCall, threadActionUrl, showToast]);

  // ─── Thread stats ────────────────────────────────────────────

  const threadStats = useMemo(() => {
    const tweetCount = thread.tweets.length;
    const totalChars = thread.tweets.reduce((sum, t) => sum + parseTweet(t.text).weightedLength, 0);
    const overLimit = thread.tweets.some(t => parseTweet(t.text).weightedLength > 280);
    return { tweetCount, totalChars, overLimit };
  }, [thread.tweets]);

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

  return (
    <div className="flex flex-col h-full" data-testid="x-thread-designer">
      {/* Header */}
      <div className="border-b border-gray-200 bg-white px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <a href="/admin/x_threads" className="text-sm text-gray-500 hover:text-gray-700">
              &larr; Threads
            </a>
            <h1 className="text-lg font-semibold text-gray-900">Thread Designer</h1>
            <StatusBadge status={thread.status} />
          </div>

          <div className="flex items-center gap-3 text-sm text-gray-500">
            {phase === 'editor' && (
              <>
                <span>{threadStats.tweetCount} tweets</span>
                <span className="text-gray-300">&middot;</span>
                <span className={threadStats.overLimit ? 'text-red-500 font-medium' : ''}>
                  {threadStats.totalChars} chars
                </span>
              </>
            )}
            {thread.thread_url && (
              <>
                <span className="text-gray-300">&middot;</span>
                <a href={thread.thread_url} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                  View on X
                </a>
              </>
            )}
          </div>
        </div>

        {/* Phase indicator */}
        <div className="flex items-center gap-2 mt-2">
          <button
            onClick={() => setPhase('atoms')}
            className={`text-xs px-3 py-1 rounded-full font-medium transition-colors ${
              phase === 'atoms'
                ? 'bg-gray-800 text-white'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            1. Pick Atoms
          </button>
          <span className="text-gray-300 text-xs">&rarr;</span>
          <button
            onClick={() => thread.tweets.length > 0 && setPhase('editor')}
            className={`text-xs px-3 py-1 rounded-full font-medium transition-colors ${
              phase === 'editor'
                ? 'bg-gray-800 text-white'
                : thread.tweets.length > 0
                  ? 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                  : 'bg-gray-50 text-gray-300 cursor-not-allowed'
            }`}
          >
            2. Edit Thread
          </button>
        </div>

        {/* Post link */}
        <div className="mt-1">
          <a href={thread.post_url} className="text-sm text-blue-600 hover:underline">
            {thread.post_title}
          </a>
        </div>

        {/* Error banner — show for posting failures OR generation failures */}
        {thread.last_error && (thread.status === 'failed' || thread.generation_status === 'failed') && (
          <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded text-sm text-red-700">
            <strong>{thread.generation_status === 'failed' ? 'Generation error:' : 'Last error:'}</strong> {thread.last_error}
            {thread.error_count > 1 && <span className="ml-2 text-red-400">({thread.error_count} attempts)</span>}
          </div>
        )}

        {/* Generation indicator */}
        {isGenerating && (
          <div className="mt-3 p-3 bg-blue-50 border border-blue-200 rounded text-sm text-blue-700 flex items-center gap-2">
            <span className="inline-block w-4 h-4 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
            Designing thread... {elapsedTime > 0 && `(${elapsedTime}s)`}
          </div>
        )}
      </div>

      {/* ─── ATOMS PHASE ─────────────────────────────────────── */}
      {phase === 'atoms' && (
        <div className="flex-1 overflow-auto">
          <XThreadAtomSelector
            threadUrl={threadUrl}
            csrfToken={csrfToken}
            onGenerated={handleAssemblyStarted}
          />
        </div>
      )}

      {/* ─── EDITOR PHASE ────────────────────────────────────── */}
      {phase === 'editor' && (
        <>
          {/* Direction bar */}
          <div className="border-b border-gray-200 bg-gray-50 px-6 py-3">
            <div className="flex gap-3 items-start">
              <textarea
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
                placeholder="Give direction for regeneration (e.g., 'Make it spicier', 'Focus on the housing angle')..."
                className="flex-1 text-sm p-2 rounded border border-gray-200 bg-white resize-none"
                style={{ minHeight: '40px', maxHeight: '100px' }}
                disabled={isGenerating}
              />
              <ActionButton
                onClick={handleRegenerateThread}
                loading={regenLoading || isGenerating}
                loadingText={isGenerating ? `Generating (${elapsedTime}s)...` : 'Starting...'}
                disabled={isGenerating}
                className="px-4 py-2 text-sm font-medium bg-gray-800 text-white rounded hover:bg-gray-700 whitespace-nowrap"
              >
                Regenerate Thread
              </ActionButton>
            </div>

            {/* Show reasoning toggle */}
            {thread.generation_response && (
              <button
                onClick={() => setShowReasoning(!showReasoning)}
                className="mt-2 text-xs text-gray-500 hover:text-gray-700"
              >
                {showReasoning ? 'Hide' : 'Show'} LLM reasoning
              </button>
            )}
            {showReasoning && thread.generation_response && (
              <pre className="mt-2 p-3 bg-white border rounded text-xs text-gray-600 overflow-auto max-h-60 whitespace-pre-wrap">
                {thread.generation_response}
              </pre>
            )}
          </div>

          {/* Editor panel */}
          <div className="flex-1 overflow-auto px-6 py-4">
            <div className="max-w-2xl mx-auto">
              {thread.tweets.map((tweet, idx) => (
                <TweetCard
                  key={`${tweet.position}-${thread.tweets.length}`}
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
                />
              ))}

              {/* Add first tweet when empty */}
              {thread.tweets.length === 0 && !isGenerating && (
                <div className="text-center py-8">
                  <p className="text-gray-400 text-sm mb-3">No tweets yet.</p>
                  <button
                    onClick={() => dispatch({ type: 'ADD_TWEET', afterPosition: -1 })}
                    className="text-sm text-blue-600 hover:underline"
                  >
                    + Add first tweet
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Bottom bar */}
          <div className="border-t border-gray-200 bg-white px-6 py-3">
            <div className="flex items-center gap-4 flex-wrap">
              {/* Schedule controls */}
              {(thread.status === 'draft' || thread.status === 'scheduled') && (
                <>
                  <input
                    type="datetime-local"
                    value={scheduledAt}
                    onChange={(e) => setScheduledAt(e.target.value)}
                    className="text-sm border border-gray-200 rounded px-2 py-1.5"
                    disabled={isGenerating}
                  />

                  {thread.status === 'draft' && (
                    <ActionButton
                      onClick={handleSchedule}
                      loading={scheduleLoading}
                      loadingText="Scheduling..."
                      disabled={isGenerating || !scheduledAt}
                      className="px-3 py-1.5 text-sm font-medium bg-amber-500 text-white rounded hover:bg-amber-600"
                    >
                      Schedule
                    </ActionButton>
                  )}

                  {thread.status === 'scheduled' && (
                    <ActionButton
                      onClick={handleUnschedule}
                      loading={scheduleLoading}
                      loadingText="Unscheduling..."
                      className="px-3 py-1.5 text-sm font-medium bg-gray-200 text-gray-700 rounded hover:bg-gray-300"
                    >
                      Unschedule
                    </ActionButton>
                  )}

                  <ActionButton
                    onClick={handlePostNow}
                    loading={postNowLoading}
                    loadingText="Posting..."
                    disabled={isGenerating || thread.tweets.length === 0}
                    className="px-3 py-1.5 text-sm font-medium bg-blue-600 text-white rounded hover:bg-blue-700"
                  >
                    Post Now
                  </ActionButton>
                </>
              )}

              {/* Save indicator */}
              <div className="flex-1" />
              <span className={`text-xs ${
                saveStatus === 'saved' ? 'text-green-600'
                  : saveStatus === 'saving' ? 'text-gray-400'
                  : saveStatus === 'error' ? 'text-red-500'
                  : 'text-yellow-600'
              }`}>
                {saveStatus === 'saved' && '\u2713 Saved'}
                {saveStatus === 'saving' && 'Saving...'}
                {saveStatus === 'error' && 'Save failed'}
                {saveStatus === 'unsaved' && 'Unsaved changes'}
              </span>
            </div>
          </div>
        </>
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
  const threadUrl = dataset.threadUrl || '';
  const csrfToken = dataset.csrfToken ||
    document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';

  if (!threadUrl) {
    console.error('XThreadDesigner: No thread URL found');
    return;
  }

  const root = createRoot(container);
  root.render(<XThreadDesigner threadUrl={threadUrl} csrfToken={csrfToken} />);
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
