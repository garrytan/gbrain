/**
 * archive-deleted.ts: a conversation day whose archive page the user deleted stays deleted. The mark lives in the
 * day's ledger row, so it outlasts the purge of the deleted page; the ledger holds no text of the chat.
 */
import type { BrainEngine } from '../engine.ts';
import { catchUpFrom } from './archive-maintenance.ts';
import { ARCHIVE_INGESTED_VIA, ledgerSlugs, pendingSnapshot, readArchiveLedger, writeArchiveLedger, type ArchiveLedgerEntry } from './archive-pending.ts';

type PageState = 'live' | 'other' | 'moved' | 'deleted' | 'purged';
type PageStates = Map<string, { state: PageState; at?: number }>;

/**
 * `other`: a live page under the day's name that the archive did not write. `moved`: the archive wrote the page under a
 * new name and removed this one itself. `at`: when a deleted page was deleted. A purge record counts before any page
 * that has the name since. A name with no page and no purge record is absent.
 */
async function pageStates(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<PageStates> {
  if (!slugs.length) return new Map();
  const rows = await engine.executeRaw<{ slug: string; state: PageState; at: string | Date | null }>(
    `SELECT p.slug, p.deleted_at AS at, CASE WHEN p.deleted_at IS NULL THEN CASE WHEN p.frontmatter->'transcript_archive' IS NULL THEN 'other' ELSE 'live' END
       WHEN EXISTS (SELECT 1 FROM pages now WHERE now.source_id = $1 AND now.deleted_at IS NULL AND now.frontmatter->>'id' = p.frontmatter->>'id' AND now.frontmatter->'transcript_archive' IS NOT NULL) THEN 'moved' ELSE 'deleted' END AS state
     FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[])`, [sourceId, slugs]);
  const states: PageStates = new Map(rows.map(({ slug, state, at }) => [slug, { state, ...(at ? { at: new Date(at).getTime() } : {}) }]));
  for (const { slug } of await engine.executeRaw<{ slug: string }>('SELECT slug FROM page_purges WHERE source_id = $1 AND slug = ANY($2::text[])', [sourceId, slugs])) states.set(slug, { state: 'purged' });
  return states;
}

/** The pages the day has, without those the archive itself removed or is still to remove. */
const savedPages = (row: ArchiveLedgerEntry) => (row.hash ? ledgerSlugs(row, []) : []).filter(slug => !row.pending?.stale_slugs?.includes(slug) && !row.replaced?.includes(slug));
/** The pages of a write that is not confirmed: some of them can be there already. */
const pendingPages = (row: ArchiveLedgerEntry) => ledgerSlugs(pendingSnapshot(row) ?? undefined, []);
/** Every name of the day's pages. Only the user purges one, so a purge record counts for each of them. */
const dayNames = (row: ArchiveLedgerEntry) => [...new Set([...ledgerSlugs(row, []), ...pendingPages(row), ...(row.pending?.stale_slugs ?? []), ...(row.replaced ?? [])])];
const dayPages = (row: ArchiveLedgerEntry) => [...new Set([...savedPages(row), ...pendingPages(row)])];

function deletedAs(row: ArchiveLedgerEntry, states: PageStates): ArchiveLedgerEntry['deleted'] {
  const pages = dayPages(row);
  const is = (slug: string, ...any: PageState[]) => any.includes(states.get(slug)?.state as PageState);
  if (dayNames(row).some(slug => is(slug, 'purged'))) return 'purged';
  if (savedPages(row).some(slug => is(slug, 'deleted'))) return 'deleted';
  // A page only the waiting write names can have been deleted long before it, by the archive or before the day was allowed again.
  if (pendingPages(row).some(slug => is(slug, 'deleted', 'moved') && states.get(slug)!.at! > Date.parse(row.updated_at ?? ''))) return 'deleted';
  return row.deleted === 'deleted' && pages.some(slug => !is(slug, 'live', 'moved')) ? 'deleted' : undefined;
}

/** A day that is to be written again: without `hash` it is not taken as saved, and what it holds keeps its messages' times and names its other pages. */
function writtenAgain(row: ArchiveLedgerEntry): ArchiveLedgerEntry {
  const { source_id, harness, conversation_key_hash, day } = row;
  const { slug, parts, messages, ids, times } = row.hash ? row : pendingSnapshot(row) ?? row;
  return { source_id, harness, conversation_key_hash, day, slug, parts, messages, ids, times };
}

/** Brings the marks in line with the pages before a run writes anything. A restored page loses its mark; a day whose purge was taken back (`gbrain pages unpurge`) is written again. Either way the maintenance pass reads the day once more, for what was said while it was left out. */
export async function markDeletedDays(engine: BrainEngine, sourceId: string, ledger: Map<string, ArchiveLedgerEntry>, run: { dryRun: boolean; touched: Set<string>; saveTouched: () => Promise<void> }): Promise<void> {
  const rows = [...ledger].filter(([, row]) => row.hash || row.pending);
  const states = await pageStates(engine, sourceId, rows.flatMap(([, row]) => dayNames(row)));
  for (const [key, row] of rows) {
    const deleted = deletedAs(row, states);
    const replaced = row.replaced?.filter(slug => states.get(slug)?.state !== 'live');
    if (deleted === row.deleted && replaced?.length === row.replaced?.length) continue;
    const { deleted: _, replaced: __, ...rest } = row;
    const unpurged = row.deleted === 'purged' && !deleted && dayPages(row).some(slug => states.get(slug)?.state !== 'live');
    const next: ArchiveLedgerEntry = unpurged ? writtenAgain(row) : { ...rest, ...(replaced?.length ? { replaced } : {}), ...(deleted ? { deleted } : {}) };
    ledger.set(key, next);
    if (run.dryRun) continue;
    if (row.deleted && !deleted) await catchUpFrom(engine, row.day);
    if (deleted !== row.deleted && !run.touched.has(row.day)) { run.touched.add(row.day); await run.saveTouched(); }
    await writeArchiveLedger(engine, next);
  }
}

/** Right before a day is written: its row with the mark when the user deleted its page while the run was reading. */
export async function deletedMeanwhile(engine: BrainEngine, row: ArchiveLedgerEntry | undefined): Promise<ArchiveLedgerEntry | null> {
  if (!row?.hash && !row?.pending) return null;
  const deleted = deletedAs(row, await pageStates(engine, row.source_id, dayNames(row)));
  if (!deleted) return null;
  const marked: ArchiveLedgerEntry = { ...row, deleted };
  await writeArchiveLedger(engine, marked);
  return marked;
}

export function deletedDaysNote(days: ReadonlyArray<{ status: string }>): string[] {
  const n = days.filter(day => day.status === 'deleted').length;
  return n ? [n + ' conversation day(s) whose page you deleted were left out; gbrain transcripts archive allow <slug> lets the archive save one again'] : [];
}

/** A deleted day under the name of the page the user deleted. */
export type DeletedDay = { harness: string; day: string; slug: string };

/**
 * The deleted days, and the purged pages of theirs that are there: a release before the marks could save a purged day
 * again. The archive leaves such a page alone, since somebody can have written on it, and its owner is told. A page counts
 * when the archive made it; one that came from a file (a Git checkout) doesn't say who made it, and counts too. It can be
 * the owner's own copy, so what he is told fits both, and the first step he gets is to read the page.
 */
export async function readDeletedDays(engine: BrainEngine, sourceId: string, rows: Iterable<ArchiveLedgerEntry>): Promise<{ deleted: DeletedDay[]; still_there: string[] }> {
  const days = [...rows].filter(row => row.deleted);
  if (!days.length) return { deleted: [], still_there: [] };
  const names = days.flatMap(dayNames);
  const states = await pageStates(engine, sourceId, names);
  const there = await engine.executeRaw<{ slug: string }>(
    `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND p.frontmatter->'transcript_archive' IS NOT NULL
       AND (p.ingested_via = $3 OR p.source_path IS NOT NULL) AND EXISTS (SELECT 1 FROM page_purges g WHERE g.source_id = p.source_id AND g.slug = p.slug)
     ORDER BY p.slug`, [sourceId, names, ARCHIVE_INGESTED_VIA]);
  const removed = (row: ArchiveLedgerEntry) => dayNames(row).find(slug => states.get(slug)?.state === 'purged')
    ?? dayPages(row).find(slug => !['live', 'moved'].includes(states.get(slug)?.state ?? '')) ?? (row.slug ?? row.pending?.slug)!;
  return { deleted: days.map(row => ({ harness: row.harness, day: row.day, slug: removed(row) })), still_there: there.map(page => page.slug) };
}

export function stillThereNote(slugs: readonly string[]): string[] {
  return slugs.length ? [slugs.length + ' page(s) you purged were saved again since and are still there; gbrain transcripts archive status names them and says what you can do'] : [];
}

export type AllowedDay = { slug: string; harness: string; day: string; source_id: string; purged?: string };

/** Lets the archive save a deleted day again. A purged page keeps its own way back, `gbrain pages unpurge` (`purged` names it). Null when no deleted day has this page. */
export async function allowDeletedDay(engine: BrainEngine, sourceId: string, slug: string): Promise<AllowedDay | null> {
  for (const row of await readArchiveLedger(engine, sourceId)) {
    if (!dayNames(row).includes(slug)) continue;
    const states = await pageStates(engine, sourceId, dayNames(row));
    if (!deletedAs(row, states)) continue;
    const purged = dayNames(row).find(page => states.get(page)?.state === 'purged');
    if (!purged) {
      await catchUpFrom(engine, row.day);
      await writeArchiveLedger(engine, writtenAgain(row));
    }
    return { slug, harness: row.harness, day: row.day, source_id: sourceId, ...(purged ? { purged } : {}) };
  }
  return null;
}
