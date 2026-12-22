/**
 * When an interrupted `gbrain migrate` may continue, and when a finished copy
 * may become the active brain (#13314, #13345). The manifest says which pages
 * an earlier run copied. That is only true for the target if it still holds
 * them, and only current if the source page has not changed since. Anything
 * else is refused; nothing here changes either brain.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { MigrateManifest } from './migrate-engine.ts';

/** One string per page: a source id never contains `::`, so a default-source slug that does carries its source id too. */
export function makeManifestKey(sourceId: string, slug: string): string {
  return sourceId === 'default' && !slug.includes('::') ? slug : `${sourceId}::${slug}`;
}

interface HeldPage { content_hash: string | null; version: string }

/** Everything `copyPageToTarget` copies for a page, as one digest per live page. */
export async function readPageVersions(engine: BrainEngine): Promise<Map<string, HeldPage>> {
  const rows = await engine.executeRaw<HeldPage & { source_id: string; slug: string }>(
    `-- chunk-visibility-ok: digest for change detection, no text leaves the database
     SELECT p.source_id, p.slug, p.content_hash, md5(concat_ws('|', p.id, p.knowledge_revision, p.content_hash, p.updated_at, p.created_at, p.ingested_at,
            md5(ROW(p.type, p.title, p.page_kind, p.source_path, p.effective_date, p.effective_date_source, p.import_filename, p.source_kind, p.source_uri, p.ingested_via, p.content_author)::text),
            md5(p.frontmatter::text),
            (SELECT md5(string_agg(t.tag, ',' ORDER BY t.tag)) FROM tags t WHERE t.page_id = p.id),
            (SELECT md5(string_agg(md5(te::text), ',' ORDER BY te.id)) FROM timeline_entries te WHERE te.page_id = p.id),
            (SELECT md5(string_agg(md5(rd::text), ',' ORDER BY rd.id)) FROM raw_data rd WHERE rd.page_id = p.id),
            (SELECT md5(string_agg(md5(ROW(c.id, c.chunk_index, c.chunk_text, c.chunk_source, c.model, c.token_count, c.embedded_at, c.embedding IS NULL, c.embedding_image IS NULL,
                      c.modality, c.language, c.symbol_name, c.symbol_type, c.start_line, c.end_line, c.parent_symbol_path, c.doc_comment, c.symbol_name_qualified)::text), ',' ORDER BY c.id))
               FROM content_chunks c WHERE c.page_id = p.id))) AS version
       FROM pages p WHERE p.deleted_at IS NULL`);
  return new Map(rows.map((row) => [makeManifestKey(row.source_id, row.slug), { content_hash: row.content_hash, version: row.version }]));
}

async function readTargetPages(target: BrainEngine): Promise<Map<string, string | null>> {
  const rows = await target.executeRaw<{ source_id: string; slug: string; content_hash: string | null }>(
    'SELECT source_id, slug, content_hash FROM pages WHERE deleted_at IS NULL');
  return new Map(rows.map((row) => [makeManifestKey(row.source_id, row.slug), row.content_hash]));
}

function differences(source: ReadonlyMap<string, HeldPage>, target: ReadonlyMap<string, string | null>, manifest: MigrateManifest) {
  const versions = manifest.page_versions ?? {};
  const body = (key: string) => source.get(key)?.content_hash;
  const otherBody = (key: string, hash: string | null) => hash !== null && body(key) != null && hash !== body(key);
  return {
    /** Copied by an earlier run, and edited or deleted on the source since. */
    changed: manifest.completed_slugs.filter((key) => source.get(key)?.version !== versions[key]),
    /** Copied by an earlier run, and no longer on the target. */
    gone: manifest.completed_slugs.filter((key) => !target.has(key)),
    /** On the target, but not written there by this migration: another page, or another body. */
    foreign: [...target].filter(([key, hash]) => !(key in versions)
      && (!source.has(key) || otherBody(key, hash))).map(([key]) => key),
    /** Copied, and given another body on the target since. */
    edited: [...target].filter(([key, hash]) => key in versions && source.get(key)?.version === versions[key] && otherBody(key, hash)).map(([key]) => key),
    missing: [...source.keys()].filter((key) => !target.has(key) || !(key in versions)),
  };
}

const examples = (keys: readonly string[]) => `${keys.slice(0, 3).map((key) => `"${key}"`).join(', ')}${keys.length > 3 ? ', ...' : ''}`;

/**
 * Whether a run may continue on this target. A target that holds none of the
 * copied pages is a new one: the run starts fresh, and the ordinary non-empty
 * check applies. A refusal leaves both brains as they are; `--force` or an
 * empty target starts the copy over.
 */
export async function checkResume(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<{ manifest: MigrateManifest | null; refusal: string | null }> {
  const held = await readTargetPages(target), completed = manifest.completed_slugs;
  if (completed.length > 0 && !completed.some((key) => held.has(key))) {
    console.log('The target no longer holds any page the previous run copied. Starting fresh.');
    return { manifest: null, refusal: null };
  }
  const refuse = (refusal: string) => ({ manifest, refusal: `Cannot continue the interrupted migration: ${refusal}` });
  if (completed.length > 0 && !manifest.page_versions) return refuse('an older gbrain version started it and did not record which version of each page it copied.');
  const pages = await readPageVersions(source), { edited, gone, ...rest } = differences(pages, held, manifest);
  // A page that failed halfway still holds the body this migration wrote; the source may have been corrected since.
  const failed = rest.foreign.filter((key) => manifest.failed_pages?.[key] && held.get(key) === manifest.failed_pages[key]);
  const foreign = rest.foreign.filter((key) => !failed.includes(key)), changed = [...rest.changed, ...failed.filter((key) => !pages.has(key))];
  if (foreign.length > 0) return refuse(`the target has ${foreign.length} page(s) it did not copy: ${examples(foreign)}. Save them first if you need them.`);
  if (edited.length > 0) return refuse(`${edited.length} page(s) were edited on the target: ${examples(edited)}. Save them first if you need them.`);
  if (gone.length > 0) return refuse(`${gone.length} copied page(s) are no longer on the target: ${examples(gone)}.`);
  if (changed.length > 0) return refuse(`${changed.length} copied page(s) were edited or deleted on the source since: ${examples(changed)}.`);
  return { manifest, refusal: null };
}

/** Whether the target holds every source page as it is now, and nothing else. Prints what differs. */
export async function targetIsCurrent(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<boolean> {
  const { foreign, edited, missing, changed } = differences(await readPageVersions(source), await readTargetPages(target), manifest);
  const parts = [[missing, 'not on the target'], [changed, 'edited or deleted on the source during the copy'], [[...foreign, ...edited], 'different on the target']] as const;
  if (parts.every(([keys]) => keys.length === 0)) return true;
  console.error('\nThe active engine was NOT switched: the target does not match the source.');
  for (const [keys, label] of parts) if (keys.length > 0) console.error(`  ${keys.length} page(s) ${label}: ${examples(keys)}`);
  console.error('Stop other programs that write to this brain, then run the migration again.');
  return false;
}
