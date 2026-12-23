import { createHash } from 'node:crypto';
import { fetchWithSSRFGuard, SSRFError, type GuardedHttpResponse } from '../ssrf-validate.ts';
import { ConnectorRunLimitError } from '../connectors/client.ts';
import { decodeResponseText } from './decode-text.ts';
import {
  PW_DEFAULT_REQUEST_TIMEOUT_MS,
  PW_MAX_FEED_BYTES,
  type FeedKind,
  type HttpFetchFn,
  type RunBudget,
} from './types.ts';
import {
  worksFeedNotFound,
  worksPodcastDirectoryUnsupported,
  worksPrivateFeedRejected,
  worksRateLimited,
  worksResponseTooLarge,
} from './errors.ts';

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'key', 'auth', 'sig', 'secret', 'apikey', 'api_key', 'access_token',
  'pass', 'pwd', 'password', 'expires', 'signature', 'credential', 'credentials',
  'session', 'jwt', 'private', 'auth_token', 'feed_token', 'subscriber_token',
]);

const SENSITIVE_QUERY_PREFIXES = ['x-amz-', 'x-goog-', 'amz-', 'aws-'];

const PRIVATE_PATH_SEGMENTS = new Set(['private', 'members', 'subscriber', 'subscribers', 'secret', 'patreon-rss']);

const PRIVATE_FEED_HOST_PATTERNS: ReadonlyArray<{ hostRe: RegExp; pathRe: RegExp }> = [
  { hostRe: /(^|\.)patreon\.com$/i, pathRe: /\/rss\//i },
  { hostRe: /(^|\.)substack\.com$/i, pathRe: /\/feed\/private\//i },
  { hostRe: /(^|\.)memberful\.com$/i, pathRe: /\/feed\//i },
  { hostRe: /(^|\.)supercast\.com$/i, pathRe: /\/feeds?\//i },
  { hostRe: /(^|\.)transistor\.fm$/i, pathRe: /\/(private|shows\/[^/]+\/private)/i },
  { hostRe: /(^|\.)supportingcast\.fm$/i, pathRe: /\/feeds?\//i },
  { hostRe: /(^|\.)glow\.fm$/i, pathRe: /\/feeds?\//i },
  { hostRe: /(^|\.)memberspace\.com$/i, pathRe: /\/feeds?\//i },
];

const CLOSED_PODCAST_DIRECTORY_HOSTS = [
  /(^|\.)open\.spotify\.com$/i,
  /(^|\.)spotify\.com$/i,
  /(^|\.)music\.amazon\./i,
  /(^|\.)audible\./i,
  /(^|\.)pca\.st$/i,
  /(^|\.)pocketcasts\.com$/i,
];

const TRACKING_PARAMS = new Set([
  'ref', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'si', 'feature', 'pp', 's',
]);

const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const YOUTUBE_PLAYLIST_ID_RE = /^(?:PL|UU|OL|FL|RD)[A-Za-z0-9_-]{10,64}$/;
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Extract ONLY the safe hostname (never credentials, path, or query). */
export function safeHostOf(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase() || 'unknown-host';
  } catch {
    return 'invalid-url';
  }
}

const PUBLIC_HEX_PREDECESSORS = new Set(['shows', 'show', 'episodes', 'episode', 'commit', 'commits', 'blob', 'tree', 'p', 'posts', 'post', 'articles', 'article']);

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function looksLikeOpaqueSecretSegment(segment: string, prevSegment?: string): boolean {
  const cleaned = segment.replace(/\.(xml|rss|atom|json|vtt|srt)$/i, '');
  if (cleaned.length < 24) return false;
  if (YOUTUBE_CHANNEL_ID_RE.test(cleaned) || YOUTUBE_PLAYLIST_ID_RE.test(cleaned)) return false;
  // UUID path segments (e.g., subscriber-only podcast feed bearer tokens) require a known public resource prefix.
  if (UUID_SEGMENT_RE.test(cleaned)) {
    if (prevSegment && PUBLIC_HEX_PREDECESSORS.has(prevSegment.toLowerCase())) return false;
    return true;
  }
  // Normal multi-word human slugs (including Notion-style "<slug>-<32hex>") are not secrets.
  if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/i.test(cleaned)) return false;
  // Standalone pure hex IDs under known public resource prefixes (e.g., Acast /public/shows/<24hex>, GitHub /commit/<40hex>).
  if (/^[0-9a-f]{24,}$/i.test(cleaned)) {
    if (prevSegment && PUBLIC_HEX_PREDECESSORS.has(prevSegment.toLowerCase())) return false;
    return true;
  }
  if (/^[A-Za-z0-9_-]{24,}$/.test(cleaned) && !cleaned.includes('-') && /[A-Z]/.test(cleaned) && /[a-z]/.test(cleaned) && /[0-9]/.test(cleaned)) return true;
  if (/^[A-Za-z0-9_=-]{32,}$/.test(cleaned) && !cleaned.includes('-')) return true;
  return false;
}

/**
 * Validate a URL for public catalog intake: reject userinfo, auth query params,
 * and private-feed path-token shapes BEFORE persisting config or fetching.
 * Never logs raw URL, path, query, or tokens.
 */
export function assertSafePublicUrl(rawUrl: string, label?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw worksPrivateFeedRejected(label ?? 'invalid-url');
  }
  const safe = label ?? (parsed.hostname.toLowerCase() || 'unknown-host');
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw worksPrivateFeedRejected(safe);
  }
  if (parsed.username || parsed.password) {
    throw worksPrivateFeedRejected(safe);
  }
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (SENSITIVE_QUERY_KEYS.has(lower) || SENSITIVE_QUERY_PREFIXES.some((p) => lower.startsWith(p))) {
      throw worksPrivateFeedRejected(safe);
    }
  }
  const decodePathStrict = (raw: string): string => {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw worksPrivateFeedRejected(safe);
    }
  };
  const decodedOnce = decodePathStrict(parsed.pathname);
  const decodedTwice = decodedOnce.includes('%') ? decodePathStrict(decodedOnce) : decodedOnce;
  const candidatePaths = [...new Set([parsed.pathname, decodedOnce, decodedTwice])];
  const host = parsed.hostname.toLowerCase();
  for (const rule of PRIVATE_FEED_HOST_PATTERNS) {
    if (rule.hostRe.test(host) && candidatePaths.some((p) => rule.pathRe.test(p))) {
      throw worksPrivateFeedRejected(safe);
    }
  }
  for (const candidatePath of candidatePaths) {
    const segments = candidatePath.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const lower = seg.toLowerCase();
      if (PRIVATE_PATH_SEGMENTS.has(lower) || looksLikeOpaqueSecretSegment(seg, segments[i - 1])) {
        throw worksPrivateFeedRejected(safe);
      }
    }
  }
  return parsed;
}

