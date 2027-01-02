import type { ItemHoldsState } from '../connectors/item-holds.ts';
import type { GuardedHttpResponse } from '../ssrf-validate.ts';

export const PUBLISHED_WORKS_KIND = 'published-works' as const;
export const PUBLISHED_WORKS_DEFAULT_SYNC_INTERVAL_MIN = 360;
export const PUBLISHED_WORKS_IMPORT_OP = 'published-works-import' as const;

export const PW_DEFAULT_WALL_CLOCK_MS = 10 * 60 * 1000;
export const PW_DEFAULT_MAX_ITEMS = 200;
export const PW_DEFAULT_MAX_HTTP_REQUESTS = 400;
export const PW_DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const PW_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const PW_MAX_FEED_BYTES = 5 * 1024 * 1024;
export const PW_MAX_CAPTION_BYTES = 2 * 1024 * 1024;
/** Saved videos without captions that one run asks for them again. */
export const PW_MAX_CAPTION_REPEATS = 10;
export const PW_CHECKPOINT_BATCH_SIZE = 25;

export type PublishedWorkSubtype = 'video' | 'podcast' | 'article' | 'essay' | 'blog' | 'talk';
export const PUBLISHED_WORK_SUBTYPES: readonly PublishedWorkSubtype[] = ['video', 'podcast', 'article', 'essay', 'blog', 'talk'];

export type PublishedWorkRole = 'author' | 'host' | 'guest';
export const PUBLISHED_WORK_ROLES: readonly PublishedWorkRole[] = ['author', 'host', 'guest'];

export type PublishedWorkOwnership = 'solo' | 'shared' | 'third_party';
export const PUBLISHED_WORK_OWNERSHIPS: readonly PublishedWorkOwnership[] = ['solo', 'shared', 'third_party'];

export type PublishedWorkOrigin = 'first_party' | 'third_party';
export type FeedKind = 'youtube_channel' | 'youtube_playlist' | 'podcast' | 'blog';
export type TranscriptStatus = 'available' | 'owner_attached' | 'unavailable';
export type WorkStage = 'committed' | 'imported' | 'links_reconciled';
export type OnExistingPolicy = 'skip' | 'alias';

export interface FeedConfig {
  feed_id: string;
  kind: FeedKind;
  fetch_url: string;
  display_url: string;
  channel_id?: string;
  playlist_id?: string;
  ownership: PublishedWorkOwnership;
  role: PublishedWorkRole;
  subtype: PublishedWorkSubtype;
  match_host?: string;
  confirm_owner?: boolean;
  added_at: string;
}

export interface PublishedWorksSourceConfig {
  record: 'git' | 'database';
  dir: string | null;
  ownerSlug: string | null;
  tokenEnv: string | null;
  linkSources: string[] | null;
  syncIntervalMin: number;
  feeds: FeedConfig[];
}

export interface FeedCursor {
  feed_id: string;
  last_synced_at: string | null;
  last_published_at: string | null;
  last_item_count: number;
  next_page_token?: string | null;
  feed_title?: string | null;
  feed_author?: string | null;
  last_error_code?: string | null;
  last_error_message?: string | null;
}

export interface WorkRecord {
  work_key: string;
  /** #13604: the key by the feed item's own id, so that a work stored by its link is known again when other items have that link. */
  own_key?: string;
  /** Other items of its feed have this link too, or it is the show's home page: the page behind it is not this work. */
  shares_link?: true;
  slug: string;
  rel_path: string;
  display_url: string;
  title: string;
  published_at: string | null;
  subtype: PublishedWorkSubtype;
  origin: PublishedWorkOrigin;
  owner_role: PublishedWorkRole;
  source_channel: string | null;
  memberships: string[];
  transcript_status: TranscriptStatus;
  transcript_sha: string | null;
  stage: WorkStage;
  updated_at: string;
  confirmed_role?: PublishedWorkRole | null;
  snapshot_only?: boolean;
  adopted_from?: { source_id: string; slug: string } | null;
  /** #13360: fingerprint of the text gbrain last left on the page; other words there are somebody's edit. `unknown:` in front: text nobody can place. */
  text_hash?: string;
  /** The fingerprint before the last change, for a write that was accepted and then did not land. */
  prev_text_hash?: string;
  /** Fingerprints of the versions the item brought last, saved or not: an edited page is named once for each new one. */
  offered?: string[];
  /** The next write replaces an edited page (`works refresh --replace-edited` on a work without an address of its own). */
  replace_edited?: true;
  /** Where the saved article text came from: the article's own page, or a feed. */
  article_from?: 'page' | 'feed';
  /** Guests, topics and tags an import row named; a feed does not know them. */
  supplied?: { guests?: string[]; topics?: string[]; tags?: string[] };
  /** How often this video was asked for captions it did not have, and when last. */
  captions?: { asked: number; at: string };
  /** The existing page (`[[source:slug]]`) this work's page is an alias of, when it was published over a URL collision. */
  alias_of?: string;
}

export interface SuppressionRecord {
  work_key: string;
  slug: string;
  removed_at: string;
  reason: string | null;
  work?: WorkRecord;
}

