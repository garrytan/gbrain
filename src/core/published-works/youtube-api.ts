import { ConnectorRunLimitError } from '../connectors/client.ts';
import { opError } from '../ops/contract.ts';
import {
  PW_MAX_CAPTION_BYTES,
  PW_MAX_FEED_BYTES,
  type FeedConfig,
  type HttpFetchFn,
  type NormalizedWorkItem,
  type RunBudget,
} from './types.ts';
import {
  assertSafePublicUrl,
  computeWorkKey,
  extractYouTubeVideoId,
  guardedFetch,
  normalizePublicDisplayUrl,
  safeHostOf,
} from './url-resolve.ts';
import { parseCaptionsToText, sanitizeExternalText, sanitizeInlineTitle } from './feed-parse.ts';
import {
  worksAuthRequired,
  worksPublicStatusUnverified,
  worksRateLimited,
} from './errors.ts';

const YT_API_BASE = 'https://www.googleapis.com/youtube/v3';

export interface YouTubeApiKeyInfo {
  envVar: string;
  key: string;
}

export function resolveYouTubeApiKey(tokenEnv: string | null | undefined, env: Record<string, string | undefined> = {}): YouTubeApiKeyInfo | null {
  const envVar = tokenEnv?.trim() || 'YOUTUBE_API_KEY';
  const raw = env[envVar]?.trim();
  if (!raw) return null;
  return { envVar, key: raw };
}

function parseIsoDuration(iso: string | undefined): string | null {
  if (!iso) return null;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!m) return null;
  const h = Number(m[1] ?? 0);
  const min = Number(m[2] ?? 0);
  const s = Number(m[3] ?? 0);
  if (h > 0) return `${h}:${String(min).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${min}:${String(s).padStart(2, '0')}`;
}

class InvalidYouTubePageTokenError extends Error {
  constructor() { super('YouTube API rejected stale pageToken'); }
}

async function fetchYouTubeApiJson(
  url: string,
  apiKey: YouTubeApiKeyInfo,
  http?: HttpFetchFn,
  budget?: RunBudget,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await guardedFetch(
    url,
    { maxBytes: PW_MAX_FEED_BYTES, headers: { 'X-Goog-Api-Key': apiKey.key, accept: 'application/json' }, signal },
    http,
    budget,
  );
  if (res.status === 401) throw worksAuthRequired(apiKey.envVar);
  if (res.status === 400) {
    const errText = res.body.toString('utf8').trim();
    if (errText) {
      try {
        const errBody = JSON.parse(errText) as Record<string, unknown>;
        const errObj = errBody.error as Record<string, unknown> | undefined;
        const reasons = ((errObj?.errors ?? []) as Array<{ reason?: string }>).map((e) => String(e.reason ?? ''));
        const msg = String(errObj?.message ?? '');
        if (reasons.some((r) => r.toLowerCase() === 'invalidpagetoken') || /pagetoken/i.test(msg)) {
          throw new InvalidYouTubePageTokenError();
        }
      } catch (e) {
        if (e instanceof InvalidYouTubePageTokenError) throw e;
      }
    }
    throw worksAuthRequired(apiKey.envVar);
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after') ?? '');
    throw worksRateLimited('www.googleapis.com', Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
  }
  const text = res.body.toString('utf8').trim();
  if (res.status === 403) {
    if (!text) throw worksRateLimited('www.googleapis.com', 3600);
    try {
      const errBody = JSON.parse(text) as Record<string, unknown>;
      const reasons = (((errBody.error as Record<string, unknown> | undefined)?.errors ?? []) as Array<{ reason?: string }>).map((e) => e.reason ?? '');
      if (reasons.some((r) => r.toLowerCase().includes('quota') || r.toLowerCase().includes('ratelimit'))) {
        throw worksRateLimited('www.googleapis.com', 3600);
      }
      throw worksAuthRequired(apiKey.envVar);
    } catch (parseOrTypedErr) {
      if (parseOrTypedErr && typeof parseOrTypedErr === 'object' && 'code' in parseOrTypedErr) throw parseOrTypedErr;
      throw worksRateLimited('www.googleapis.com', 3600);
    }
  }
  if (!res.ok) throw new Error(`YouTube API request failed with HTTP ${res.status}`);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`YouTube API returned invalid JSON (HTTP ${res.status})`);
  }
}

