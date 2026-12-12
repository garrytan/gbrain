/**
 * Timeline reads by date: the Life Chronicle reads (BrainEngine getTimelineForDate, getSince, getOnThisDay,
 * getLastSeen) and the event projection write (upsertEventProjection).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served. Row decoders and other helpers stay
 * unexported.
 */
import { finalizeLastSeen } from '../../chronicle/last-seen.ts';
import type { ChronicleTimelineOpts, ChronicleTimelineRow, LastSeenOpts, LastSeenResult } from '../../types.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { storeSourceMentionPolicy } from './private-provenance.ts';

// The chronicle reads never read these PageReadScope keys on PGLite either. `excludePrivate` is not here: the SQL
// engines apply a privacy filter for it, so it refuses.
const UNREAD_SCOPE = ['requireSafeChunks', 'minTrust', 'suppressFlagged'] as const;
// getTimelineForDate ignores `kind` and getSince ignores `week` on PGLite; the store ignores them the same way.
const CHRONICLE = ['week', 'kind', 'limit', 'sourceId', 'sourceIds', 'hideSourceMentions', 'sourceMentionFloor'] as const;

async function chronicleOptions(brain: StoreBrain, member: string, opts: ChronicleTimelineOpts | undefined): Promise<Record<string, unknown>> {
  const options = takeOptions(member, opts, CHRONICLE, UNREAD_SCOPE);
  return {
    ...options,
    ...(opts?.hideSourceMentions ? { hideSourceMentions: await storeSourceMentionPolicy(brain, member, opts.hideSourceMentions) } : {}),
  };
}

export const getTimelineForDate: StoreMember<[date: string, opts?: ChronicleTimelineOpts], ChronicleTimelineRow[]> = async (brain, date, opts) => {
  const options = await chronicleOptions(brain, 'getTimelineForDate', opts);
  return storeCall({ member: 'getTimelineForDate' }, () => brain.getTimelineForDate(date, options));
};

export const getSince: StoreMember<[date: string, opts?: ChronicleTimelineOpts], ChronicleTimelineRow[]> = async (brain, date, opts) => {
  const options = await chronicleOptions(brain, 'getSince', opts);
  return storeCall({ member: 'getSince' }, () => brain.getSince(date, options));
};

export const getOnThisDay: StoreMember<[opts?: ChronicleTimelineOpts & { date?: string; limit?: number }], ChronicleTimelineRow[]> = async (brain, opts) => {
  // PGLite's getOnThisDay reads neither `week` nor `kind`; the store ignores them the same way.
  const options = takeOptions('getOnThisDay', opts, ['date', 'limit', 'sourceId', 'sourceIds', 'hideSourceMentions', 'sourceMentionFloor'], [...UNREAD_SCOPE, 'week', 'kind']);
  if (opts?.hideSourceMentions) options.hideSourceMentions = await storeSourceMentionPolicy(brain, 'getOnThisDay', opts.hideSourceMentions);
  return storeCall({ member: 'getOnThisDay' }, () => brain.getOnThisDay(options));
};

export const getLastSeen: StoreMember<[entitySlug: string, opts?: LastSeenOpts], LastSeenResult> = async (brain, entitySlug, opts) => {
  const options = takeOptions('getLastSeen', opts, ['asof', 'sourceId', 'sourceIds', 'hideSourceMentions', 'sourceMentionFloor'], UNREAD_SCOPE);
  if (opts?.hideSourceMentions) options.hideSourceMentions = await storeSourceMentionPolicy(brain, 'getLastSeen', opts.hideSourceMentions);
  const row: { last_date: string | null; last_event_slug: string | null } =
    await storeCall({ member: 'getLastSeen', slug: entitySlug }, () => brain.getLastSeen(entitySlug, options));
  // The day count is the shared finalizer both SQL engines use.
  return finalizeLastSeen(entitySlug, row.last_date, row.last_event_slug, opts?.asof);
};

type EventProjection = { depthSlug: string; eventSlug: string; date: string; summary: string; detail?: string; sourceId?: string };

export const upsertEventProjection: StoreMember<[opts: EventProjection], { projected: boolean }> = (brain, opts) => {
  const options = takeOptions('upsertEventProjection', opts, ['depthSlug', 'eventSlug', 'date', 'summary', 'detail', 'sourceId']);
  return storeCall({ member: 'upsertEventProjection' }, () => brain.upsertEventProjection(options));
};