/** Display-safe summary stored in review_candidates (never persists raw provider transcript_url/body). */
export interface ReviewCandidateItemSummary {
  work_key: string;
  display_url: string;
  title: string;
  published_at: string | null;
  subtype: PublishedWorkSubtype;
  description: string;
  source_channel?: string | null;
  duration?: string | null;
  author_name?: string | null;
  guests?: string[];
  tags?: string[];
  youtube_video_id?: string | null;
}

export interface ReviewCandidateRecord {
  work_key: string;
  feed_id: string;
  title: string;
  display_url: string;
  published_at: string | null;
  subtype: PublishedWorkSubtype;
  source_channel?: string | null;
  matched_host: string;
  suggested_role: PublishedWorkRole;
  discovered_at: string;
  item?: ReviewCandidateItemSummary;
}

export interface AdoptionCandidateRecord {
  work_key: string;
  display_url: string;
  title: string;
  existing_source_id: string;
  existing_slug: string;
  detected_at: string;
}

export interface PublishedWorksState {
  version: 1;
  feed_cursors: Record<string, FeedCursor>;
  works: Record<string, WorkRecord>;
  suppressions: Record<string, SuppressionRecord>;
  review_candidates: Record<string, ReviewCandidateRecord>;
  adoption_candidates: Record<string, AdoptionCandidateRecord>;
  last_feed_index?: number;
  item_holds?: ItemHoldsState;
}

export interface StructuredPerson {
  name: string;
  role: 'host' | 'guest' | 'author' | 'other';
}

export interface NormalizedWorkItem {
  work_key: string;
  /** #13604: the key by the item's own id, for a feed item that has a link; `shares_link` when other items have that link too. */
  own_key?: string;
  shares_link?: true;
  display_url: string;
  title: string;
  published_at: string | null;
  subtype: PublishedWorkSubtype;
  description: string;
  body_text?: string;
  transcript_text?: string | null;
  transcript_url?: string | null;
  /** Read when `transcript_url` gives no text. */
  transcript_fallback_url?: string;
  source_channel?: string | null;
  duration?: string | null;
  author_name?: string | null;
  item_author_explicit?: boolean;
  has_explicit_url?: boolean;
  people?: StructuredPerson[];
  guests?: string[];
  topics?: string[];
  tags?: string[];
  youtube_video_id?: string | null;
  public_verified?: boolean;
  feed_id?: string | null;
}

export interface HttpFetchRequest {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export type HttpFetchFn = (req: HttpFetchRequest) => Promise<GuardedHttpResponse>;

export interface RunBudget {
  deadlineAtMs: number;
  maxItems: number;
  maxHttpRequests: number;
  maxTotalBytes: number;
  itemsProcessed: number;
  httpRequests: number;
  totalBytes: number;
}

export interface PublishedWorksSyncDeps {
  http?: HttpFetchFn;
  now?: () => number;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  budget?: Partial<Pick<RunBudget, 'maxItems' | 'maxHttpRequests' | 'maxTotalBytes'> & { wallClockMs: number }>;
  checkpointBatchSize?: number;
}

export function emptyPublishedWorksState(): PublishedWorksState {
  return {
    version: 1,
    feed_cursors: {},
    works: {},
    suppressions: {},
    review_candidates: {},
    adoption_candidates: {},
  };
}

export function normalizePublishedWorksState(raw: Record<string, unknown> | null | undefined): PublishedWorksState {
  const base = emptyPublishedWorksState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    feed_cursors: isRecord(raw.feed_cursors) ? raw.feed_cursors as Record<string, FeedCursor> : {},
    works: isRecord(raw.works) ? raw.works as Record<string, WorkRecord> : {},
    suppressions: isRecord(raw.suppressions) ? raw.suppressions as Record<string, SuppressionRecord> : {},
    review_candidates: isRecord(raw.review_candidates) ? raw.review_candidates as Record<string, ReviewCandidateRecord> : {},
    adoption_candidates: isRecord(raw.adoption_candidates) ? raw.adoption_candidates as Record<string, AdoptionCandidateRecord> : {},
    ...(typeof raw.last_feed_index === 'number' && Number.isInteger(raw.last_feed_index) && raw.last_feed_index >= 0 ? { last_feed_index: raw.last_feed_index } : {}),
    ...(raw.item_holds && isRecord(raw.item_holds) ? { item_holds: raw.item_holds as unknown as ItemHoldsState } : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isPublishedWorkSubtype(value: unknown): value is PublishedWorkSubtype {
  return typeof value === 'string' && (PUBLISHED_WORK_SUBTYPES as readonly string[]).includes(value);
}

export function isPublishedWorkRole(value: unknown): value is PublishedWorkRole {
  return typeof value === 'string' && (PUBLISHED_WORK_ROLES as readonly string[]).includes(value);
}

export function isPublishedWorkOwnership(value: unknown): value is PublishedWorkOwnership {
  return typeof value === 'string' && (PUBLISHED_WORK_OWNERSHIPS as readonly string[]).includes(value);
}
