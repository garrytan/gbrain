/**
 * archive-deleted.ts: a conversation day whose archive page the user deleted stays deleted. The mark lives in the
 * day's ledger row, so it outlasts the purge of the deleted page; the ledger holds no text of the chat.
 */
import type { BrainEngine } from '../engine.ts';
import { archiveLedgerKey, ledgerSlugs, readArchiveLedger, writeArchiveLedger, type ArchiveLedgerEntry } from './archive-pending.ts';

type PageState = 'live' | 'other' | 'deleted' | 'purged';

/** `other`: a live page under the day's name that the archive did not write. A name with no page and no purge record is absent. */
async function pageStates(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<Map<string, PageState>> {
  if (!slugs.length) return new Map();
  const rows = await engine.executeRaw<{ slug: string; state: PageState }>(
    `SELECT slug, 'purged' AS state FROM page_purges WHERE source_id = $1 AND slug = ANY($2::text[])
     UNION ALL
     SELECT slug, CASE WHEN deleted_at IS NOT NULL THEN 'deleted' WHEN frontmatter->'transcript_archive' IS NULL THEN 'other' ELSE 'live' END
     FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])`, [sourceId, slugs]);
  const states = new Map<string, PageState>();
  for (const { slug, state } of rows) if (state !== 'purged' || !states.has(slug)) states.set(slug, state);
  return states;
}

const dayPages = (row: ArchiveLedgerEntry) => ledgerSlugs(row, []).filter(slug => !row.pending?.stale_slugs?.includes(slug));

function deletedAs(row: ArchiveLedgerEntry, states: Map<string, PageState>): ArchiveLedgerEntry['deleted'] {
  const pages = dayPages(row).map(slug => states.get(slug));
  if (pages.includes('purged')) return 'purged';
  if (pages.includes('deleted')) return 'deleted';
  return row.deleted === 'deleted' && !pages.includes('live') ? 'deleted' : undefined;
}

/**
 * Brings the marks in line with the pages before a run writes anything. A restored page loses its mark; a day whose
 * purge was taken back (`gbrain pages unpurge`) loses its row, so it is archived like a new day.
 */
export async function markDeletedDays(engine: BrainEngine, sourceId: string, ledger: Map<string, ArchiveLedgerEntry>, run: { dryRun: boolean; touched: Set<string>; saveTouched: () => Promise<void> }): Promise<void> {
  const rows = [...ledger].filter(([, row]) => row.slug && row.hash);
  const states = await pageStates(engine, sourceId, rows.flatMap(([, row]) => dayPages(row)));
  for (const [key, row] of rows) {
    const deleted = deletedAs(row, states);
    if (deleted === row.deleted) continue;
    const unpurged = row.deleted === 'purged' && !deleted && !dayPages(row).some(slug => states.has(slug));
    const { deleted: _, ...rest } = row;
    const next: ArchiveLedgerEntry = deleted ? { ...rest, deleted } : rest;
    if (unpurged) ledger.delete(key); else ledger.set(key, next);
    if (run.dryRun) continue;
    if (!unpurged && !run.touched.has(row.day)) { run.touched.add(row.day); await run.saveTouched(); }
    if (unpurged) await engine.unsetConfig(archiveLedgerKey(row));
    else await writeArchiveLedger(engine, next);
  }
}

export function deletedDaysNote(days: ReadonlyArray<{ status: string }>): string[] {
  const n = days.filter(day => day.status === 'deleted').length;
  return n ? [n + ' conversation day(s) whose page you deleted were left out; gbrain transcripts archive allow <slug> lets the archive save one again'] : [];
}

export type AllowedDay = { slug: string; harness: string; day: string; source_id: string; purged?: string };

/** Lets the archive save a deleted day again. A purged page keeps its own way back, `gbrain pages unpurge` (`purged` names it). Null when no deleted day has this page. */
export async function allowDeletedDay(engine: BrainEngine, sourceId: string, slug: string): Promise<AllowedDay | null> {
  for (const row of await readArchiveLedger(engine, sourceId)) {
    if (!ledgerSlugs(row, []).includes(slug)) continue;
    const states = await pageStates(engine, sourceId, dayPages(row));
    if (!deletedAs(row, states)) continue;
    const purged = dayPages(row).find(page => states.get(page) === 'purged');
    if (!purged) await engine.unsetConfig(archiveLedgerKey(row));
    return { slug: row.slug!, harness: row.harness, day: row.day, source_id: sourceId, ...(purged ? { purged } : {}) };
  }
  return null;
}
