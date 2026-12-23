/**
 * When an interrupted `gbrain migrate` may continue, and when a finished copy
 * may become the active brain (#13314, #13345). The manifest says which pages
 * an earlier run copied. That is only true for the target if it still holds
 * them, and only current if the source page has not changed since. Anything
 * else is refused; nothing here changes either brain.
 */
import type { BrainEngine } from '../core/engine.ts';
import { leftoverSetting, tableColumns } from './migrate-files.ts';
import type { MigrateManifest, MigratePageRef } from './migrate-engine.ts';

/** One string per page: a source id never contains `::`, so a default-source slug that does carries its source id too. */
export function makeManifestKey(sourceId: string, slug: string): string {
  return sourceId === 'default' && !slug.includes('::') ? slug : `${sourceId}::${slug}`;
}

/**
 * `version`: everything the copier reads for a source page. The rest reads the
 * same on both engines: `body`, the content hash; `state`, the page row; and
 * `rows`, its tags, plain dated entries, raw data and chunk texts.
 */
interface PageDigest { version: string; body: string | null; state: string; rows: string[] }

const EPOCH = (column: string) => `extract(epoch FROM date_trunc('milliseconds', ${column}))`;

async function readPages(engine: BrainEngine, side: 'source' | 'target', ref?: MigratePageRef): Promise<Map<string, PageDigest>> {
  const version = side === 'target' ? `''` : `md5(concat_ws('|', p.id, p.knowledge_revision, ${EPOCH('p.ingested_at')}, ${EPOCH('p.effective_date')},
            md5(ROW(p.page_kind, p.source_path, p.effective_date_source, p.import_filename, p.source_kind, p.source_uri, p.ingested_via, p.content_author)::text),
            (SELECT md5(string_agg(md5(te::text), ',' ORDER BY te.id)) FROM timeline_entries te WHERE te.page_id = p.id),
            -- chunk-visibility-ok: digest for change detection, no text leaves the database
            (SELECT md5(string_agg(md5(ROW(c.id, c.chunk_index, c.chunk_text, c.chunk_source, c.model, c.token_count, md5(c.embedding::text), md5(c.embedding_image::text),
                      c.modality, c.language, c.symbol_name, c.symbol_type, c.start_line, c.end_line, c.parent_symbol_path, c.doc_comment, c.symbol_name_qualified)::text), ',' ORDER BY c.id))
               FROM content_chunks c WHERE c.page_id = p.id)))`;
  const rows = await engine.executeRaw<{ source_id: string; slug: string; version: string; body: string | null; state: string; rows: string | null }>(
    `SELECT p.source_id, p.slug, ${version} AS version, p.content_hash AS body,
            md5(concat_ws('|', ${EPOCH('p.updated_at')}, ${EPOCH('p.created_at')}, md5(p.type), md5(p.title), md5(p.frontmatter::text))) AS state,
            (SELECT string_agg(r.digest, ',' ORDER BY r.digest) FROM (
               SELECT 't' || md5(t.tag) AS digest FROM tags t WHERE t.page_id = p.id
               UNION ALL SELECT 'd' || md5(concat_ws('|', te.date, te.source, te.summary, te.detail)) FROM timeline_entries te
                WHERE te.page_id = p.id AND te.event_page_id IS NULL AND te.source NOT LIKE 'life-chronicle:event:%'
               UNION ALL SELECT 'r' || md5(concat_ws('|', rd.source, rd.data::text)) FROM raw_data rd WHERE rd.page_id = p.id
               -- chunk-visibility-ok: digest for change detection, no text leaves the database
               UNION ALL SELECT 'c' || md5(concat_ws('|', c.chunk_index, c.chunk_source, c.chunk_text)) FROM content_chunks c WHERE c.page_id = p.id) r) AS rows
       FROM pages p WHERE p.deleted_at IS NULL${ref ? ' AND p.source_id = $1 AND p.slug = $2' : ''}`, ref ? [ref.source_id, ref.slug] : []);
  return new Map(rows.map((row) => [makeManifestKey(row.source_id, row.slug), { version: row.version, body: row.body, state: row.state, rows: row.rows?.split(',') ?? [] }]));
}

/** What stays as it was copied. The chunks are left out: the target rebuilds them before the switch. */
const landed = (page: PageDigest) => [page.body, page.state, ...page.rows.filter((row) => !row.startsWith('c'))].join(',');

