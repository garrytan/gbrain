/**
 * Server-side YouTube channel title lookup for `bobochang.youtube.channel_request.v1`.
 *
 * A kid device names a channel only by its id. The title shown on the
 * parent's triage card is fetched here from YouTube `channels.list`, never
 * taken from the caller, and reduced to at most 80 inert plain characters.
 * Only `snippet.title` is requested and read; descriptions and thumbnails are
 * never fetched. Any failure yields a fixed fallback title.
 */
import { fetchWithSSRFGuard, type GuardedHttpOptions } from '../core/ssrf-validate.ts';
import { RateLimiter } from '../mcp/rate-limit.ts';
import { relaySanitize, sanitizePlainText } from './sanitize.ts';
import type { RelayStore } from './types.ts';

export const YOUTUBE_FALLBACK_TITLE = 'Title unavailable';
export const YOUTUBE_TITLE_MAX_CHARS = 80;
export const YOUTUBE_TITLE_CACHE_MS = 24 * 60 * 60 * 1000;
export const YOUTUBE_TRANSIENT_CACHE_MS = 10 * 60 * 1000;
export const YOUTUBE_LOOKUPS_PER_CHILD_PER_DAY = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels';

export function isValidYoutubeChannelId(s: unknown): s is string {
  return typeof s === 'string' && s.length === 24 && /^UC[A-Za-z0-9_-]{22}$/.test(s);
}

export function isValidYoutubeVideoId(s: unknown): s is string {
  return typeof s === 'string' && s.length === 11 && /^[A-Za-z0-9_-]{11}$/.test(s);
}

export type YoutubeFetchImpl = (url: string, init: GuardedHttpOptions) => Promise<{ ok: boolean; status: number; body: Buffer | Uint8Array | string }>;

export interface YoutubeChannelLookupOptions {
  channelId: string;
  childId: string;
  store: RelayStore;
  apiKey?: string;
  fetchImpl?: YoutubeFetchImpl;
  nowMs?: number;
  /** Per-child cap on uncached API calls; defaults to a process-wide 10/day limiter. */
  limiter?: RateLimiter;
  env?: Record<string, string | undefined>;
}

export interface YoutubeChannelLookupResult {
  /** A sanitized title, or the fixed fallback. Always safe to show. */
  title: string;
  source: 'cache' | 'api' | 'fallback';
  reason?: 'invalid_channel_id' | 'no_api_key' | 'quota' | 'pending' | 'not_found' | 'fetch_failed' | 'blocked';
}

const defaultLimiter = new RateLimiter({ limit: YOUTUBE_LOOKUPS_PER_CHILD_PER_DAY, windowMs: DAY_MS, lruCap: 1024 });
const fallback = (reason: YoutubeChannelLookupResult['reason']): YoutubeChannelLookupResult => ({ title: YOUTUBE_FALLBACK_TITLE, source: 'fallback', reason });

export function youtubeChannelLookupUrl(channelId: string): string {
  return `${CHANNELS_URL}?part=snippet&id=${encodeURIComponent(channelId)}&maxResults=1&fields=${encodeURIComponent('items(id,snippet/title)')}`;
}

/** The one field read from the response: `items[0].snippet.title`, and only when the single item is the channel asked for. */
function titleFromBody(body: Buffer | Uint8Array | string, channelId: string): string | null {
  const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
  const parsed: unknown = JSON.parse(text);
  const items = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(items) || items.length !== 1) return null;
  const item = items[0] as { id?: unknown; snippet?: { title?: unknown } } | null;
  if (!item || item.id !== channelId || typeof item.snippet?.title !== 'string') return null;
  return item.snippet.title;
}

export async function lookupYoutubeChannelTitle(opts: YoutubeChannelLookupOptions): Promise<YoutubeChannelLookupResult> {
  const { channelId, childId, store } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  if (!isValidYoutubeChannelId(channelId)) return fallback('invalid_channel_id');
  try {
    const cached = store.getCachedChannelTitle(channelId, nowMs);
    if (cached.hit) return cached.title === null ? fallback('not_found') : { title: cached.title, source: 'cache' };
    if (!opts.apiKey) return fallback('no_api_key');
    if (store.hasPendingChannelRequest(childId, channelId, nowMs)) return fallback('pending');
    if (store.countChannelRequestsSince(childId, new Date(nowMs - DAY_MS).toISOString()) >= YOUTUBE_LOOKUPS_PER_CHILD_PER_DAY) return fallback('quota');
    if (!(opts.limiter ?? defaultLimiter).check(childId).allowed) return fallback('quota');

    const request: GuardedHttpOptions = {
      method: 'GET',
      headers: { accept: 'application/json', 'x-goog-api-key': opts.apiKey },
      maxRedirects: 0,
      timeoutMs: 4000,
      maxBytes: 16384,
      sameOrigin: true,
    };
    let raw: string | null;
    try {
      const response = await (opts.fetchImpl ?? fetchWithSSRFGuard)(youtubeChannelLookupUrl(channelId), request);
      if (!response.ok || response.status !== 200) throw new Error('youtube lookup failed');
      raw = titleFromBody(response.body, channelId);
    } catch {
      store.putCachedChannelTitle(channelId, null, YOUTUBE_TRANSIENT_CACHE_MS, nowMs);
      return fallback('fetch_failed');
    }
    const title = raw === null ? '' : sanitizePlainText(raw, YOUTUBE_TITLE_MAX_CHARS);
    const safe = title.length > 0 && relaySanitize(title, 'outbound', { env: opts.env, extraNeedles: [opts.apiKey] }).ok;
    store.putCachedChannelTitle(channelId, safe ? title : null, YOUTUBE_TITLE_CACHE_MS, nowMs);
    if (!safe) return fallback(raw === null ? 'not_found' : 'blocked');
    return { title, source: 'api' };
  } catch {
    return fallback('fetch_failed');
  }
}
