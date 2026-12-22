/**
 * What a run does with a day by what is already saved for it (archive.ts): the days an adopted old archive folder covers,
 * and the saved days that differ from their session only in whose words they hold.
 */
import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry } from './archive.ts';
import type { RedactedSession } from './render.ts';
import type { ParsedSession } from './types.ts';

export const ARCHIVE_LEGACY_PREFIX = 'transcripts.archive.legacy.';

/**
 * Days an old archive folder covers, as adopt-legacy recorded them. adopt-legacy records them under the source it
 * resolved then (the configured archive source, or its <source>-owner twin on a shared brain whose source is a
 * checkout), so they are read under both ids: a brain that turned shared or personal in between still skips them.
 */
export async function legacyCovered(engine: BrainEngine, configured: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of [configured, configured + '-owner']) {
    const prefix = ARCHIVE_LEGACY_PREFIX + id + '.';
    const rows = await engine.executeRaw<{ key: string }>('SELECT key FROM config WHERE key LIKE $1', [prefix + '%']);
    for (const r of rows) out.add(r.key.slice(prefix.length));
  }
  return out;
}

/** Whether an adopted old archive folder covers a harness's day. */
export async function legacyCoverage(engine: BrainEngine, configured: string): Promise<(harness: string, day: string) => boolean> {
  const legacy = await legacyCovered(engine, configured);
  return (harness, day) => legacy.has(harness + '.' + day) || legacy.has('*.' + day);
}

/** Whether a saved day holds just the messages read now plus ones the reader sets aside today (#12768). */
export function savedWithSetAside(saved: ArchiveLedgerEntry, ids: readonly string[], setAsideIds: readonly string[] | undefined): boolean {
  if (!saved.ids || !setAsideIds?.length) return false;
  const setAside = new Set(setAsideIds), now = new Set(ids), before = new Set(saved.ids);
  return ids.every(id => before.has(id)) && saved.ids.every(id => now.has(id) || setAside.has(id));
}

interface DayNow { ids: readonly string[]; messages: number; session: ParsedSession; redactionVersion: string; redact: (s: ParsedSession) => RedactedSession }

/**
 * Whether a saved day stays as it was saved although it would render differently: it differs from its session only in
 * whose words it holds (`onlySpeakersChanged`), and redaction rules changed since then find nothing in it. Writing it
 * again would bring back a page a person deleted, or replace its readers and edits, to change nothing the source added.
 * A day that gains a message is written as any other.
 */
export async function leavesSavedDay(engine: BrainEngine, saved: ArchiveLedgerEntry, now: DayNow): Promise<boolean> {
  return onlySpeakersChanged(saved, now) && (saved.redaction === now.redactionVersion || !await savedDayNeedsRedaction(engine, saved, now));
}

/** A saved day holds messages another agent sent that are set aside today (#12768), or names an owner on a session another program drove (#12725). */
function onlySpeakersChanged(saved: ArchiveLedgerEntry, now: DayNow): boolean {
  if (!saved.hash) return false;
  if (savedWithSetAside(saved, now.ids, now.session.filteredMessageIds)) return true;
  if (!now.session.meta.drivenByAgent) return false;
  if (!saved.ids) return saved.messages === now.messages;
  const before = new Set(saved.ids);
  return before.size === new Set(now.ids).size && now.ids.every(id => before.has(id));
}

/**
 * Whether today's redaction rules find something in a saved day's live pages, so it is written again as any other day
 * is. A day with a deleted part is not, since that would bring the part back; a page stored in segments is not read here and counts as a find.
 */
async function savedDayNeedsRedaction(engine: BrainEngine, saved: ArchiveLedgerEntry, { session, redact }: DayNow): Promise<boolean> {
  if (!saved.slug) return false;
  const slugs = Array.from({ length: Math.max(1, saved.parts ?? 1) }, (_, i) => (i === 0 ? saved.slug! : `${saved.slug}-p${i + 1}`));
  const pages = await engine.executeRaw<{ body: string | null }>(
    "SELECT CASE WHEN body_storage = 'segmented' THEN NULL ELSE compiled_truth END AS body FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL", [saved.source_id, slugs]);
  return pages.length === slugs.length && pages.some(p => p.body === null || redact({ meta: session.meta, messages: [{ role: 'user', timestamp: '', text: p.body }] }).redactionCount > 0);
}
