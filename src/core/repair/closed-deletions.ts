/**
 * What GBrain made from a closed page stays at least as closed after that page is deleted. A deleted page is stored until
 * somebody deletes it for good, so nothing here waits for its purge: once it passes the retention window, the cycle's purge
 * phase closes what a purge of it would hide (the `derivation_inputs` walk) or open (private-labels.ts dependentsSql: a page
 * that only names it, which a new page under the deleted name would open as well).
 *   - Pages get the label `private`, and no readers when the page was limited to some (repair/origin-carry.ts stampLabels).
 *     The owner still reads them and can open them again; each is closed once for each deleted page.
 *   - Takes, facts and timeline entries on other pages carry no label: they get the `needs_rederive` mark a purge gives
 *     them, which hides them and changes no row.
 * A config key of the deleted page records the labels each page had, so its restore puts them back. An entry stays `pending`
 * until its label is written, so an interrupted run and a refused write (`writing`) and a page that is itself deleted (`waiting`)
 * are tried again. A new page saved under the deleted name is another page: the record is never used to open anything for it.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { assertPurgeAge } from '../engine-errors.ts';
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { readReferencedPageDerivationInputs } from '../facts/derived-page-purge.ts';
import type { LabelEdit } from '../persistence/label-edit.ts';
import { originAllowedSql, privacyPartSql, readHonorAliases, withoutCallerAccess } from '../search/private-visibility.ts';
import { closingEdit, dependentsOf, stampLabels, type Dependent, type Origin } from './origin-carry.ts';
import { readerLimitedSql } from './private-labels.ts';

const bounded = { timeoutMs: 120_000, jitOff: true, prepare: false };
/** The purge phase's own state, not settings: the newest deletion handled with the pages to try again, and per deleted page what it closed. */
const HANDLED_KEY = 'purge.closed_deletions.handled';
const CLOSED_PREFIX = 'purge.closed_deletions.page.';
const markReason = (pageId: number, hash: string | null) => `closed page deleted:${pageId}:${hash ?? 'none'}`;
/** A page closed to somebody who may read the brain: private by its own label or lineage, or limited to some readers. */
const closedSql = (alias: string) => `(NOT ${privacyPartSql(alias)} OR ${readerLimitedSql(alias)})`;
const deletedUs = (alias: string) => `floor(extract(epoch FROM ${alias}.deleted_at)*1000000)::bigint`;

interface ClosedPage { id: number; readers: boolean; pending?: 'writing' | 'waiting'; visibility?: unknown; readable_by?: unknown }
/** `hash`: the deleted page's content hash, which tells its restore from a new page saved under its name. */
interface ClosedRecord { hash: string | null; pages: ClosedPage[] }
interface Deletion extends Origin { limited: boolean; hash: string | null }
const parsed = <T>(saved: string | null | undefined, empty: T): T => saved ? JSON.parse(saved) as T : empty;

/** The entries whose page is closed by this module: written, or `writing` with the closing labels on the page now, because the run stopped after the write. */
async function closedEntries(engine: BrainEngine, pages: ClosedPage[]): Promise<ClosedPage[]> {
  const cut = pages.filter(entry => entry.pending === 'writing');
  const landed = new Set(cut.length ? (await engine.executeRaw<{ id: number; nobody: boolean }>(`SELECT p.id, p.frontmatter->'readable_by' = '[]'::jsonb AS nobody FROM pages p
    WHERE p.id = ANY($1::int[]) AND p.frontmatter->>'visibility' = 'private'`, [cut.map(entry => entry.id)], bounded))
    .filter(row => row.nobody === true || !cut.find(entry => entry.id === Number(row.id))!.readers).map(row => Number(row.id)) : []);
  return pages.filter(entry => !entry.pending || (entry.pending === 'writing' && landed.has(entry.id))).map(({ pending: _, ...entry }) => entry);
}

