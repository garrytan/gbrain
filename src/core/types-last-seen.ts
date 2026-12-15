import type { PageReadScope } from './types.ts';

/** chronicle_last_seen read options; shared by the engines' getLastSeen signature (types.ts re-exports both types). */
export interface LastSeenOpts extends PageReadScope {
  asof?: string;
  /** As ChronicleTimelineOpts.hideSourceMentions: a hidden source mention never consumes the newest-row selection. */
  hideSourceMentions?: 'read' | 'access';
  /** As TimelineOpts.sourceMentionFloor. */
  sourceMentionFloor?: import('./trust/tier.ts').TrustTier;
}

export interface LastSeenResult {
  entity_slug: string;
  /** Most recent timeline date the entity appears in (own page or an event's who). NULL if never. */
  last_date: string | null;
  /** The most recent event page slug involving the entity, if the last hit was an event. */
  last_event_slug: string | null;
  /** Whole days between last_date and `asof` (default today). NULL when last_date is NULL. */
  days_ago: number | null;
}
