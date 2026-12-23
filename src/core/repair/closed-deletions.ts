/**
 * What GBrain made from a closed page stays at least as closed after that page is deleted. A deleted page is stored until
 * somebody deletes it for good, so nothing here waits for its purge: once it passes the retention window, the cycle's purge
 * phase closes what a purge of it would hide (the `derivation_inputs` walk).
 *   - Pages get the label `private`, and no readers when the page was limited to some (repair/origin-carry.ts stampLabels).
 *     The owner still reads them and can open them again; each is closed once for each deleted page.
 *   - Takes, facts and timeline entries on other pages carry no label: they get the `needs_rederive` mark a purge gives
 *     them, which hides them and changes no row.
 * The labels each page had are kept under a config key of the deleted page, so restore_page puts them back.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { assertPurgeAge } from '../engine-errors.ts';
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { readReferencedPageDerivationInputs } from '../facts/derived-page-purge.ts';
import type { LabelEdit } from '../persistence/label-edit.ts';
import { originAllowedSql, privacyPartSql, readHonorAliases, withoutCallerAccess } from '../search/private-visibility.ts';
import { closingEdit, stampLabels, type Origin } from './origin-carry.ts';
import { readerLimitedSql } from './private-labels.ts';

const bounded = { timeoutMs: 120_000, jitOff: true, prepare: false };
/** The purge phase's own state, not settings: the newest deletion handled with the pages to try again, and per deleted page what it closed. */
const HANDLED_KEY = 'purge.closed_deletions.handled';
const CLOSED_PREFIX = 'purge.closed_deletions.page.';
const markReason = (pageId: number) => `closed page deleted:${pageId}`;
/** A page closed to somebody who may read the brain: private by its own label or lineage, or limited to some readers. */
const closedSql = (alias: string) => `(NOT ${privacyPartSql(alias)} OR ${readerLimitedSql(alias)})`;
const deletedUs = (alias: string) => `floor(extract(epoch FROM ${alias}.deleted_at)*1000000)::bigint`;

interface ClosedPage { id: number; readers: boolean; visibility?: unknown; readable_by?: unknown }
const closedKey = (pageId: number) => `${CLOSED_PREFIX}${pageId}`;
const parsed = <T>(saved: string | null | undefined, empty: T): T => saved ? JSON.parse(saved) as T : empty;

/** Closes what was made from one deleted page; false when something is left to do. */
async function closeMadeFrom(engine: BrainEngine, page: Origin & { limited: boolean }, batch: string): Promise<boolean> {
  const { inputs, truncated } = await readReferencedPageDerivationInputs(engine, page.source_id, page.slug, page.id, { includeUnfencedAbout: true });
  const walk = await derivedRowsFrom(engine, [{ table: 'pages', id: page.id }, ...inputs],
    { limit: 10_000, excludeOwnOf: { sourceId: page.source_id, slugs: [page.slug], pageIds: [page.id], includeUnfencedAbout: true } });
  const complete = !truncated && !walk.truncated;
  const own = new Set(inputs.map(input => `${input.table}:${input.id}`));
  const made = walk.rows.filter(row => /^\d{1,18}$/.test(row.id) && !own.has(`${row.table}:${row.id}`));
  for (const table of new Set(made.map(row => row.table))) if (table !== 'pages') {
    const unmarked = await engine.executeRaw<{ id: string }>(`SELECT d.id FROM unnest($2::text[]) AS d(id)
      WHERE NOT EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = $1 AND n.derived_id = d.id)`, [table, made.filter(row => row.table === table).map(row => row.id)], bounded);
    if (unmarked.length) await engine.markNeedsRederive(table, unmarked.map(row => row.id), page.source_id, null, markReason(page.id), []);
  }
  const key = closedKey(page.id), before = parsed<ClosedPage[]>(await engine.getConfig(`${CLOSED_PREFIX}${page.id}`), []), once = new Set(before.map(entry => entry.id));
  const ids = made.filter(row => row.table === 'pages').map(row => Number(row.id)).filter(id => !once.has(id));
  if (!ids.length) return complete;
  const open = await engine.executeRaw<{ id: number; source_id: string; slug: string; visibility: unknown; readable_by: unknown }>(`SELECT p.id, p.source_id, p.slug,
      p.frontmatter->'visibility' AS visibility, p.frontmatter->'readable_by' AS readable_by FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL
      AND (${privacyPartSql('p')} OR ($2::boolean AND ${originAllowedSql('p')} AND gbrain_access_readers(p.frontmatter) IS DISTINCT FROM ARRAY['!nobody'])) ORDER BY p.id`,
  [ids, page.limited], bounded);
  if (!open.length) return complete;
  const entry = (row: typeof open[number]): ClosedPage => ({ id: Number(row.id), readers: page.limited, ...(row.visibility != null ? { visibility: row.visibility } : {}), ...(row.readable_by != null ? { readable_by: row.readable_by } : {}) });
  await engine.setConfig(key, JSON.stringify([...before, ...open.map(entry)]));
  const failed = await stampLabels(engine, open.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug, edit: closingEdit(page.limited) })), batch);
  if (failed.size) await engine.setConfig(key, JSON.stringify([...before, ...open.filter(row => !failed.has(Number(row.id))).map(entry)]));
  return complete && !failed.size;
}

