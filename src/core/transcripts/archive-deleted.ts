/**
 * A day page the user deleted or purged stays gone. The archive's own record of the day (its ledger row, keyed by
 * conversation and day) says that the page was saved and under which slug, so a recorded day whose page is no longer
 * live is one somebody removed: the archive does not write it again by itself, whatever is added to the chat that day.
 * No other record is kept, and none of what the page said. `gbrain restore` brings the page back and the day goes on as
 * before; `gbrain transcripts archive allow <slug>` drops the record.
 *
 * What the archive takes away itself never counts: a part it no longer needs leaves the recorded parts with the same
 * write, and a chat that its own tool compacted still has its page.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { git } from '../git/git-run.ts';
import type { OperationContext } from '../ops/contract.ts';
import { effectiveSource, ledgerKey, readArchiveLedger, writeLedger, type ArchiveLedgerEntry, type ArchiveRunResult } from './archive.ts';

/** How many of the day's pages were saved: an update the coordinator has only accepted keeps the count before it. */
export const savedParts = (day: ArchiveLedgerEntry | undefined) => (day?.hash ? day.parts ?? 1 : day?.saved ?? 0);

export const partsOf = (day: ArchiveLedgerEntry) => Array.from({ length: Math.max(1, savedParts(day)) }, (_, i) => (i ? `${day.slug}-p${i + 1}` : day.slug!));

async function pageStates(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<Map<string, 'live' | 'deleted'>> {
  const rows = await engine.executeRaw<{ slug: string; deleted: boolean }>(
    'SELECT slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])', [sourceId, [...new Set(slugs)]]);
  return new Map(rows.map(row => [row.slug, row.deleted ? 'deleted' : 'live']));
}

export async function pageExists(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  return (await pageStates(engine, sourceId, [slug])).get(slug) === 'live';
}

/** Of these days, those with a page under another name: somebody moved it, so it was not deleted. */
async function movedDays(engine: BrainEngine, sourceId: string, days: ArchiveLedgerEntry[]): Promise<Set<ArchiveLedgerEntry>> {
  if (!days.length) return new Set();
  const rows = await engine.executeRaw<{ slug: string; hash: string; day: string }>(
    `SELECT slug, frontmatter->'transcript_archive'->>'conversation_key_hash' AS hash, frontmatter->'transcript_archive'->>'day' AS day
     FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->'transcript_archive'->>'conversation_key_hash' = ANY($2::text[])`,
    [sourceId, [...new Set(days.map(day => day.conversation_key_hash))]]);
  return new Set(days.filter(day => rows.some(row => row.hash === day.conversation_key_hash && row.day === day.day && row.slug !== day.slug && !row.slug.startsWith(`${day.slug}-p`))));
}

type DayId = Pick<ArchiveLedgerEntry, 'harness' | 'conversation_key_hash' | 'day'>;
export const dayKey = (day: DayId) => `${day.harness}.${day.conversation_key_hash}.${day.day}`;

/**
 * Of these pages whose file is not in the checkout, those Git has a say about: `tracked` still belongs to the current
 * commit (an unfinished clone, a sparse checkout, an uncommitted removal), `removed` was taken out by a commit, also one
 * another computer made. A checkout without a readable commit says nothing.
 */
function missingFiles(root: string, slugs: string[]): { tracked: Set<string>; removed: Set<string> } {
  const files = [...new Set(slugs)].map(slug => `${slug}.md`);
  const list = (args: string[], of: string[]): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i < of.length; i += 500) {
      const run = git(root, ['--literal-pathspecs', ...args, '--', ...of.slice(i, i + 500)]);
      if (run.code === 0) for (const file of run.stdout.split('\0')) if (file) out.add(file.trim().replace(/\.md$/, ''));
    }
    return out;
  };
  const tracked = list(['ls-tree', '-z', '--name-only', 'HEAD'], files);
  return { tracked, removed: list(['log', '-z', '--relative', '--no-renames', '--diff-filter=D', '--name-only', '--format=', 'HEAD'], files.filter(file => !tracked.has(file.slice(0, -'.md'.length)))) };
}

/**
 * Of the recorded days, those whose first page is gone, or with `everyPart`, any of their pages. The brain decides. In a
 * git checkout (`root`) the brain can be one sync behind, so there a file that a commit removed is gone too, and a page
 * the brain does not have is not gone while the current commit holds its file. A file that is only missing proves
 * nothing: its folder may not be there.
 */