/** Closes what was made from one deleted page, and the pages in `lineage` that only name it; false when something is left to do. */
async function closeMadeFrom(engine: BrainEngine, page: Deletion, lineage: Dependent[], batch: string): Promise<boolean> {
  const { inputs, truncated } = await readReferencedPageDerivationInputs(engine, page.source_id, page.slug, page.id, { includeUnfencedAbout: true });
  const walk = await derivedRowsFrom(engine, [{ table: 'pages', id: page.id }, ...inputs],
    { limit: 10_000, excludeOwnOf: { sourceId: page.source_id, slugs: [page.slug], pageIds: [page.id], includeUnfencedAbout: true } });
  const complete = !truncated && !walk.truncated;
  const own = new Set(inputs.map(input => `${input.table}:${input.id}`));
  const made = walk.rows.filter(row => /^\d{1,18}$/.test(row.id) && !own.has(`${row.table}:${row.id}`));
  const named = new Map(lineage.map(row => [row.id, row]));
  if (!made.length && !named.size) return complete;
  const save = (pages: ClosedPage[]) => engine.setConfig(`${CLOSED_PREFIX}${page.id}`, JSON.stringify({ hash: page.hash, pages } satisfies ClosedRecord));
  const record = parsed<ClosedRecord>(await engine.getConfig(`${CLOSED_PREFIX}${page.id}`), { hash: page.hash, pages: [] });
  const before = await closedEntries(engine, record.hash === page.hash ? record.pages : []);
  const once = new Set(before.map(entry => entry.id));
  const ids = [...new Set([...made.filter(row => row.table === 'pages').map(row => Number(row.id)), ...named.keys()])].filter(id => !once.has(id));
  const readers = (id: number) => page.limited || named.get(id)?.closes_readers === true;
  const open = (ids.length ? await engine.executeRaw<{ id: number; source_id: string; slug: string; deleted: boolean; visibility: unknown; readable_by: unknown }>(`SELECT p.id, p.source_id, p.slug,
      p.deleted_at IS NOT NULL AS deleted, p.frontmatter->'visibility' AS visibility, p.frontmatter->'readable_by' AS readable_by FROM pages p WHERE p.id = ANY($1::int[])
      AND (p.id = ANY($3::int[]) OR ${privacyPartSql('p')} OR ($2::boolean AND ${originAllowedSql('p')} AND gbrain_access_readers(p.frontmatter) IS DISTINCT FROM ARRAY['!nobody'])) ORDER BY p.id`,
  [ids, page.limited, [...named.keys()]], bounded) : [])
    // Another deletion closed it already in this run: it is that one's to open again, and the run after that closes it for this one.
    .filter(row => row.visibility !== 'private' || (readers(Number(row.id)) && !(Array.isArray(row.readable_by) && row.readable_by.length === 0)));
  const entries = open.map((row): ClosedPage => ({ id: Number(row.id), readers: readers(Number(row.id)), pending: 'writing',
    ...(row.visibility != null ? { visibility: row.visibility } : {}), ...(row.readable_by != null ? { readable_by: row.readable_by } : {}) }));
  await save([...before, ...entries]);
  for (const table of new Set(made.map(row => row.table))) if (table !== 'pages') {
    const unmarked = await engine.executeRaw<{ id: string }>(`SELECT d.id FROM unnest($2::text[]) AS d(id)
      WHERE NOT EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = $1 AND n.derived_id = d.id)`, [table, made.filter(row => row.table === table).map(row => row.id)], bounded);
    if (unmarked.length) await engine.markNeedsRederive(table, unmarked.map(row => row.id), page.source_id, null, markReason(page.id, page.hash), []);
  }
  if (!open.length) return complete;
  const waiting = new Set(open.filter(row => row.deleted).map(row => Number(row.id)));
  const failed = await stampLabels(engine, open.flatMap((row, i) => waiting.has(Number(row.id)) ? [] : [{ id: Number(row.id), source_id: row.source_id, slug: row.slug, edit: closingEdit(entries[i]!.readers) }]), batch);
  await save([...before, ...entries.map(({ pending: _, ...entry }) => waiting.has(entry.id) ? { ...entry, pending: 'waiting' as const } : failed.has(entry.id) ? { ...entry, pending: 'writing' as const } : entry)]);
  return complete && !failed.size;
}

/**
 * The records whose page is no longer deleted or has to be looked at again: a restored page (same content) opens what it
 * closed, one that is gone or replaced by a new page under its name keeps it closed. The deletions a made page now waits for.
 */
