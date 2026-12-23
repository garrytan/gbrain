/**
 * A purged thread, chat or channel day stays away when a new message arrives, so that message is not saved either.
 * page_purges counts those messages, never what they say or whose they are, and the sync, the conversation archive and
 * `gbrain doctor` report the count, so nobody loses new messages without knowing.
 */
import type { BrainEngine } from '../engine.ts';
import { pageItemKeys, pageMessages, slugItemKeys } from '../facts/page-items.ts';

/** What a refused page or chat says about its messages: how many it has, or how many are new, or when each was sent. */
export interface RefusedMessages { total?: number; unsaved?: number; times?: string[]; /** The refused content is what was purged. */ same?: boolean }

/** Counts the messages a purge just kept out. An item without messages (a contact, an event) counts nothing, and neither does one refused again with nothing new. */
export async function noteUnsavedMessages(engine: BrainEngine, sourceIds: string[], item: { slug?: string; frontmatter: Record<string, unknown> }, refused: RefusedMessages = {}): Promise<void> {
  const total = refused.total ?? pageMessages(item.frontmatter);
  const keys = pageItemKeys(item.frontmatter);
  if (total === null || !keys.length) return;
  // `fresh` is NULL for a purge from before the messages were counted, when the item changed: some may be new, and nothing says how many.
  await engine.executeRaw(`WITH seen AS (
      SELECT source_id, content_hash, COALESCE($5::int, $3::int - item_messages,
        CASE WHEN $6::boolean THEN 0 WHEN $4::text::jsonb IS NOT NULL THEN (SELECT count(*)::int FROM jsonb_array_elements_text($4::text::jsonb) t WHERE t::timestamptz > purged_at) END) AS fresh
      FROM page_purges WHERE source_id = ANY($1::text[]) AND item_keys && $2::text[])
    UPDATE page_purges p SET item_messages = COALESCE(p.item_messages, $3::int), unsaved_messages = GREATEST(p.unsaved_messages, COALESCE(seen.fresh, 0)),
      unsaved_at = CASE WHEN seen.fresh IS NULL OR seen.fresh > p.unsaved_messages THEN now() ELSE p.unsaved_at END
    FROM seen WHERE p.source_id = seen.source_id AND p.content_hash = seen.content_hash AND (p.item_messages IS NULL OR seen.fresh > p.unsaved_messages)`,
  [sourceIds, [...keys, ...(item.slug ? slugItemKeys(item.slug) : [])], total, refused.times ? JSON.stringify(refused.times.filter(Boolean)) : null, refused.unsaved ?? null, !!refused.same]);
}

/** New messages that purges kept out: `conversations` have `messages` of them, and `uncounted` more changed after a purge from before gbrain counted. */
export interface UnsavedMessages { messages: number; conversations: number; uncounted: number; /** Days since the newest one, null without any. */ days: number | null }

export async function readUnsavedMessages(engine: BrainEngine, sourceIds?: string[]): Promise<UnsavedMessages> {
  if (engine.capabilities?.has('raw_sql') === false) return { messages: 0, conversations: 0, uncounted: 0, days: null };
  // The pages of one conversation share its item; only its newest purge counts.
  const [row] = await engine.executeRaw<Record<keyof UnsavedMessages, number | null>>(`SELECT COALESCE(sum(unsaved_messages), 0)::int AS messages, count(*) FILTER (WHERE unsaved_messages > 0)::int AS conversations,
      count(*) FILTER (WHERE unsaved_messages = 0)::int AS uncounted, floor(extract(epoch FROM now() - max(unsaved_at)) / 86400)::int AS days
    FROM (SELECT DISTINCT ON (source_id, item_keys) unsaved_messages, unsaved_at FROM page_purges WHERE $1::text[] IS NULL OR source_id = ANY($1::text[])
      ORDER BY source_id, item_keys, purged_at DESC, unsaved_messages DESC) newest WHERE unsaved_at IS NOT NULL`, [sourceIds ?? null]);
  return { messages: row?.messages ?? 0, conversations: row?.conversations ?? 0, uncounted: row?.uncounted ?? 0, days: row?.days ?? null };
}

export const UNPURGE_HINT = 'To let one back in: gbrain pages purges list shows them, then gbrain pages unpurge <slug> (for a chat in the conversation archive, gbrain transcripts archive allow <slug>).';

export function unsavedMessagesText(found: UnsavedMessages, since?: UnsavedMessages): string | null {
  const messages = found.messages - (since?.messages ?? 0), uncounted = found.uncounted - (since?.uncounted ?? 0);
  const counted = messages > 0 ? `${messages} new message(s) were not saved because you purged their conversation${since ? '' : ` (${found.conversations} conversation(s))`}` : '';
  const changed = uncounted > 0 ? `${uncounted} conversation(s) you purged with an earlier version changed and were not saved; how many of their messages are new is not known` : '';
  return counted || changed ? [counted, changed].filter(Boolean).join('. ') : null;
}
