/**
 * What a run does with a day by what is already saved for it (archive.ts): the days an adopted old archive folder covers,
 * and the finished days whose page names the brain owner wrongly.
 */
import type { BrainEngine } from '../engine.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import type { ArchiveLedgerEntry, ArchiveRunOpts, ArchiveScanEntry } from './archive.ts';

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

function partSlugs(day: ArchiveLedgerEntry): string[] {
  if (!day.slug) return [];
  return Array.from({ length: Math.max(1, day.parts ?? 1) }, (_, i) => (i === 0 ? day.slug! : `${day.slug}-p${i + 1}`));
}

/**
 * Settles a day before its messages are compared, or leaves it open (undefined).
 *   - 'rewrite', in a backfill: the day's page names an owner its session, read under today's rules, no longer shows
 *     (#12725). The messages are unchanged, so the ledger calls the day finished; only its page says it is wrong.
 *   - 'skip', under `savedDaysOnly`: the archive holds nothing for the day.
 */
export async function savedDayRule(engine: BrainEngine, sourceId: string, opts: Pick<ArchiveRunOpts, 'mode' | 'savedDaysOnly'>): Promise<(entry: ArchiveScanEntry, saved: ArchiveLedgerEntry | undefined) => 'rewrite' | 'skip' | undefined> {
  if (opts.mode !== 'backfill') return () => undefined;
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND (frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL`, [sourceId]);
  const ownerNamed = new Set(rows.map(r => r.slug));
  return (entry, saved) => {
    if (!saved) return opts.savedDaysOnly ? 'skip' : undefined;
    return entry.ownerSpoke === false && partSlugs(saved).some(slug => ownerNamed.has(slug)) ? 'rewrite' : undefined;
  };
}