/** Backfill full public history of a YouTube channel or playlist via Data API v3 (X-Goog-Api-Key). */
export async function fetchYouTubeApiHistory(
  feed: FeedConfig,
  apiKey: YouTubeApiKeyInfo,
  maxItems: number,
  http?: HttpFetchFn,
  budget?: RunBudget,
  startPageToken?: string | null,
): Promise<{ feedAuthor: string | null; items: NormalizedWorkItem[]; nextPageToken: string | null }> {
  let playlistId = feed.playlist_id ?? null;
  let feedAuthor: string | null = null;
  if (!playlistId && feed.channel_id) {
    const chanData = await fetchYouTubeApiJson(
      `${YT_API_BASE}/channels?part=contentDetails,snippet&id=${encodeURIComponent(feed.channel_id)}`,
      apiKey,
      http,
      budget,
    );
    const first = (chanData.items as Array<Record<string, unknown>> | undefined)?.[0];
    playlistId = (((first?.contentDetails as Record<string, unknown> | undefined)?.relatedPlaylists as Record<string, unknown> | undefined)?.uploads as string | undefined) ?? null;
    feedAuthor = sanitizeInlineTitle(String((first?.snippet as Record<string, unknown> | undefined)?.title ?? '')) || null;
  }
  if (!playlistId) return { feedAuthor, items: [], nextPageToken: null };

  const videoIds: string[] = [];
  let pageToken: string | undefined = startPageToken ?? undefined;
  let retriedStaleToken = false;
  while (videoIds.length < maxItems) {
    // Request only as many items as remain in maxItems so nextPageToken never skips unconsumed entries on the page.
    const pageSize = Math.min(50, Math.max(1, maxItems - videoIds.length));
    const pageUrl = `${YT_API_BASE}/playlistItems?part=contentDetails&maxResults=${pageSize}&playlistId=${encodeURIComponent(playlistId)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    let pageData: Record<string, unknown>;
    try {
      pageData = await fetchYouTubeApiJson(pageUrl, apiKey, http, budget);
    } catch (err) {
      if (err instanceof InvalidYouTubePageTokenError && pageToken && !retriedStaleToken) {
        retriedStaleToken = true;
        pageToken = undefined;
        continue;
      }
      throw err;
    }
    const list = (pageData.items as Array<Record<string, unknown>> | undefined) ?? [];
    for (const row of list) {
      const vid = (row.contentDetails as Record<string, unknown> | undefined)?.videoId;
      if (typeof vid === 'string' && vid && !videoIds.includes(vid)) {
        videoIds.push(vid);
        if (videoIds.length >= maxItems) break;
      }
    }
    pageToken = typeof pageData.nextPageToken === 'string' && pageData.nextPageToken ? pageData.nextPageToken : undefined;
    if (!pageToken || list.length === 0) break;
  }

  const items: NormalizedWorkItem[] = [];
  for (let i = 0; i < videoIds.length; i += 50) {
    const chunk = videoIds.slice(i, i + 50);
    const vData = await fetchYouTubeApiJson(
      `${YT_API_BASE}/videos?part=snippet,contentDetails,status&id=${chunk.map(encodeURIComponent).join(',')}`,
      apiKey,
      http,
      budget,
    );
    for (const raw of (vData.items as Array<Record<string, unknown>> | undefined) ?? []) {
      const status = raw.status as Record<string, unknown> | undefined;
      if (status?.privacyStatus !== 'public') continue;
      const vid = String(raw.id ?? '');
      const snippet = (raw.snippet ?? {}) as Record<string, unknown>;
      const contentDetails = (raw.contentDetails ?? {}) as Record<string, unknown>;
      const channelTitle = sanitizeInlineTitle(String(snippet.channelTitle ?? '')) || feedAuthor;
      if (!feedAuthor && channelTitle) feedAuthor = channelTitle;
      const pub = typeof snippet.publishedAt === 'string' ? snippet.publishedAt.slice(0, 10) : null;
      const workKey = `yt:${vid}`;
      items.push({
        work_key: workKey,
        display_url: `https://www.youtube.com/watch?v=${vid}`,
        title: sanitizeInlineTitle(String(snippet.title ?? '')) || `yt:${vid}`,
        published_at: pub && /^\d{4}-\d{2}-\d{2}$/.test(pub) ? pub : null,
        subtype: feed.subtype,
        description: sanitizeExternalText(String(snippet.description ?? '')),
        source_channel: channelTitle,
        duration: parseIsoDuration(typeof contentDetails.duration === 'string' ? contentDetails.duration : undefined),
        author_name: channelTitle,
        tags: Array.isArray(snippet.tags) ? snippet.tags.map((t) => sanitizeInlineTitle(String(t))).filter(Boolean) : [],
        youtube_video_id: vid,
        public_verified: true,
        feed_id: feed.feed_id,
      });
    }
  }
  return { feedAuthor, items, nextPageToken: pageToken ?? null };
}

