import { createHash } from 'node:crypto';
import { withReservedConfigWrite } from '../core/config-snapshot.ts';
import type { BrainEngine } from '../core/engine.ts';
import { ACCESS_RESTRICTIONS_KEY, SERVES_DERIVED_KEY, SERVES_SINCE_KEY } from '../core/search/private-visibility.ts';
import { readMigrationConfigRows, tableColumns } from './migrate-files.ts';
import { COPY_RUN_KEY } from './migrate-takes.ts';

export const MIGRATE_CONFIG_ENGINE_LOCAL_KEYS: ReadonlySet<string> = new Set([
  'engine',
  'version',
  'schema.replay_fingerprint',
  'embedding_columns',
  'search_embedding_column',
  COPY_RUN_KEY,
]);

/** What a run left on the target, so the next one can tell its own copies from what was added or changed there. Kept in the manifest. */
export interface CopiedRecord {
  /** Settings copied so far, each with a digest of its value. `--force` carries them over, because it keeps the target's settings. */
  settings?: Array<[key: string, value: string]>;
  /** Old page names copied so far. */
  slug_aliases?: Array<[sourceId: string, alias: string, canonical: string]>;
  /** The trust level of every fact on the target once the facts were copied, in one digest. */
  fact_trust?: string;
  /** The trust level each page was given on the target since it was last written there, so a level that was set there itself stands out. */
  page_trust?: Record<string, string>;
  /** How far the source trusted each page just before that, in one digest. */
  page_levels?: string;
  /** Per page, a digest of its links and event entries on the target once they were copied. */
  linked_rows?: Record<string, string>;
}

/** The target derives these from its own rows, and a brain that once had them set keeps them. */
const DERIVED_SETTINGS: ReadonlySet<string> = new Set([ACCESS_RESTRICTIONS_KEY, SERVES_DERIVED_KEY, SERVES_SINCE_KEY]);

/**
 * Copy every DB-plane config row except the engine-local denylist above.
 * Subsumes the old 3-key allowlist (embedding_model / embedding_dimensions /
 * chunk_strategy — schema metadata recording what the schema was sized
 * with); those still copy, now alongside everything else. The reserved agent-policy
 * rows (an owner approval checks its own digest) copy unchanged too.
 * A setting in `copied` that this brain no longer has is removed from the target, unless its value was changed there. `record` gets the new
 * list before anything is copied, and again once those are gone.
 */
export async function copyMigrationConfig(
  source: BrainEngine,
  target: BrainEngine,
  copied: NonNullable<CopiedRecord['settings']> = [],
  record: (settings: NonNullable<CopiedRecord['settings']>) => void = () => {},
): Promise<{ copied: number; skipped: string[] }> {
  const rows = await readMigrationConfigRows(source), here = new Set(rows.map(row => row.key));
  const skipped = rows.map(row => row.key).filter(key => MIGRATE_CONFIG_ENGINE_LOCAL_KEYS.has(key));
  const own = rows.filter(row => !MIGRATE_CONFIG_ENGINE_LOCAL_KEYS.has(row.key));
  const now = own.map((row): [string, string] => [row.key, digest(row.value)]), removed = copied.filter(([key]) => !here.has(key));
  record([...now, ...removed]);
  await withReservedConfigWrite(async () => {
    for (const row of own) await target.setConfig(row.key, row.value);
    if (removed.length === 0) return;
    const there = new Map((await readMigrationConfigRows(target)).map(row => [row.key, digest(row.value)]));
    for (const [key, value] of removed) if (there.get(key) === value && !DERIVED_SETTINGS.has(key)) await target.unsetConfig(key);
  });
  record(now);
  return { copied: own.length, skipped };
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

/** Takes old page names off the target that an earlier run copied and this brain no longer has, unless they lead elsewhere there now. Returns the names it has now, for the next run. */
export async function dropRemovedAliases(source: BrainEngine, target: BrainEngine, copied: NonNullable<CopiedRecord['slug_aliases']> = []): Promise<NonNullable<CopiedRecord['slug_aliases']>> {
  if ((await tableColumns(source, 'slug_aliases')).length === 0) return [];
  const now = (await source.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string }>('SELECT source_id, alias_slug, canonical_slug FROM slug_aliases ORDER BY 1, 2'))
    .map((row): [string, string, string] => [row.source_id, row.alias_slug, row.canonical_slug]);
  const here = new Set(now.map(([sourceId, alias]) => JSON.stringify([sourceId, alias])));
  const removed = copied.filter(([sourceId, alias]) => !here.has(JSON.stringify([sourceId, alias])));
  if (removed.length > 0) {
    await target.executeRaw(`DELETE FROM slug_aliases a USING jsonb_array_elements($1::text::jsonb) AS r(name)
      WHERE a.source_id = r.name->>0 AND a.alias_slug = r.name->>1 AND a.canonical_slug = r.name->>2`, [JSON.stringify(removed)]);
  }
  return now;
}

/** What every run deletes from the target and copies again: links, and the timeline entries that belong to an event page. One digest per row, the same on both sides. */
const LINKED_ROWS = `
  SELECT f.source_id, f.slug, md5(jsonb_build_array('link', t.source_id, t.slug, l.link_type, l.link_source, COALESCE(l.context, ''), o.source_id, o.slug, l.origin_field)::text) AS row
    FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id
  UNION ALL
  SELECT p.source_id, p.slug, md5(jsonb_build_array('entry', e.source_id, e.slug, te.date::text, te.source, te.summary, COALESCE(te.detail, ''))::text) AS row
    FROM timeline_entries te JOIN pages p ON p.id = te.page_id LEFT JOIN pages e ON e.id = te.event_page_id
   WHERE te.event_page_id IS NOT NULL OR te.source LIKE 'life-chronicle:event:%'`;

type PageKey = (sourceId: string, slug: string) => string;

/** The digest of each target page's links and event entries, for `CopiedRecord.linked_rows`. */
export async function linkedRows(target: BrainEngine, key: PageKey): Promise<Record<string, string>> {
  const pages = await target.executeRaw<{ source_id: string; slug: string; digest: string }>(
    `SELECT source_id, slug, md5(string_agg(row, ',' ORDER BY row)) AS digest FROM (${LINKED_ROWS}) r GROUP BY source_id, slug`);
  return Object.fromEntries(pages.map(page => [key(page.source_id, page.slug), page.digest]));
}

/**
 * Why a retry may not copy the links and event entries again, or null: a page has some on the target that this brain
 * doesn't have and that the earlier run didn't leave there, and that may be the only copy.
 */
export async function addedLinkedRows(source: BrainEngine, target: BrainEngine, left: Readonly<Record<string, string>> = {}, key: PageKey): Promise<{ why: string } | null> {
  const now = await linkedRows(target, key), touched = Object.keys(now).filter(page => !Object.hasOwn(left, page) || left[page] !== now[page]);
  if (touched.length === 0) return null;
  const changed = new Set(touched), read = async (engine: BrainEngine) => (await engine.executeRaw<{ source_id: string; slug: string; row: string }>(LINKED_ROWS))
    .map(row => ({ page: key(row.source_id, row.slug), row: row.row })).filter(row => changed.has(row.page));
  const here = new Set((await read(source)).map(row => `${row.page} ${row.row}`));
  const added = (await read(target)).filter(row => !here.has(`${row.page} ${row.row}`));
  if (added.length === 0) return null;
  return { why: `The new database has ${added.length} link(s) or event entries that this brain doesn't have, such as on ${added[0]!.page}. Copying them again would lose those.` };
}
