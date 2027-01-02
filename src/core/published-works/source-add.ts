import type { BrainEngine } from '../engine.ts';
import type { MeetingsRecordChoice } from '../meetings/source-add.ts';
import { SYNC_INTERVAL_MIN_FLOOR } from '../meetings/types.ts';
import {
  PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN,
  PUBLISHED_WORKS_KIND,
  PW_MAX_FEED_BYTES,
  type FeedConfig,
  type HttpFetchFn,
  type PublishedWorkOwnership,
  type PublishedWorkRole,
  type PublishedWorkSubtype,
} from './types.ts';
import {
  assertSafePublicUrl,
  guardedFetch,
  resolveBlogFeed,
  resolvePodcastFeed,
  resolveYouTubeChannel,
  resolveYouTubePlaylist,
} from './url-resolve.ts';
import { decodeResponseText } from './decode-text.ts';
import { parseFeedXml } from './feed-parse.ts';
import { ownFeedAuthorMatches, publicLinkableSources, validateOwnerSlug } from './linker.ts';
import { feedAuthorMismatch, worksAmbiguousFeedFlags, worksOwnerSlugInvalid } from './errors.ts';
import { isValidSourceId } from '../source-id.ts';
import { opError } from '../ops/contract.ts';

export interface AddSourcePublishedWorksOpts {
  ownerSlug?: string;
  tokenEnv?: string;
  linkSources?: string[];
  record: 'auto' | 'git' | 'database';
  dir?: string;
  syncIntervalMin?: number;
  youtubeChannel?: string;
  youtubePlaylist?: string;
  podcastFeed?: string;
  blogFeed?: string;
  ownership?: PublishedWorkOwnership;
  role?: PublishedWorkRole;
  matchHost?: string;
  subtype?: PublishedWorkSubtype;
  confirmOwner?: boolean;
  feeds?: FeedConfig[];
}

export function countInitialFeedFlags(opts: Pick<AddSourcePublishedWorksOpts, 'youtubeChannel' | 'youtubePlaylist' | 'podcastFeed' | 'blogFeed'>): number {
  return [opts.youtubeChannel, opts.youtubePlaylist, opts.podcastFeed, opts.blogFeed].filter(Boolean).length;
}

export function assertUnambiguousFeedFlags(sourceId: string, opts: AddSourcePublishedWorksOpts): void {
  const count = countInitialFeedFlags(opts);
  if (count > 1 && (opts.ownership !== undefined || opts.role !== undefined || opts.matchHost !== undefined || opts.subtype !== undefined || opts.confirmOwner)) {
    throw worksAmbiguousFeedFlags(sourceId);
  }
}

/**
 * Client-safe feed resolution and secret-URL / flag-ambiguity validation (needs no DB handle).
 * Runs before resident-owner delegation and is idempotent when `opts.feeds` is already populated.
 */
export async function resolvePublishedWorksFeedsClient(
  sourceId: string,
  opts: AddSourcePublishedWorksOpts,
  deps: { http?: HttpFetchFn; now?: () => number } = {},
): Promise<FeedConfig[]> {
  assertUnambiguousFeedFlags(sourceId, opts);
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  const ownership: PublishedWorkOwnership = opts.ownership ?? 'solo';

  const feeds: FeedConfig[] = [...(opts.feeds ?? [])];
  for (const existing of feeds) {
    assertSafePublicUrl(existing.fetch_url, existing.feed_id);
    assertSafePublicUrl(existing.display_url, existing.feed_id);
  }
  if (feeds.length > 0) return feeds;

  if (opts.youtubeChannel) {
    const resolved = await resolveYouTubeChannel(opts.youtubeChannel, deps.http);
    feeds.push({
      ...resolved,
      ownership,
      role: opts.role ?? 'host',
      subtype: opts.subtype ?? 'video',
      ...(opts.matchHost ? { match_host: opts.matchHost } : {}),
      ...(opts.confirmOwner ? { confirm_owner: true } : {}),
      added_at: nowIso,
    });
  }
  if (opts.youtubePlaylist) {
    const resolved = resolveYouTubePlaylist(opts.youtubePlaylist);
    feeds.push({
      ...resolved,
      ownership,
      role: opts.role ?? 'host',
      subtype: opts.subtype ?? 'video',
      ...(opts.matchHost ? { match_host: opts.matchHost } : {}),
      ...(opts.confirmOwner ? { confirm_owner: true } : {}),
      added_at: nowIso,
    });
  }
  if (opts.podcastFeed) {
    const resolved = await resolvePodcastFeed(opts.podcastFeed, deps.http);
    feeds.push({
      ...resolved,
      ownership,
      role: opts.role ?? 'host',
      subtype: opts.subtype ?? 'podcast',
      ...(opts.matchHost ? { match_host: opts.matchHost } : {}),
      ...(opts.confirmOwner ? { confirm_owner: true } : {}),
      added_at: nowIso,
    });
  }
  if (opts.blogFeed) {
    const resolved = await resolveBlogFeed(opts.blogFeed, deps.http);
    feeds.push({
      ...resolved,
      ownership,
      role: opts.role ?? 'author',
      subtype: opts.subtype ?? 'article',
      ...(opts.matchHost ? { match_host: opts.matchHost } : {}),
      ...(opts.confirmOwner ? { confirm_owner: true } : {}),
      added_at: nowIso,
    });
  }
  return feeds;
}