/**
 * Positive public-listing verification for one-off YouTube URLs (Plan §3.2 #2):
 * NEVER treats HTTP 200 oEmbed reachability as proof of public listing.
 */
export async function verifyAndFetchYouTubeItem(
  videoId: string,
  opts: {
    apiKey: YouTubeApiKeyInfo | null;
    knownPublicVideoIds?: ReadonlySet<string>;
    confirmPublic?: boolean;
    sourceId?: string;
    http?: HttpFetchFn;
    budget?: RunBudget;
    signal?: AbortSignal;
  },
): Promise<NormalizedWorkItem> {
  const displayUrl = `https://www.youtube.com/watch?v=${videoId}`;
  if (opts.apiKey) {
    const vData = await fetchYouTubeApiJson(
      `${YT_API_BASE}/videos?part=snippet,contentDetails,status&id=${encodeURIComponent(videoId)}`,
      opts.apiKey,
      opts.http,
      opts.budget,
      opts.signal,
    );
    const first = (vData.items as Array<Record<string, unknown>> | undefined)?.[0];
    const status = first?.status as Record<string, unknown> | undefined;
    if (!first || status?.privacyStatus !== 'public') {
      throw worksPublicStatusUnverified(`yt:${videoId}`, opts.sourceId);
    }
    const snippet = (first.snippet ?? {}) as Record<string, unknown>;
    const contentDetails = (first.contentDetails ?? {}) as Record<string, unknown>;
    const pub = typeof snippet.publishedAt === 'string' ? snippet.publishedAt.slice(0, 10) : null;
    const workKey = `yt:${videoId}`;
    return {
      work_key: workKey,
      display_url: displayUrl,
      title: sanitizeInlineTitle(String(snippet.title ?? '')) || `yt:${videoId}`,
      published_at: pub && /^\d{4}-\d{2}-\d{2}$/.test(pub) ? pub : null,
      subtype: 'video',
      description: sanitizeExternalText(String(snippet.description ?? '')),
      source_channel: sanitizeInlineTitle(String(snippet.channelTitle ?? '')) || null,
      duration: parseIsoDuration(typeof contentDetails.duration === 'string' ? contentDetails.duration : undefined),
      author_name: sanitizeInlineTitle(String(snippet.channelTitle ?? '')) || null,
      tags: Array.isArray(snippet.tags) ? snippet.tags.map((t) => sanitizeInlineTitle(String(t))).filter(Boolean) : [],
      youtube_video_id: videoId,
      public_verified: true,
    };
  }

  const res = await guardedFetch(displayUrl, { maxBytes: PW_MAX_FEED_BYTES, signal: opts.signal }, opts.http, opts.budget);
  if (!res.ok) {
    throw worksPublicStatusUnverified(`yt:${videoId}`, opts.sourceId);
  }
  const html = res.body.toString('utf8');
  const signals = inspectYouTubeWatchHtml(html);
  // Private or unplayable videos are never accepted, even with --confirm-public.
  if (signals.isPrivate === true || !signals.playable) {
    throw worksPublicStatusUnverified(`yt:${videoId}`, opts.sourceId);
  }
  const knownPublic = opts.knownPublicVideoIds?.has(videoId) === true;
  // Explicit isUnlisted === true defeats cached knownPublic (catching public->unlisted flips on worksRefresh),
  // while single-item --confirm-public on works add remains the narrow per-item operator override.
  const positivelyPublic = (signals.isUnlisted === false && signals.isPrivate === false && signals.playable)
    || (knownPublic && signals.isUnlisted !== true && signals.playable);
  if (!positivelyPublic && !opts.confirmPublic) {
    throw worksPublicStatusUnverified(`yt:${videoId}`, opts.sourceId);
  }
  let transcriptText: string | null = null;
  if (signals.captionUrl) {
    transcriptText = await fetchBestEffortCaptionText(signals.captionUrl, opts.http, opts.budget);
  }
  const workKey = `yt:${videoId}`;
  return {
    work_key: workKey,
    display_url: displayUrl,
    title: signals.title || `yt:${videoId}`,
    published_at: signals.publishedAt,
    subtype: 'video',
    description: signals.description,
    transcript_text: transcriptText,
    source_channel: signals.channelTitle,
    author_name: signals.channelTitle,
    youtube_video_id: videoId,
    public_verified: positivelyPublic || opts.confirmPublic === true,
  };
}