export async function deletedDays(engine: BrainEngine, days: ArchiveLedgerEntry[], root: string | null, everyPart = false): Promise<Set<ArchiveLedgerEntry>> {
  const slugsOf = (day: ArchiveLedgerEntry) => (everyPart ? partsOf(day) : [day.slug!]);
  const out = new Set<ArchiveLedgerEntry>();
  const recorded = days.filter(day => day.slug);
  for (const sourceId of new Set(recorded.map(day => day.source_id))) {
    const own = recorded.filter(day => day.source_id === sourceId);
    const states = await pageStates(engine, sourceId, own.flatMap(slugsOf));
    const absent = new Set(root ? own.flatMap(slugsOf).filter(slug => states.get(slug) !== 'deleted' && !existsSync(join(root, `${slug}.md`))) : []);
    const files = root && absent.size ? missingFiles(root, [...absent]) : null;
    const removed = (slug: string) => {
      if (!root) return !states.has(slug);
      return states.has(slug) ? !!files?.removed.has(slug) : absent.has(slug) && !files?.tracked.has(slug);
    };
    // A row of an update accepted by an earlier release does not say that the day was saved before; its deleted page does.
    const gone = (day: ArchiveLedgerEntry, slug: string) => states.get(slug) === 'deleted' || (savedParts(day) > 0 && removed(slug));
    const missing = own.filter(day => slugsOf(day).some(slug => gone(day, slug)));
    const moved = await movedDays(engine, sourceId, missing);
    for (const day of missing) if (!moved.has(day)) out.add(day);
  }
  return out;
}

/**
 * Marks the ledger rows in range to match which days the user deleted (a restored page unmarks its row), and returns a
 * check that skips those days before their text is read. A brain that turned shared archives a checkout's days into
 * `<source>-owner`, so a day deleted in the one source stays deleted in the other (`twin`).
 */
export async function deletedDaySkipper(engine: BrainEngine, run: {
  ledger: Map<string, ArchiveLedgerEntry>;
  twin: string;
  inRange: (day: DayId) => boolean;
  root: string | null;
  touched: Set<string>;
  write: boolean;
  result: Pick<ArchiveRunResult, 'days'>;
}): Promise<(day: DayId) => boolean> {
  const days = [...run.ledger.values()].filter(day => run.inRange(day));
  const own = await deletedDays(engine, days, run.root);
  for (const day of days) {
    if (own.has(day) === !!day.deleted) continue;
    const { deleted, ...row } = day;
    const next: ArchiveLedgerEntry = deleted ? row : { ...row, deleted: true };
    run.ledger.set(dayKey(day), next);
    run.touched.add(day.day);
    if (run.write) await writeLedger(engine, next);
  }
  const twin = (await readArchiveLedger(engine, run.twin)).filter(day => run.inRange(day) && !run.ledger.has(dayKey(day)));
  const gone = new Set([...own, ...await deletedDays(engine, twin, null)].map(dayKey));
  return day => {
    if (!gone.has(dayKey(day))) return false;
    run.result.days.push({ harness: day.harness, conversation_key_hash: day.conversation_key_hash, day: day.day, status: 'deleted' });
    return true;
  };
}

/** The writes left once the days whose page was deleted since the run read its record are taken out. */
export async function dropDeletedDays<W extends { prior?: ArchiveLedgerEntry; outcome: { status: string } }>(engine: BrainEngine, writes: W[], root: string | null): Promise<W[]> {
  const gone = await deletedDays(engine, writes.flatMap(write => (write.prior ? [write.prior] : [])), root, true);
  return writes.filter(write => {
    if (!write.prior || !gone.has(write.prior)) return true;
    write.outcome.status = 'deleted';
    return false;
  });
}

export function noteDeletedDays(result: { days: Array<{ status: string }>; info: string[] }): void {
  const count = result.days.filter(day => day.status === 'deleted').length;
  if (count) result.info.push(`${count} conversation day(s) you deleted were not saved again; gbrain transcripts archive allow <slug> lets the archive save one`);
}

export interface AllowedDay { slug: string; harness: string; day: string; source_id: string }

/**
 * gbrain transcripts archive allow: the owner lets the archive save a deleted day again. Drops the day's ledger row, in
 * the source it was deleted from and in the twin that skips it too, and the purge records of its pages, which would
 * refuse the same content. Writes no page. Null when no deleted day has this slug.
 */
export async function allowDeletedDay(ctx: OperationContext, opts: { slug: string; sourceId?: string }): Promise<AllowedDay | null> {
  const { sourceId } = await effectiveSource(ctx.engine, opts.sourceId);
  const twin = sourceId.endsWith('-owner') ? sourceId.slice(0, -'-owner'.length) : `${sourceId}-owner`;
  const rows = [...await readArchiveLedger(ctx.engine, sourceId), ...await readArchiveLedger(ctx.engine, twin)];
  const root = async (id: string) => (await ctx.engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id = $1', [id]))[0]?.local_path ?? null;
  const named = rows.filter(row => row.slug && partsOf(row).includes(opts.slug));
  let found: ArchiveLedgerEntry | undefined;
  for (const row of named) if (!found && (await deletedDays(ctx.engine, [row], await root(row.source_id), true)).size) found = row;
  if (!found) return null;
  const { unpurgePage } = await import('../persistence/page-purge.ts');
  for (const row of rows.filter(row => row.slug && dayKey(row) === dayKey(found))) {
    for (const slug of partsOf(row)) await unpurgePage(ctx, { slug, source_id: row.source_id });
    await ctx.engine.unsetConfig(ledgerKey(row.source_id, row.harness, row.conversation_key_hash, row.day));
  }
  return { slug: found.slug!, harness: found.harness, day: found.day, source_id: found.source_id };
}