/** The cycle's purge phase: every closed page deleted longer ago than the window, once; `retry` counts the ones it tries again. */
export async function closeMadeFromDeletedPages(engine: BrainEngine, olderThanHours: number): Promise<{ handled: number; retry: number }> {
  assertPurgeAge(olderThanHours);
  return withoutCallerAccess(async () => {
    await readHonorAliases(engine);
    const kept = await engine.listConfigKeys(CLOSED_PREFIX);
    if (kept.length) {
      const gone = await engine.executeRaw<{ key: string }>(`SELECT k.key FROM unnest($1::text[]) AS k(key)
        WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE $2 || p.id::text = k.key AND p.deleted_at IS NOT NULL)`, [kept, CLOSED_PREFIX], bounded);
      for (const { key } of gone) await engine.unsetConfig(key);
    }
    const before = parsed<{ through?: string; retry?: number[] }>(await engine.getConfig(HANDLED_KEY), {});
    const pages = await engine.executeRaw<{ id: number; source_id: string; slug: string; us: string; limited: boolean }>(`SELECT p.id, p.source_id, p.slug, ${deletedUs('p')}::text AS us, ${readerLimitedSql('p')} AS limited
      FROM pages p WHERE p.deleted_at < now() - ($1 || ' hours')::interval AND (${deletedUs('p')} > $2::bigint OR p.id = ANY($3::int[])) AND ${closedSql('p')} ORDER BY p.deleted_at, p.id`,
    [String(Math.floor(olderThanHours)), before.through ?? '0', before.retry ?? []], bounded);
    if (!pages.length) return { handled: 0, retry: 0 };
    const batch = `closed-deletion:${randomUUID()}`, retry: number[] = [];
    let through = BigInt(before.through ?? '0');
    for (const row of pages) {
      const page = { id: Number(row.id), source_id: row.source_id, slug: row.slug, limited: row.limited === true };
      if (!await closeMadeFrom(engine, page, batch).catch(() => false)) retry.push(page.id);
      if (BigInt(row.us) > through) through = BigInt(row.us);
    }
    await engine.setConfig(HANDLED_KEY, JSON.stringify({ through: String(through), retry }));
    return { handled: pages.length, retry: retry.length };
  });
}

/**
 * After restore_page: the labels closeMadeFrom changed for this page go back, where they still are what it wrote, and its
 * marks go. Another deleted page may have closed the same pages first, so the next purge phase looks at every one again.
 */
export async function reopenMadeFrom(engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  await withoutCallerAccess(async () => {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug], bounded);
    if (!page) return;
    const closed = parsed<ClosedPage[]>(await engine.getConfig(`${CLOSED_PREFIX}${Number(page.id)}`), []);
    const marks = await engine.executeRaw('DELETE FROM needs_rederive WHERE reason = $1 RETURNING derived_id', [markReason(Number(page.id))]);
    if (!closed.length && !marks.length) return;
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
    await stampLabels(engine, pages, `closed-deletion-restore:${randomUUID()}`);
    await engine.unsetConfig(closedKey(Number(page.id)));
    await engine.unsetConfig(HANDLED_KEY);
  });
}