export function extractYouTubeVideoId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0] ?? '';
      return YOUTUBE_VIDEO_ID_RE.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && YOUTUBE_VIDEO_ID_RE.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0]!)) {
        return YOUTUBE_VIDEO_ID_RE.test(parts[1]!) ? parts[1]! : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Normalize a public display URL: strip tracking params + fragment, canonicalize YouTube watch URLs. */
export function normalizePublicDisplayUrl(rawUrl: string): string {
  const parsed = assertSafePublicUrl(rawUrl);
  const ytId = extractYouTubeVideoId(parsed.toString());
  if (ytId) return `https://www.youtube.com/watch?v=${ytId}`;
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.toString();
}

export function computeWorkKey(opts: {
  youtubeVideoId?: string | null;
  displayUrl?: string | null;
  feedId?: string | null;
  guid?: string | null;
}): string {
  if (opts.youtubeVideoId && YOUTUBE_VIDEO_ID_RE.test(opts.youtubeVideoId)) {
    return `yt:${opts.youtubeVideoId}`;
  }
  if (opts.displayUrl) {
    const ytId = extractYouTubeVideoId(opts.displayUrl);
    if (ytId) return `yt:${ytId}`;
    const canonical = normalizePublicDisplayUrl(opts.displayUrl);
    return `url:${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
  }
  const feedPart = opts.feedId ?? 'manual';
  const guidHash = createHash('sha256').update(opts.guid ?? '', 'utf8').digest('hex').slice(0, 16);
  return `feed:${feedPart}:${guidHash}`;
}

export function computeFeedId(kind: FeedKind, canonicalLocator: string): string {
  const prefix = kind === 'youtube_channel' ? 'ytc'
    : kind === 'youtube_playlist' ? 'ytp'
    : kind === 'podcast' ? 'pod'
    : 'blog';
  const hash = createHash('sha256').update(`${kind}:${canonicalLocator}`, 'utf8').digest('hex').slice(0, 10);
  return `${prefix}-${hash}`;
}

/**
 * The one HTTP boundary of the connector. Besides the byte and request budgets it normalizes what the default
 * transport reports in its own terms, so every caller and stop classifier sees one shape: a provider quota refusal
 * (HTTP 429, on any host) is `rate_limited` with the wait the provider named, never "not public" or "no captions";
 * the transport's request timeout is a `TimeoutError` and a caller's abort an `AbortError`.
 */
export async function guardedFetch(
  url: string,
  opts: { maxBytes?: number; timeoutMs?: number; headers?: Record<string, string>; signal?: AbortSignal; allowApiHeader?: boolean },
  http?: HttpFetchFn,
  budget?: RunBudget,
): Promise<GuardedHttpResponse> {
  const maxBytes = opts.maxBytes ?? PW_MAX_FEED_BYTES;
  const timeoutMs = opts.timeoutMs ?? PW_DEFAULT_REQUEST_TIMEOUT_MS;
  const safeHost = safeHostOf(url);
  if (budget) {
    if (Date.now() >= budget.deadlineAtMs) throw new ConnectorRunLimitError('deadline', 'Published-works run wall-clock deadline reached');
    if (budget.httpRequests >= budget.maxHttpRequests) throw new ConnectorRunLimitError('max_requests', 'Published-works HTTP request budget reached');
    if (budget.totalBytes >= budget.maxTotalBytes) throw new ConnectorRunLimitError('max_requests', 'Published-works decoded byte budget reached');
    budget.httpRequests++;
  }
  let res: GuardedHttpResponse;
  try {
    res = http
      ? await http({ url, headers: opts.headers, timeoutMs, maxBytes, signal: opts.signal })
      : await fetchWithSSRFGuard(url, {
          timeoutMs,
          maxBytes,
          headers: { 'user-agent': 'gbrain-published-works/1.0', ...(opts.headers ?? {}) },
          signal: opts.signal,
        });
    if (res.body.byteLength > maxBytes) {
      throw worksResponseTooLarge(safeHost, maxBytes);
    }
    if (budget) budget.totalBytes += res.body.byteLength;
  } catch (err) {
    if (err instanceof SSRFError && err.code === 'CREDENTIALS_IN_URL') {
      throw worksPrivateFeedRejected(safeHost);
    }
    if (err instanceof SSRFError && (err.code === 'REQUEST_TIMEOUT' || err.code === 'REQUEST_ABORTED')) {
      throw new DOMException(err.message, err.code === 'REQUEST_TIMEOUT' ? 'TimeoutError' : 'AbortError');
    }
    if (err instanceof Error && /exceeded.*byte|too large|maxBytes/i.test(err.message)) {
      throw worksResponseTooLarge(safeHost, maxBytes);
    }
    throw err;
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after') ?? '');
    throw worksRateLimited(safeHost, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
  }
  return res;
}

export interface ResolvedFeed {
  feed_id: string;
  kind: FeedKind;
  fetch_url: string;
  display_url: string;
  channel_id?: string;
  playlist_id?: string;
}

export async function resolveYouTubeChannel(input: string, http?: HttpFetchFn, budget?: RunBudget): Promise<ResolvedFeed> {
  const trimmed = input.trim();
  if (YOUTUBE_CHANNEL_ID_RE.test(trimmed)) {
    const fetch_url = `https://www.youtube.com/feeds/videos.xml?channel_id=${trimmed}`;
    const display_url = `https://www.youtube.com/channel/${trimmed}`;
    return { feed_id: computeFeedId('youtube_channel', trimmed), kind: 'youtube_channel', fetch_url, display_url, channel_id: trimmed };
  }
  let targetUrl: string;
  if (trimmed.startsWith('@')) {
    targetUrl = `https://www.youtube.com/${trimmed}`;
  } else if (/^https?:\/\//i.test(trimmed)) {
    const parsed = assertSafePublicUrl(trimmed);
    const chanMatch = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/.exec(parsed.pathname);
    if (chanMatch) {
      const id = chanMatch[1]!;
      return {
        feed_id: computeFeedId('youtube_channel', id),
        kind: 'youtube_channel',
        fetch_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`,
        display_url: `https://www.youtube.com/channel/${id}`,
        channel_id: id,
      };
    }
    const feedChan = parsed.searchParams.get('channel_id');
    if (feedChan && YOUTUBE_CHANNEL_ID_RE.test(feedChan)) {
      return {
        feed_id: computeFeedId('youtube_channel', feedChan),
        kind: 'youtube_channel',
        fetch_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${feedChan}`,
        display_url: `https://www.youtube.com/channel/${feedChan}`,
        channel_id: feedChan,
      };
    }
    targetUrl = parsed.toString();
  } else {
    targetUrl = `https://www.youtube.com/@${trimmed.replace(/^@+/, '')}`;
  }
  assertSafePublicUrl(targetUrl);
  const res = await guardedFetch(targetUrl, { maxBytes: PW_MAX_FEED_BYTES }, http, budget);
  const html = res.body.toString('utf8');
  const channelId = extractChannelIdFromHtml(html);
  if (!channelId) throw worksFeedNotFound(safeHostOf(targetUrl));
  return {
    feed_id: computeFeedId('youtube_channel', channelId),
    kind: 'youtube_channel',
    fetch_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
    display_url: `https://www.youtube.com/channel/${channelId}`,
    channel_id: channelId,
  };
}

function extractChannelIdFromHtml(html: string): string | null {
  const patterns = [
    /youtube\.com\/feeds\/videos\.xml\?channel_id=(UC[A-Za-z0-9_-]{22})/,
    /"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
    /"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
    /itemprop="channelId"[^>]*content="(UC[A-Za-z0-9_-]{22})"/i,
    /youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1] && YOUTUBE_CHANNEL_ID_RE.test(m[1])) return m[1];
  }
  return null;
}

