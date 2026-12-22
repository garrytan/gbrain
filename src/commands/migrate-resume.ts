/**
 * What an interrupted `gbrain migrate` may skip when it runs again (#13314,
 * #13345). The manifest says which pages the earlier run copied. That is only
 * true for the target if the page is still there, and only current if the
 * source page has not changed since.
 */
import type { BrainEngine } from '../core/engine.ts';
import { withReservedConfigWrite } from '../core/config-snapshot.ts';
import { normalizeSlug } from '../core/utils.ts';
import { readMigrationConfigRows } from './migrate-files.ts';
import type { MigrateManifest, MigratePageRef } from './migrate-engine.ts';

export function manifestKey(page: MigratePageRef): string {
  return page.source_id === 'default' ? page.slug : `${page.source_id}::${page.slug}`;
}

/**
 * A version of each live source page and the rows copied with it. A source
 * whose schema cannot answer yields no versions, so every page is copied.
 */
export async function readPageVersions(source: BrainEngine): Promise<Map<string, string>> {
  const rows = await source.executeRaw<{ source_id: string; slug: string; version: string }>(
    `SELECT p.source_id, p.slug, left(md5(concat_ws('|', md5(p::text),
            (SELECT string_agg(t.tag, ',' ORDER BY t.tag) FROM tags t WHERE t.page_id = p.id),
            (SELECT string_agg(md5(te::text), ',' ORDER BY te.id) FROM timeline_entries te WHERE te.page_id = p.id),
            (SELECT string_agg(md5(rd::text), ',' ORDER BY rd.id) FROM raw_data rd WHERE rd.page_id = p.id),
            (SELECT string_agg(md5(concat_ws(',', c.id, c.chunk_index, md5(c.chunk_text), c.model, c.embedded_at)), ',' ORDER BY c.id)
               FROM content_chunks c WHERE c.page_id = p.id))), 16) AS version
       FROM pages p WHERE p.deleted_at IS NULL`).catch(() => []);
  return new Map(rows.map((row) => [manifestKey(row), row.version]));
}

/**
 * Whether the target is still the one the manifest describes. A target that
 * holds none of the copied pages is a new one: the run starts fresh, and the
 * ordinary non-empty guard applies. A page this migration cannot have written
 * (not on the source, not in the manifest) exists nowhere else, so refuse.
 */
