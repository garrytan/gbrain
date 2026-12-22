/**
 * What a run does with a day by what is already saved for it (archive.ts): the days an adopted old archive folder covers,
 * and the saved days that credit the brain owner with another agent's words.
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

export interface SavedDayRules {
  /** Settles a day before its messages are compared ('rewrite' or 'skip'), or leaves it open. */
  rule(entry: ArchiveScanEntry, saved: ArchiveLedgerEntry | undefined): 'rewrite' | 'skip' | undefined;
  /** Whether a day is being corrected and its page was not waiting for embedding approval, so the new page is not held. */
  corrects(saved: ArchiveLedgerEntry | undefined): boolean;
}

/**
 * How a backfill treats the days it has already written, now that a session is read under today's speaker rules
 * (#12768, #12725). A saved day is wrong when it holds a message the reader sets aside, or its page names an owner and the
 * session was another agent's; the second has unchanged messages, so only the page tells. A wrong day is written again
 * while all its parts are live, and never when one was deleted: a correction does not bring back what a person removed.
 * A live day whose last write the coordinator had not published is taken up again, so a correction it then dropped is
 * retried. Under `correctionsOnly` every other day is skipped.
 */
export async function savedDayRules(engine: BrainEngine, sourceId: string, opts: Pick<ArchiveRunOpts, 'mode' | 'correctionsOnly'>): Promise<SavedDayRules> {
  if (opts.mode !== 'backfill') return { rule: () => undefined, corrects: () => false };
  const rows = await engine.executeRaw<{ slug: string; names_owner: boolean; held: boolean }>(
    `SELECT p.slug, (p.frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL AS names_owner,
            COALESCE(b.state = 'held', p.frontmatter->'transcript_archive'->>'embedding_hold' IS NOT NULL) AS held
       FROM pages p LEFT JOIN page_embedding_budget b ON b.page_id = p.id
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.frontmatter->'transcript_archive' IS NOT NULL`, [sourceId]);
  const pages = new Map(rows.map(r => [r.slug, r]));
  const correcting = new Set<ArchiveLedgerEntry>();
  return {
    rule(entry, saved) {
      const other = opts.correctionsOnly ? 'skip' as const : undefined;
      if (!saved?.hash && !saved?.pending) return other;
      const slugs = partSlugs(saved);
      const live = slugs.flatMap(slug => pages.get(slug) ?? []);
      const whole = live.length > 0 && live.length === slugs.length;
      if (!saved.hash && !whole) return other;
      const setAside = entry.setAsideIds && new Set(entry.setAsideIds);
      const holdsOthers = !!setAside && (saved.ids ?? []).some(id => setAside.has(id));
      if (saved.hash && !holdsOthers && !(entry.drivenByAgent && live.some(p => p.names_owner))) return other;
      if (!whole) return 'skip';
      if (!live.some(p => p.held)) correcting.add(saved);
      return 'rewrite';
    },
    corrects: saved => saved !== undefined && correcting.has(saved),
  };
}

/**
 * Before pages are written without an owner marker their stored copies carry: a page stored in segments reuses the facts
 * of windows whose text is unchanged, and the owner label is not in that text. Dropping the reuse records makes the next
 * extraction take the facts off the owner. A page a coordinator writes is extracted whole and keeps no such records.
 */
export async function releaseOwnerFacts(engine: BrainEngine, sourceId: string, parts: ReadonlyArray<{ slug: string; frontmatter: Record<string, unknown> }>): Promise<void> {
  const unmarked = parts.filter(p => !p.frontmatter[SPEAKER_OWNER_KEY]).map(p => p.slug);
  if (!unmarked.length) return;
  const rows = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL AND (frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL`, [sourceId, unmarked]);
  for (const { id } of rows) await engine.retireSegmentDerivations(id, [], { kind: 'conversation_facts' });
}