/** The version of every live source page. Read before the copy, so a later edit shows as a change. */
export async function readPageVersions(source: BrainEngine): Promise<Map<string, string>> {
  return new Map([...await readPages(source, 'source')].map(([key, page]) => [key, page.version + landed(page)]));
}

/** Records a copied page: the source version it was copied from, and what is on the target now. */
export async function recordCopiedPage(target: BrainEngine, manifest: MigrateManifest, ref: MigratePageRef, versions: ReadonlyMap<string, string>): Promise<void> {
  const key = makeManifestKey(ref.source_id, ref.slug), version = versions.get(key), held = (await readPages(target, 'target', ref)).get(key);
  manifest.completed_slugs.push(key);
  if (version && held) (manifest.copied_pages ??= []).push([key, digest(version), digest(landed(held))]);
}

const digest = (value: string) => new Bun.CryptoHasher('md5').update(value).digest('hex');

const examples = (keys: readonly string[]) => `${keys.slice(0, 3).map((key) => `"${key}"`).join(', ')}${keys.length > 3 ? ', ...' : ''}`;

/** What stands between the recorded copy and the two brains as they are now. */
async function differences(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest) {
  const onSource = await readPages(source, 'source'), onTarget = await readPages(target, 'target');
  const copied = new Map((manifest.copied_pages ?? []).map(([key, version, held]) => [key, { version, held }]));
  const current = (key: string) => { const page = onSource.get(key); return page !== undefined && copied.get(key)?.version === digest(page.version + landed(page)); };
  /** A run stopped halfway through a page leaves the start of its copy: the same page row, and nothing the source page lacks. */
  const startOfCopy = (key: string, page: PageDigest) => {
    const from = onSource.get(key);
    return from !== undefined && from.state === page.state && (from.body === null || from.body === page.body) && page.rows.every((row) => from.rows.includes(row));
  };
  return {
    onSource, onTarget, copied,
    changed: manifest.completed_slugs.filter((key) => !current(key)),
    gone: manifest.completed_slugs.filter((key) => !onTarget.has(key)),
    edited: [...onTarget].filter(([key, page]) => copied.has(key) && copied.get(key)!.held !== digest(landed(page))).map(([key]) => key),
    foreign: [...onTarget].filter(([key, page]) => !copied.has(key) && !startOfCopy(key, page)).map(([key]) => key),
  };
}

/** The links and the event entries of the timeline, which the copier removes from the target and copies again on every run. */
const REFILLED_BY_PAGE = {
  links: `SELECT md5(json_build_array(f.source_id, f.slug, t.source_id, t.slug, l.link_type, l.link_source, COALESCE(l.context, ''), o.source_id, o.slug, l.origin_field)::text) AS name
            FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id`,
  timeline_entries: `SELECT md5(json_build_array(p.source_id, p.slug, e.source_id, e.slug, te.date::text, te.source, te.summary, COALESCE(te.detail, ''))::text) AS name
            FROM timeline_entries te JOIN pages p ON p.id = te.page_id LEFT JOIN pages e ON e.id = te.event_page_id
           WHERE te.event_page_id IS NOT NULL OR te.source LIKE 'life-chronicle:event:%'`,
};

/** Set by the target itself: its page ids, the time of its own last write, and vectors, which can have another size there. */
const TARGET_OWN_COLUMNS: ReadonlySet<string> = new Set(['page_id', 'last_written_at', 'embedding']);

/** What the copier can leave where the source has something else: the target's triggers reset who wrote a fact, and `superseded_by` is filled in last. */
const LEFT_BY_COPY: Readonly<Record<string, string | null>> = {
  trust_tier: 'unknown', write_origin: null, last_write_request_id: null, last_write_principal_kind: null, last_write_principal_id: null, superseded_by: null,
};
/** The columns of `files` that the copier fills in when the source has none: any time, but only empty metadata. */
const FILLED_BY_COPY: Readonly<Record<string, (held: string | null) => boolean>> = { metadata: (held) => held === '{}', created_at: () => true };
const asCopied = (column: string, held: string | null, from: string | null) =>
  held === from || (column in LEFT_BY_COPY && held === LEFT_BY_COPY[column]) || (from === null && FILLED_BY_COPY[column]?.(held) === true);