export interface PreflightFeedResult {
  feeds: FeedConfig[];
  dryRunItems: Array<{ feed_id: string; display_url: string; item_count: number; feed_author: string | null }>;
}

/**
 * Resolve & validate initial feeds, owner slug, link sources, secret-locator rejection, and
 * solo feed author match BEFORE persisting any sources row.
 */
export async function preflightPublishedWorksAdd(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  sourceId: string,
  opts: AddSourcePublishedWorksOpts,
  deps: { http?: HttpFetchFn; dryRun?: boolean; now?: () => number } = {},
): Promise<PreflightFeedResult> {
  assertUnambiguousFeedFlags(sourceId, opts);
  if (opts.linkSources && opts.linkSources.length > 0) {
    for (const s of opts.linkSources) {
      if (!isValidSourceId(s)) {
        throw opError('invalid_params', `Invalid source id "${s}" in --link-sources.`, 'Pass comma-separated registered public source ids.');
      }
    }
    const allowed = await publicLinkableSources(engine, opts.linkSources);
    for (const s of opts.linkSources) {
      if (!allowed.has(s)) {
        throw worksOwnerSlugInvalid(`${s}:*`, 'restricted_source');
      }
    }
  }
  const owner = opts.ownerSlug ? await validateOwnerSlug(engine, opts.ownerSlug, opts.linkSources) : null;
  const feeds = await resolvePublishedWorksFeedsClient(sourceId, opts, deps);

  const dryRunItems: PreflightFeedResult['dryRunItems'] = [];
  if (deps.dryRun && feeds.length > 0) {
    for (const feed of feeds) {
      const res = await guardedFetch(feed.fetch_url, { maxBytes: PW_MAX_FEED_BYTES }, deps.http);
      const parsed = parseFeedXml(decodeResponseText(res), res.headers.get('content-type') ?? '', feed);
      if (feed.ownership === 'solo' && !feed.confirm_owner && owner && parsed.feedAuthor && !ownFeedAuthorMatches(parsed.feedAuthor, owner)) {
        throw feedAuthorMismatch(feed.feed_id, parsed.feedAuthor, owner.title, sourceId);
      }
      dryRunItems.push({ feed_id: feed.feed_id, display_url: feed.display_url, item_count: parsed.items.length, feed_author: parsed.feedAuthor });
    }
  }
  return { feeds, dryRunItems };
}

/** Build the `sources.config` stored for a published-works source (federated: true, extract_atoms: false by default). */
export function publishedWorksSourceConfig(
  opts: AddSourcePublishedWorksOpts,
  choice: MeetingsRecordChoice,
  federated: boolean | null | undefined,
  managed = false,
): Record<string, unknown> {
  const interval = opts.syncIntervalMin !== undefined
    ? Math.max(SYNC_INTERVAL_MIN_FLOOR, opts.syncIntervalMin)
    : PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN;
  return {
    kind: PUBLISHED_WORKS_KIND,
    pw_record: choice.record,
    ...(choice.dir ? { pw_dir: choice.dir } : {}),
    ...(opts.ownerSlug ? { pw_owner_slug: opts.ownerSlug } : {}),
    ...(opts.tokenEnv ? { pw_token_env: opts.tokenEnv } : {}),
    ...(opts.linkSources && opts.linkSources.length > 0 ? { pw_link_sources: opts.linkSources } : {}),
    pw_feeds: opts.feeds ?? [],
    sync_interval_min: interval,
    extract_atoms: false,
    federated: federated ?? true,
    ...(managed && choice.record === 'git' ? { canonical: 'git' } : {}),
  };
}
