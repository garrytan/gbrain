import { SYNC_INTERVAL_MIN_FLOOR } from '../meetings/types.ts';
import {
  PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN,
  isPublishedWorkOwnership,
  isPublishedWorkRole,
  isPublishedWorkSubtype,
  type FeedConfig,
  type FeedKind,
  type PublishedWorksSourceConfig,
} from './types.ts';

const FEED_KINDS: readonly FeedKind[] = ['youtube_channel', 'youtube_playlist', 'podcast', 'blog'];

function parseFeedEntry(raw: unknown): FeedConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.feed_id !== 'string' || !r.feed_id) return null;
  if (typeof r.kind !== 'string' || !(FEED_KINDS as readonly string[]).includes(r.kind)) return null;
  if (typeof r.fetch_url !== 'string' || !r.fetch_url) return null;
  if (typeof r.display_url !== 'string' || !r.display_url) return null;
  const ownership = isPublishedWorkOwnership(r.ownership) ? r.ownership : 'solo';
  const role = isPublishedWorkRole(r.role) ? r.role : 'author';
  const subtype = isPublishedWorkSubtype(r.subtype) ? r.subtype : (r.kind === 'podcast' ? 'podcast' : r.kind === 'blog' ? 'article' : 'video');
  return {
    feed_id: r.feed_id,
    kind: r.kind as FeedKind,
    fetch_url: r.fetch_url,
    display_url: r.display_url,
    ...(typeof r.channel_id === 'string' && r.channel_id ? { channel_id: r.channel_id } : {}),
    ...(typeof r.playlist_id === 'string' && r.playlist_id ? { playlist_id: r.playlist_id } : {}),
    ownership,
    role,
    subtype,
    ...(typeof r.match_host === 'string' && r.match_host ? { match_host: r.match_host } : {}),
    ...(r.confirm_owner === true ? { confirm_owner: true } : {}),
    added_at: typeof r.added_at === 'string' && r.added_at ? r.added_at : new Date(0).toISOString(),
  };
}

export function parsePublishedWorksSourceConfig(
  raw: Record<string, unknown>,
  fallbackDir = '',
): PublishedWorksSourceConfig {
  const record = raw.pw_record === 'git' ? 'git' : 'database';
  const dir = record === 'git'
    ? (typeof raw.pw_dir === 'string' && raw.pw_dir.trim() ? raw.pw_dir.trim() : fallbackDir || null)
    : null;
  const ownerSlug = typeof raw.pw_owner_slug === 'string' && raw.pw_owner_slug.trim() ? raw.pw_owner_slug.trim() : null;
  const tokenEnv = typeof raw.pw_token_env === 'string' && raw.pw_token_env.trim() ? raw.pw_token_env.trim() : null;
  const linkSources = Array.isArray(raw.pw_link_sources)
    ? raw.pw_link_sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : null;
  const rawInterval = typeof raw.sync_interval_min === 'number' ? raw.sync_interval_min : Number(raw.sync_interval_min);
  const syncIntervalMin = Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.max(SYNC_INTERVAL_MIN_FLOOR, Math.floor(rawInterval))
    : PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN;
  const feeds = Array.isArray(raw.pw_feeds)
    ? raw.pw_feeds.map(parseFeedEntry).filter((f): f is FeedConfig => f !== null)
    : [];
  return {
    record,
    dir,
    ownerSlug,
    tokenEnv,
    linkSources: linkSources && linkSources.length > 0 ? linkSources : null,
    syncIntervalMin,
    feeds,
  };
}