const plain = (value: unknown) => value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** What the target would lose if the copier refilled its tables now: the first kind of row that the source does not have in the same form. */
async function targetOnlyRows(source: BrainEngine, target: BrainEngine): Promise<string | null> {
  const message = (table: string, rows: number) => `the target's ${table} table has ${rows} row(s) that are not on the source or differ from it.`;
  for (const table of ['facts', 'open_loops', 'loop_suppressions', 'files']) {
    const onSource = new Set(await tableColumns(source, table));
    const columns = (await tableColumns(target, table)).filter((column) => onSource.has(column) && !TARGET_OWN_COLUMNS.has(column));
    if (columns.length === 0) continue;
    const read = async (engine: BrainEngine) => (await engine.executeRaw<Record<string, unknown>>(`SELECT ${columns.map((column) => `"${column}"`).join(', ')} FROM ${table}`))
      .map((row) => columns.map((column) => plain(row[column])));
    const held = await read(target);
    if (held.length === 0) continue;
    const fixed = columns.map((column) => !(column in LEFT_BY_COPY) && !(column in FILLED_BY_COPY));
    const name = (row: Array<string | null>) => JSON.stringify(row.filter((_value, i) => fixed[i]));
    const from = Map.groupBy(await read(source), name);
    const rows = held.filter((row) => !from.get(name(row))?.some((other) => columns.every((column, i) => asCopied(column, row[i], other[i])))).length;
    if (rows > 0) return message(table, rows);
  }
  for (const [table, sql] of Object.entries(REFILLED_BY_PAGE)) {
    const read = async (engine: BrainEngine) => (await engine.executeRaw<{ name: string }>(sql)).map((row) => row.name);
    const held = await read(target), from = new Set(held.length === 0 ? [] : await read(source)), rows = held.filter((row) => !from.has(row)).length;
    if (rows > 0) return message(table, rows);
  }
  return null;
}

/**
 * Whether a run may continue on this target. A target that holds no page of
 * the earlier run is a new one: the run starts fresh, and the ordinary
 * non-empty check applies. A refusal leaves both brains as they are; `--force`
 * or an empty target starts the copy over.
 */
export async function checkResume(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<{ manifest: MigrateManifest | null; refusal: string | null }> {
  const refuse = (refusal: string) => ({ manifest, refusal: `Cannot continue the interrupted migration: ${refusal} If the target holds anything you need, save it first.` });
  const targetOnly = await targetOnlyRows(source, target);
  if (targetOnly !== null) return refuse(targetOnly);
  const completed = manifest.completed_slugs, { onTarget, foreign, edited, gone, changed } = await differences(source, target, manifest);
  if (onTarget.size === 0 || (completed.length > 0 && gone.length === completed.length)) {
    if (completed.length > 0) console.log('The target no longer holds any page the previous run copied. Starting fresh.');
    return { manifest: null, refusal: null };
  }
  if (!manifest.copied_pages) return refuse('an older gbrain version started it and did not record which version of each page it copied.');
  if (edited.length > 0) return refuse(`${edited.length} copied page(s) were edited on the target: ${examples(edited)}.`);
  if (gone.length > 0) return refuse(`${gone.length} copied page(s) are no longer on the target: ${examples(gone)}.`);
  if (changed.length > 0) return refuse(`${changed.length} copied page(s) were edited or deleted on the source since: ${examples(changed)}.`);
  if (foreign.length > 0) return refuse(`the target has ${foreign.length} page(s) that differ from the source or are not on it: ${examples(foreign)}.`);
  return { manifest, refusal: null };
}

/** Whether the target holds every source page as it is now, and nothing else. Prints what differs. */
export async function targetIsCurrent(source: BrainEngine, target: BrainEngine, manifest: MigrateManifest): Promise<boolean> {
  const { onSource, onTarget, copied, foreign, edited, changed } = await differences(source, target, manifest);
  const missing = [...onSource.keys()].filter((key) => !onTarget.has(key) || !copied.has(key));
  const parts = [[missing, 'not on the target'], [changed, 'edited or deleted on the source during the copy'], [[...foreign, ...edited], 'different on the target']] as const;
  const setting = await leftoverSetting(source, target, manifest.config_keys ?? []);
  if (setting === null && parts.every(([keys]) => keys.length === 0)) return true;
  console.error('\nThe active engine was NOT switched: the target does not match the source.');
  for (const [keys, label] of parts) if (keys.length > 0) console.error(`  ${keys.length} page(s) ${label}: ${examples(keys)}`);
  if (setting !== null) console.error(`  ${setting}`);
  else console.error(`Stop other programs that write to this brain, then run the migration again${changed.length + foreign.length + edited.length > 0 ? ' with --force, which empties the target first' : ''}.`);
  return false;
}