export function resolveYouTubePlaylist(input: string): ResolvedFeed {
  const trimmed = input.trim();
  let playlistId: string | null = null;
  if (YOUTUBE_PLAYLIST_ID_RE.test(trimmed)) {
    playlistId = trimmed;
  } else {
    const parsed = assertSafePublicUrl(trimmed);
    const list = parsed.searchParams.get('list') ?? parsed.searchParams.get('playlist_id');
    if (list && YOUTUBE_PLAYLIST_ID_RE.test(list)) playlistId = list;
  }
  if (!playlistId) throw worksFeedNotFound(safeHostOf(trimmed));
  return {
    feed_id: computeFeedId('youtube_playlist', playlistId),
    kind: 'youtube_playlist',
    fetch_url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`,
    display_url: `https://www.youtube.com/playlist?list=${playlistId}`,
    playlist_id: playlistId,
  };
}

/** Extract <link rel="alternate" type="application/rss+xml|atom+xml" href="..."> from HTML. */
function tryResolveAbsoluteUrl(href: string, baseUrl: string): string | null {
  try {
    return new URL(href.trim(), baseUrl).toString();
  } catch {
    return null;
  }
}

export function discoverAlternateFeedUrl(html: string, baseUrl: string): string | null {
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const relVal = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? '').toLowerCase();
    if (!relVal.split(/\s+/).includes('alternate')) continue;
    const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const typeVal = (type?.[1] ?? type?.[2] ?? type?.[3] ?? '').toLowerCase();
    if (!typeVal.includes('rss+xml') && !typeVal.includes('atom+xml') && !typeVal.includes('xml')) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const hrefVal = href?.[1] ?? href?.[2] ?? href?.[3];
    if (!hrefVal) continue;
    const resolved = tryResolveAbsoluteUrl(hrefVal, baseUrl);
    if (!resolved) continue;
    assertSafePublicUrl(resolved);
    return resolved;
  }
  return null;
}