export async function checkResumeTarget(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<{ manifest: MigrateManifest | null; refusal: string | null }> {
  const onTarget = (await target.listAllPageRefs()).map(manifestKey);
  const ours = new Set(manifest.completed_slugs);
  if (ours.size > 0 && !onTarget.some((key) => ours.has(key))) {
    console.log('The target no longer holds any page the previous run copied. Starting fresh.');
    return { manifest: null, refusal: null };
  }
  for (const page of await source.listAllPageRefs()) {
    ours.add(manifestKey(page));
    // An older copier stored a normalized spelling; filterRemainingMigrationPages explains that case itself.
    ours.add(manifestKey({ ...page, slug: normalizeSlug(page.slug) }));
  }
  const foreign = onTarget.filter((key) => !ours.has(key));
  return { manifest, refusal: foreign.length === 0 ? null : `Target brain has ${foreign.length} page(s) this migration did not copy, for example "${foreign[0]}".` };
}

/**
 * Filter `allPages` down to pages still needing copy on resume.
 * For any v3 manifest entry whose slug differs from `normalizeSlug(slug)`
 * (legacy uppercase or non-NFC spelling), verify the exact stored spelling
 * exists on `targetEngine` before skipping: an older copier normalized the
 * target row while recording the source spelling in `completed_slugs`.
 */
export async function filterRemainingMigrationPages(
  targetEngine: BrainEngine,
  allPages: readonly MigratePageRef[],
  completedSet: ReadonlySet<string>,
): Promise<MigratePageRef[]> {
  const remaining: MigratePageRef[] = [];
  const legacyCompleted: MigratePageRef[] = [];
  for (const p of allPages) {
    if (!completedSet.has(manifestKey(p))) remaining.push(p);
    else if (p.slug !== normalizeSlug(p.slug)) legacyCompleted.push(p);
  }
  if (legacyCompleted.length > 0 && typeof targetEngine.listAllPageRefs === 'function') {
    const sourceKeys = new Set(allPages.map(p => manifestKey(p)));
    const existing = new Set(
      (await targetEngine.listAllPageRefs()).map(r => manifestKey(r)),
    );
    for (const p of legacyCompleted) {
      if (existing.has(manifestKey(p))) continue;
      const normKey = manifestKey({ ...p, slug: normalizeSlug(p.slug) });
      if (existing.has(normKey) && !sourceKeys.has(normKey)) {
        throw new Error(
          `Incompatible migration resume: target already holds normalized slug "${normalizeSlug(p.slug)}" for source page "${p.slug}" (source "${p.source_id}") from an older copier. Re-run with --force to rebuild a clean target.`,
        );
      }
      remaining.push(p);
    }
  }
  return remaining;
}

/**
 * The pages this run copies: all but those the target still holds in the
 * version the source has now. Target copies that are out of date go first,
 * with their tags, chunks, timeline and raw data, so a new copy starts clean.
 * Only then does the manifest forget them: a run stopped in between still
 * knows they are its own. The caller saves the manifest.
 */
export async function planResume(target: BrainEngine, manifest: MigrateManifest, allPages: readonly MigratePageRef[], versions: ReadonlyMap<string, string>): Promise<{ pages: MigratePageRef[]; unchanged: Set<string> }> {
  const completed = new Set(manifest.completed_slugs);
  const remaining = new Set(await filterRemainingMigrationPages(target, allPages, completed));
  const targetPages = await target.listAllPageRefs();
  const onTarget = new Set(targetPages.map(manifestKey));
  const unchanged = new Set<string>();
  const pages = allPages.filter((page) => {
    const key = manifestKey(page), version = versions.get(key);
    if (remaining.has(page) || version === undefined || manifest.page_versions?.[key] !== version || !onTarget.has(key)) return true;
    unchanged.add(key);
    return false;
  });
  const outdated = new Set([...completed, ...pages.map(manifestKey)].filter((key) => !unchanged.has(key)));
  const drop = targetPages.filter((page) => outdated.has(manifestKey(page)));
  for (let i = 0; i < drop.length; i += 500) {
    await target.executeRaw(
      `DELETE FROM pages p USING jsonb_to_recordset($1::text::jsonb) AS r(source_id text, slug text)
        WHERE p.source_id = r.source_id AND p.slug = r.slug`,
      [JSON.stringify(drop.slice(i, i + 500).map(({ source_id, slug }) => ({ source_id, slug })))]);
  }
  manifest.completed_slugs = [...unchanged];
  manifest.page_versions = Object.fromEntries([...unchanged].map((key) => [key, versions.get(key)!]));
  return { pages, unchanged };
}

/**
 * Settings an earlier run copied take the value the source has now, or go if
 * the source no longer has them. Left as they were, they look like settings
 * of the target's own that differ from the source, and block the attachments.
 */
export async function refreshCopiedConfig(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<void> {
  if (!manifest.config_keys?.length) return;
  const current = new Map((await readMigrationConfigRows(source)).map((row) => [row.key, row.value]));
  await withReservedConfigWrite(async () => {
    for (const key of manifest.config_keys!) {
      const value = current.get(key);
      if (value === undefined) await target.unsetConfig(key);
      else await target.setConfig(key, value);
    }
  });
}

/** Prints how the two brains' page lists differ, and returns whether they are the same. */
export async function holdSamePages(source: BrainEngine, target: BrainEngine): Promise<boolean> {
  const onSource = new Set((await source.listAllPageRefs()).map(manifestKey));
  const onTarget = new Set((await target.listAllPageRefs()).map(manifestKey));
  const missing = [...onSource].filter((key) => !onTarget.has(key));
  const extra = [...onTarget].filter((key) => !onSource.has(key));
  if (missing.length === 0 && extra.length === 0) return true;
  console.error('\nThe active engine was NOT switched: the source changed during the copy, so the two brains hold different pages.');
  for (const [label, keys] of [['only on the source', missing], ['only on the target', extra]] as const) {
    if (keys.length > 0) console.error(`  ${keys.length} ${label}: ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', ...' : ''}`);
  }
  console.error('Run the same command again. It copies only what changed.');
  return false;
}