export interface WatchPageSignals {
  isUnlisted: boolean | null;
  isPrivate: boolean | null;
  playable: boolean;
  title: string | null;
  description: string;
  publishedAt: string | null;
  channelTitle: string | null;
  captionUrl: string | null;
}

export function inspectYouTubeWatchHtml(html: string): WatchPageSignals {
  const unlistedMatch = /"isUnlisted"\s*:\s*(true|false)/i.exec(html);
  const privateMatch = /"isPrivate"\s*:\s*(true|false)/i.exec(html);
  const playStatus = /"playabilityStatus"\s*:\s*\{[^}]*"status"\s*:\s*"([^"]+)"/i.exec(html)?.[1] ?? '';
  const metaUnlisted = /<meta[^>]+name="robots"[^>]+content="[^"]*noindex/i.test(html);
  const isUnlisted = metaUnlisted ? true : unlistedMatch ? unlistedMatch[1]!.toLowerCase() === 'true' : null;
  const isPrivate = privateMatch ? privateMatch[1]!.toLowerCase() === 'true' : null;
  const playable = playStatus.toUpperCase() === 'OK' || (unlistedMatch !== null && !/LOGIN_REQUIRED|ERROR|UNPLAYABLE/i.test(playStatus));

  const titleMatch = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html) ?? /<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i.exec(html) ?? /<title>([^<]+)<\/title>/i.exec(html);
  const rawTitle = titleMatch?.[1] ? unescapeJsonString(titleMatch[1]).replace(/\s*-\s*YouTube$/i, '') : null;
  const descMatch = /"shortDescription"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html) ?? /<meta[^>]+property="og:description"[^>]+content="([^"]+)"/i.exec(html);
  const rawDesc = descMatch?.[1] ? unescapeJsonString(descMatch[1]) : '';
  const dateMatch = /"publishDate"\s*:\s*"(\d{4}-\d{2}-\d{2})/.exec(html) ?? /itemprop="datePublished"[^>]+content="(\d{4}-\d{2}-\d{2})/i.exec(html);
  const chanMatch = /"author"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html) ?? /"ownerChannelName"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html);
  const captionMatch = /"captionTracks"\s*:\s*\[\s*\{[^}]*"baseUrl"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(html);
  let captionUrl: string | null = null;
  if (captionMatch?.[1]) {
    const candidate = unescapeJsonString(captionMatch[1]);
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && /(^|\.)youtube\.com$/i.test(parsed.hostname)) {
        captionUrl = parsed.toString();
      }
    } catch {
      captionUrl = null;
    }
  }
  return {
    isUnlisted,
    isPrivate,
    playable,
    title: rawTitle ? sanitizeInlineTitle(rawTitle) : null,
    description: sanitizeExternalText(rawDesc),
    publishedAt: dateMatch?.[1] ?? null,
    channelTitle: chanMatch?.[1] ? sanitizeInlineTitle(unescapeJsonString(chanMatch[1])) : null,
    captionUrl,
  };
}

function unescapeJsonString(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s;
  }
}