async function settleRecords(engine: BrainEngine): Promise<number[]> {
  const keys = await engine.listConfigKeys(CLOSED_PREFIX);
  if (!keys.length) return [];
  const rows = await engine.executeRaw<{ key: string; id: number | null; source_id: string; slug: string; deleted: boolean; value: string }>(`SELECT c.key, c.value, p.id, p.source_id, p.slug,
      p.deleted_at IS NOT NULL AS deleted FROM config c LEFT JOIN pages p ON $2 || p.id::text = c.key WHERE c.key = ANY($1::text[])`, [keys, CLOSED_PREFIX], bounded);
  const waiting: Array<[number, number]> = [];
  for (const row of rows) {
    const record = parsed<ClosedRecord>(row.value, { hash: null, pages: [] });
    if (row.id !== null && row.deleted) { for (const entry of record.pages) if (entry.pending) waiting.push([entry.id, Number(row.id)]); }
    else if (row.id !== null) await reopenMadeFrom(engine, row.source_id, row.slug);
    else await engine.unsetConfig(row.key);
  }
  if (!waiting.length) return [];
  const live = new Set((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE id = ANY($1::int[]) AND deleted_at IS NULL', [waiting.map(([made]) => made)], bounded)).map(row => Number(row.id)));
  return waiting.filter(([made]) => live.has(made)).map(([, origin]) => origin);
}

/** The cycle's purge phase: every closed page deleted longer ago than the window, once; `retry` counts the ones it tries again. */
export async function closeMadeFromDeletedPages(engine: BrainEngine, olderThanHours: number): Promise<{ handled: number; retry: number }> {
  assertPurgeAge(olderThanHours);
  return withoutCallerAccess(async () => {
    await readHonorAliases(engine);
    const again = await settleRecords(engine);
    const before = parsed<{ through?: string; retry?: number[] }>(await engine.getConfig(HANDLED_KEY), {});
    const deletions = async (where: string, params: unknown[]) => (await engine.executeRaw<{ id: number; source_id: string; slug: string; us: string; limited: boolean; hash: string | null }>(`SELECT p.id, p.source_id, p.slug,
        ${deletedUs('p')}::text AS us, ${readerLimitedSql('p')} AS limited, p.content_hash AS hash
      FROM pages p WHERE p.deleted_at < now() - ($1 || ' hours')::interval${where} AND ${closedSql('p')} ORDER BY p.deleted_at, p.id`, [String(Math.floor(olderThanHours)), ...params], bounded))
      .map(row => ({ ...row, id: Number(row.id), limited: row.limited === true }));
    const fresh = await deletions(` AND (${deletedUs('p')} > $2::bigint OR p.id = ANY($3::int[]))`, [before.through ?? '0', [...before.retry ?? [], ...again]]);
    // Judged against every closed deletion at once: a page private through two of them opens only when both names are free.
    const all = new Map((await deletions('', [])).map(page => [page.id, page])), lineage = new Map<number, Dependent[]>();
    for (const page of await dependentsOf(engine, [...all.values()])) lineage.set(page.origin_id, [...lineage.get(page.origin_id) ?? [], page]);
    if (!fresh.length && !lineage.size) return { handled: 0, retry: 0 };
    const batch = `closed-deletion:${randomUUID()}`, retry: number[] = [];
    let through = BigInt(before.through ?? '0');
    for (const page of new Map([...fresh, ...[...lineage.keys()].map(id => all.get(id)!)].map(page => [page.id, page])).values()) {
      if (!await closeMadeFrom(engine, page, lineage.get(page.id) ?? [], batch).catch(() => false)) retry.push(page.id);
      if (BigInt(page.us) > through) through = BigInt(page.us);
    }
    await engine.setConfig(HANDLED_KEY, JSON.stringify({ through: String(through), retry }));
    return { handled: fresh.length, retry: retry.length };
  });
}

/**
 * After a restore of the page: the labels closeMadeFrom changed for it go back, where they still are what it wrote, and its
 * marks go. A label that could not be written stays on record for the next purge phase. Another deleted page may have closed
 * the same pages first, so the next purge phase looks at every one again.
 */
export async function reopenMadeFrom(engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  await withoutCallerAccess(async () => {
    const [page] = await engine.executeRaw<{ id: number; hash: string | null }>('SELECT id, content_hash AS hash FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug], bounded);
    if (!page) return;
    const key = `${CLOSED_PREFIX}${Number(page.id)}`, record = parsed<ClosedRecord | null>(await engine.getConfig(`${CLOSED_PREFIX}${Number(page.id)}`), null);
    if (!record) return;
    if (record.hash === null || record.hash !== page.hash) { await engine.unsetConfig(key); return; }
    await engine.executeRaw('DELETE FROM needs_rederive WHERE reason = $1', [markReason(Number(page.id), page.hash)]);
    const closed = await closedEntries(engine, record.pages);
    const rows = closed.length ? await engine.executeRaw<{ id: number; source_id: string; slug: string; visibility: unknown; nobody: boolean }>(`SELECT p.id, p.source_id, p.slug, p.frontmatter->'visibility' AS visibility,
      p.frontmatter->'readable_by' = '[]'::jsonb AS nobody FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL`, [closed.map(entry => entry.id)], bounded) : [];
    const pages = rows.flatMap(row => {
      const was = closed.find(entry => entry.id === Number(row.id))!;
      if (row.visibility !== 'private' || (was.readers && row.nobody !== true)) return [];
      const edit: LabelEdit = { set: {}, remove: [] };
      for (const label of was.readers ? ['visibility', 'readable_by'] as const : ['visibility'] as const) {
        if (was[label] === undefined) edit.remove.push(label);
        else edit.set[label] = was[label] as string | string[];
      }
      return [{ id: Number(row.id), source_id: row.source_id, slug: row.slug, edit }];
    });
    const failed = await stampLabels(engine, pages, `closed-deletion-restore:${randomUUID()}`);
    if (failed.size) await engine.setConfig(key, JSON.stringify({ ...record, pages: closed.filter(entry => failed.has(entry.id)) }));
    else await engine.unsetConfig(key);
    await engine.unsetConfig(HANDLED_KEY);
  });
}