export function looksLikeXmlFeed(body: string, contentType: string): boolean {
  const ct = contentType.toLowerCase();
  const lead = body.trimStart().slice(0, 512).toLowerCase();
  if (lead.startsWith('<!doctype html') || lead.startsWith('<html')) return false;
  if (ct.includes('rss+xml') || ct.includes('atom+xml') || ct.includes('application/xml') || ct.includes('text/xml')) {
    return lead.includes('<rss') || lead.includes('<feed') || lead.includes('<rdf:rdf') || lead.startsWith('<?xml');
  }
  return lead.includes('<rss') || lead.includes('<feed') || lead.includes('<rdf:rdf');
}

export async function resolvePodcastFeed(input: string, http?: HttpFetchFn, budget?: RunBudget): Promise<ResolvedFeed> {
  const parsed = assertSafePublicUrl(input);
  const host = parsed.hostname.toLowerCase();
  if (CLOSED_PODCAST_DIRECTORY_HOSTS.some((re) => re.test(host))) {
    throw worksPodcastDirectoryUnsupported(host);
  }
  // Apple Podcasts show URL -> keyless iTunes Lookup API
  if (/(^|\.)podcasts\.apple\.com$/i.test(host)) {
    const idMatch = /\/id(\d+)/.exec(parsed.pathname);
    if (!idMatch?.[1]) throw worksPodcastDirectoryUnsupported(host);
    const lookupUrl = `https://itunes.apple.com/lookup?id=${idMatch[1]}`;
    const res = await guardedFetch(lookupUrl, { maxBytes: PW_MAX_FEED_BYTES }, http, budget);
    let data: { results?: Array<{ feedUrl?: string }> };
    try {
      data = JSON.parse(res.body.toString('utf8')) as { results?: Array<{ feedUrl?: string }> };
    } catch {
      throw worksPodcastDirectoryUnsupported(host);
    }
    const feedUrl = data.results?.find((r) => typeof r.feedUrl === 'string' && r.feedUrl)?.feedUrl;
    if (!feedUrl) throw worksPodcastDirectoryUnsupported(host);
    assertSafePublicUrl(feedUrl);
    const displayUrl = normalizePublicDisplayUrl(parsed.toString());
    return {
      feed_id: computeFeedId('podcast', feedUrl),
      kind: 'podcast',
      fetch_url: feedUrl,
      display_url: displayUrl,
    };
  }
  // Direct RSS/Atom feed or HTML page with <link rel="alternate">
  const res = await guardedFetch(parsed.toString(), { maxBytes: PW_MAX_FEED_BYTES }, http, budget);
  const text = decodeResponseText(res);
  const ct = res.headers.get('content-type') ?? '';
  if (looksLikeXmlFeed(text, ct)) {
    const clean = normalizePublicDisplayUrl(parsed.toString());
    return { feed_id: computeFeedId('podcast', parsed.toString()), kind: 'podcast', fetch_url: parsed.toString(), display_url: clean };
  }
  const discovered = discoverAlternateFeedUrl(text, res.url || parsed.toString());
  if (discovered) {
    return {
      feed_id: computeFeedId('podcast', discovered),
      kind: 'podcast',
      fetch_url: discovered,
      display_url: normalizePublicDisplayUrl(parsed.toString()),
    };
  }
  throw worksPodcastDirectoryUnsupported(host);
}

export async function resolveBlogFeed(input: string, http?: HttpFetchFn, budget?: RunBudget): Promise<ResolvedFeed> {
  const parsed = assertSafePublicUrl(input);
  const res = await guardedFetch(parsed.toString(), { maxBytes: PW_MAX_FEED_BYTES }, http, budget);
  const text = decodeResponseText(res);
  const ct = res.headers.get('content-type') ?? '';
  if (looksLikeXmlFeed(text, ct)) {
    const clean = normalizePublicDisplayUrl(parsed.toString());
    return { feed_id: computeFeedId('blog', parsed.toString()), kind: 'blog', fetch_url: parsed.toString(), display_url: clean };
  }
  const discovered = discoverAlternateFeedUrl(text, res.url || parsed.toString());
  if (!discovered) throw worksFeedNotFound(parsed.hostname.toLowerCase());
  return {
    feed_id: computeFeedId('blog', discovered),
    kind: 'blog',
    fetch_url: discovered,
    display_url: normalizePublicDisplayUrl(parsed.toString()),
  };
}