/** Best-effort public captions / Podcasting 2.0 transcript fetch (2 MB cap). */
export async function fetchBestEffortCaptionText(
  captionUrl: string,
  http?: HttpFetchFn,
  budget?: RunBudget,
): Promise<string | null> {
  try {
    const parsed = new URL(captionUrl);
    const isYouTubeTimedText = parsed.protocol === 'https:' && /(^|\.)youtube\.com$/i.test(parsed.hostname) && parsed.pathname.includes('timedtext');
    if (!isYouTubeTimedText) assertSafePublicUrl(captionUrl);
    const res = await guardedFetch(captionUrl, { maxBytes: PW_MAX_CAPTION_BYTES }, http, budget);
    if (!res.ok) return null;
    const text = parseCaptionsToText(res.body.toString('utf8'), res.headers.get('content-type') ?? '');
    return text || null;
  } catch (err) {
    if (err instanceof ConnectorRunLimitError || (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') throw err;
    if ((err as { code?: string })?.code === 'works_private_feed_rejected') throw err;
    if ((err as { code?: string })?.code === 'connector_response_too_large') throw err;
    return null;
  }
}

/** Best-effort captions for a YouTube video already verified public (from RSS or API). */
export async function fetchYouTubePublicCaptions(
  videoId: string,
  http?: HttpFetchFn,
  budget?: RunBudget,
): Promise<string | null> {
  try {
    const res = await guardedFetch(`https://www.youtube.com/watch?v=${videoId}`, { maxBytes: PW_MAX_FEED_BYTES }, http, budget);
    if (!res.ok) return null;
    const signals = inspectYouTubeWatchHtml(res.body.toString('utf8'));
    if (!signals.captionUrl) return null;
    return await fetchBestEffortCaptionText(signals.captionUrl, http, budget);
  } catch (err) {
    if (err instanceof ConnectorRunLimitError || (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') throw err;
    if ((err as { code?: string })?.code === 'connector_response_too_large') throw err;
    return null;
  }
}

/** Fetch snapshot metadata for a non-YouTube public URL (article/podcast episode page). */
export async function fetchPublicUrlSnapshot(
  rawUrl: string,
  opts: { subtype?: NormalizedWorkItem['subtype']; http?: HttpFetchFn; budget?: RunBudget; signal?: AbortSignal },
): Promise<NormalizedWorkItem> {
  const displayUrl = normalizePublicDisplayUrl(rawUrl);
  const ytId = extractYouTubeVideoId(displayUrl);
  const res = await guardedFetch(displayUrl, { maxBytes: PW_MAX_FEED_BYTES, signal: opts.signal }, opts.http, opts.budget);
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after') ?? '');
    throw worksRateLimited(safeHostOf(displayUrl), Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
  }
  if (res.status === 404 || res.status === 410) {
    throw opError(
      'not_found',
      `Public page at ${safeHostOf(displayUrl)} returned HTTP ${res.status}.`,
      'Verify the public URL is live and reachable, then retry.',
    );
  }
  if (!res.ok) {
    throw new Error(`Public page fetch from ${safeHostOf(displayUrl)} failed with HTTP ${res.status}`);
  }
  const html = res.body.toString('utf8');
  const titleMatch = /<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i.exec(html) ?? /<title[^>]*>([^<]+)<\/title>/i.exec(html);
  const descMatch = /<meta[^>]+(?:property="og:description"|name="description")[^>]+content="([^"]+)"/i.exec(html);
  const dateMatch = /<meta[^>]+(?:property="article:published_time"|name="date")[^>]+content="(\d{4}-\d{2}-\d{2})/i.exec(html);
  const workKey = computeWorkKey({ youtubeVideoId: ytId, displayUrl });
  const title = titleMatch?.[1] ? sanitizeInlineTitle(titleMatch[1]) : safeHostOf(displayUrl);
  const description = descMatch?.[1] ? sanitizeExternalText(descMatch[1]) : '';
  const bodyMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  const bodyText = bodyMatch?.[1] ? sanitizeExternalText(bodyMatch[1]) : undefined;
  return {
    work_key: workKey,
    display_url: displayUrl,
    title,
    published_at: dateMatch?.[1] ?? null,
    subtype: opts.subtype ?? 'article',
    description,
    ...(bodyText ? { body_text: bodyText } : {}),
    source_channel: safeHostOf(displayUrl),
    public_verified: true,
  };
}
