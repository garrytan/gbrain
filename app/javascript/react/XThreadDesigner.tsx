import React, { useState, useCallback, useEffect, useRef, useReducer, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import twitterText from 'twitter-text';
const { parseTweet } = twitterText;
import { useToast, Toast } from './shared/useToast';
import { useDebounce } from './shared/useDebounce';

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
  created_at: string;
  updated_at: string;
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
  created_at: '', updated_at: '',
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

// ─── Tweet Card ────────────────────────────────────────────────

function TweetCard({
  tweet, isGenerating, tweetActionLoading, onTextChange, onDelete, onAddAfter,
  onRegenerate, onRewriteToFit, onSplit, onPaste, onRemoveMedia, onQuoteUrlChange,
}: {
  tweet: Tweet;
  isGenerating: boolean;
  tweetActionLoading: number | null;
  onTextChange: (position: number, text: string) => void;
  onDelete: (position: number) => void;
  onAddAfter: (position: number) => void;
  onRegenerate: (position: number) => void;
  onRewriteToFit: (position: number) => void;
  onSplit: (position: number) => void;
  onPaste: (e: React.ClipboardEvent, position: number) => void;
  onRemoveMedia: (position: number, mediaId: number) => void;
  onQuoteUrlChange: (position: number, url: string | null) => void;
}) {
  const isPosted = !!tweet.x_tweet_id;
  const isLocked = isPosted || isGenerating;
  const isThisTweetLoading = tweetActionLoading === tweet.position;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [showQuoteUrl, setShowQuoteUrl] = useState(!!tweet.quote_tweet_url);

  // Auto-resize textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 'px';
    }
  }, [tweet.text]);

  return (
    <div className="relative">
      <div className={`border rounded-lg p-4 ${isPosted ? 'border-green-300 bg-green-50' : 'border-gray-200 bg-white'} ${isThisTweetLoading ? 'opacity-60' : ''}`}>
        {/* Position badge + posted indicator */}
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-gray-800 text-white text-xs font-bold">
              {tweet.position + 1}
            </span>
            {isPosted && (
              <span className="text-green-600 text-xs font-medium flex items-center gap-1">
                &#10003; Posted
              </span>
            )}
          </div>
          <CharacterCounter text={tweet.text} />
        </div>

        {/* Tweet text */}
        <textarea
          ref={textareaRef}
          value={tweet.text}
          onChange={(e) => onTextChange(tweet.position, e.target.value)}
          onPaste={(e) => onPaste(e, tweet.position)}
          disabled={isLocked}
          placeholder="Write your tweet..."
          className={`w-full resize-none rounded border p-3 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-blue-400 ${
            isLocked ? 'bg-gray-50 text-gray-600 cursor-not-allowed' : 'bg-white text-gray-900 border-gray-200'
          }`}
          style={{ minHeight: '80px' }}
          data-testid={`tweet-textarea-${tweet.position}`}
        />

        {/* Media thumbnails */}
        {tweet.media && tweet.media.length > 0 && (
          <div className="flex gap-2 mt-2 flex-wrap">
            {tweet.media.map(m => (
              <div key={m.id} className="relative group">
                <img src={m.url} alt="" className="w-16 h-16 object-cover rounded border" />
                {!isLocked && (
                  <button
                    onClick={() => onRemoveMedia(tweet.position, m.id)}
                    className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-red-500 text-white text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  >
                    &times;
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Quote tweet URL */}
        {showQuoteUrl && (
          <div className="mt-2">
            <input
              type="text"
              value={tweet.quote_tweet_url || ''}
              onChange={(e) => onQuoteUrlChange(tweet.position, e.target.value || null)}
              placeholder="https://x.com/user/status/..."
              disabled={isLocked}
              className="w-full text-xs p-2 rounded border border-gray-200 bg-gray-50"
            />
          </div>
        )}

        {/* Tweet actions */}
        {!isPosted && (
          <div className="flex items-center gap-1 mt-3 flex-wrap">
            <ActionButton
              onClick={() => onRegenerate(tweet.position)}
              loading={isThisTweetLoading}
              loadingText="..."
              disabled={isGenerating}
              className="text-xs px-2 py-1 rounded border border-gray-200 hover:bg-gray-50 text-gray-600"
              title="Regenerate this tweet (Opus)"
            >
              &#8635; Regen
            </ActionButton>
            <ActionButton
              onClick={() => onRewriteToFit(tweet.position)}
              loading={isThisTweetLoading}
              disabled={isGenerating}
              className="text-xs px-2 py-1 rounded border border-gray-200 hover:bg-gray-50 text-gray-600"
              title="Rewrite to fit 280 chars (Sonnet)"
            >
              &#9986; Fit
            </ActionButton>
            <ActionButton
              onClick={() => onSplit(tweet.position)}
              loading={isThisTweetLoading}
              disabled={isGenerating}
              className="text-xs px-2 py-1 rounded border border-gray-200 hover:bg-gray-50 text-gray-600"
              title="Split into multiple tweets (Sonnet)"
            >
              &#8862; Split
            </ActionButton>
            <button
              onClick={() => setShowQuoteUrl(!showQuoteUrl)}
              className="text-xs px-2 py-1 rounded border border-gray-200 hover:bg-gray-50 text-gray-600"
              title="Toggle quote tweet URL"
            >
              &#8220; Quote
            </button>
            <div className="flex-1" />
            <ActionButton
              onClick={() => onDelete(tweet.position)}
              disabled={isGenerating}
              className="text-xs px-2 py-1 rounded border border-red-200 hover:bg-red-50 text-red-500"
              title="Delete tweet"
            >
              &#10005;
            </ActionButton>
          </div>
        )}
      </div>

      {/* Add tweet button between cards */}
      {!isPosted && !isGenerating && (
        <div className="flex justify-center my-1">
          <button
            onClick={() => onAddAfter(tweet.position)}
            className="text-xs text-gray-400 hover:text-blue-600 px-2 py-1"
            title="Add tweet after this one"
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

  // Paste handler for images
  const handlePaste = useCallback(async (e: React.ClipboardEvent, position: number) => {
    const imageItem = Array.from(e.clipboardData.items).find(i => i.type.startsWith('image/'));
    if (!imageItem) return;

    e.preventDefault();
    const file = imageItem.getAsFile();
    if (!file) return;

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
            <span>{threadStats.tweetCount} tweets</span>
            <span className="text-gray-300">&middot;</span>
            <span className={threadStats.overLimit ? 'text-red-500 font-medium' : ''}>
              {threadStats.totalChars} chars
            </span>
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
        <div className="max-w-2xl mx-auto space-y-1">
          {thread.tweets.map(tweet => (
            <TweetCard
              key={`${tweet.position}-${thread.tweets.length}`}
              tweet={tweet}
              isGenerating={isGenerating}
              tweetActionLoading={tweetActionLoading}
              onTextChange={handleTextChange}
              onDelete={handleDelete}
              onAddAfter={handleAddAfter}
              onRegenerate={handleRegenerate}
              onRewriteToFit={handleRewriteToFit}
              onSplit={handleSplit}
              onPaste={handlePaste}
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
