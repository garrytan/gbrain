import { OWNER_ONLY_LINEAGE_SINCE, ownerOnlySourcesPresent, ownerOnlySourceSql } from '../core/access/owner-only.ts';
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { countMigrationFiles, tableColumns } from './migrate-files.ts';

/** Refuses a move before anything is copied. */
export function refuse(message: string, hint: string, why: string, reason: string, argv?: string[]): never {
  throw opError('writer_coordinator_required', message, hint, {
    why, reason, docs: 'docs/ENGINES.md',
    fix: { ...(argv ? { argv } : {}), consent: [], actor: argv ? 'agent' : 'user', requires_exclusive: false, docs: 'docs/ENGINES.md',
      verify: { argv: ['gbrain', 'doctor', '--no-migrate', '--json'] }, why, user_message: `${message} ${hint}` },
  });
}

/** Refuses a brain whose read rules this copier can't bring along: folder rules, and owner-only data in a schema too old to say which rows it covers. */
export async function assertReadRulesCanMove(source: BrainEngine, outcome = 'Nothing was copied.'): Promise<void> {
  const rules: string[] = [];
  for (const table of ['access_rules', 'access_pending_coverage']) if ((await tableColumns(source, table)).length > 0) rules.push(`EXISTS (SELECT 1 FROM ${table})`);
  if ((await tableColumns(source, 'pages')).includes('folder_rule_ids')) rules.push('EXISTS (SELECT 1 FROM pages WHERE cardinality(folder_rule_ids) > 0)');
  if (rules.length > 0 && (await source.executeRaw<{ present: boolean }>(`SELECT ${rules.join(' OR ')} AS present`))[0]?.present) {
    refuse(`This brain has folder rules that limit who can read some pages, and this move doesn't bring them along. ${outcome}`,
      'To move from PGLite to Postgres, use graduation, which carries folder rules: run `gbrain config unset migrate.graduation`, then the same migrate command. On Windows, or to move to PGLite, there is no way for such a brain yet, so keep using it where it is.',
      'Without its folder rules, the new database would show those pages to everyone who can read the brain.', 'folder_rules_not_moved');
  }
  if (Number(await source.getConfig('version')) < OWNER_ONLY_LINEAGE_SINCE && await ownerOnlySourcesPresent(source)) {
    refuse(`This brain has owner-only data, and its database is not up to date, so it can't be moved safely yet. ${outcome}`,
      'Run `gbrain init --migrate-only`, then the same migrate command again.',
      'An older database doesn\'t record which pages and facts were made from owner-only data.', 'owner_only_schema_behind', ['gbrain', 'init', '--migrate-only']);
  }
}

/** Every page in the trash, as it is on the source now. They come along still deleted: what a deleted page kept private stays private only while the page is there. */
export async function deletedPageRefs(source: BrainEngine): Promise<Array<{ source_id: string; slug: string }>> {
  return source.executeRaw('SELECT source_id, slug FROM pages WHERE deleted_at IS NOT NULL ORDER BY source_id, slug');
}

/** Says before the copy what won't come along with the deleted pages, so whoever restores one later knows where to look. */
export async function announceLeftBehind(source: BrainEngine): Promise<void> {
  const takes = (await tableColumns(source, 'takes')).length === 0 ? 0
    : Number((await source.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.deleted_at IS NOT NULL'))[0]?.n ?? 0);
  const files = (await tableColumns(source, 'files')).length === 0 ? 0 : await countMigrationFiles(source, 'left_behind');
  if (takes + files === 0) return;
  console.log(`Deleted pages move along, but ${takes} take(s) and ${files} attachment(s) on them don't. Those stay in the old database, so keep it if you may restore such a page later.`);
}

/** Puts a copied page in the trash since the moment it was deleted on the source, or takes it out if it was restored meanwhile. Purged meanwhile: it goes from the target too. */
export async function copyDeletedAt(source: BrainEngine, tx: BrainEngine, page: { source_id: string; slug: string }): Promise<void> {
  const [row] = await source.executeRaw<{ deleted_at: string | null }>('SELECT deleted_at::text AS deleted_at FROM pages WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug]);
  if (!row) await tx.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug]);
  else await tx.executeRaw('UPDATE pages SET deleted_at = $3::timestamptz WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug, row.deleted_at]);
}

/** Old names of renamed and merged pages. A row that names its origin by an old slug is judged by the page those lead to. */
export async function copySlugHistory(source: BrainEngine, target: BrainEngine): Promise<void> {
  const copies = [
    ['slug_aliases', ['source_id', 'alias_slug', 'canonical_slug', 'notes', 'created_at'], '(source_id, alias_slug) DO UPDATE SET canonical_slug = EXCLUDED.canonical_slug, notes = EXCLUDED.notes'],
    ['slug_rename_history', ['source_id', 'old_slug', 'new_slug', 'created_at'], '(source_id, old_slug, new_slug) DO NOTHING'],
  ] as const;
  for (const [table, columns, conflict] of copies) {
    if ((await tableColumns(source, table)).length === 0) continue;
    const list = columns.join(', ');
    const rows = await source.executeRaw<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t`);
    for (let i = 0; i < rows.length; i += 500) {
      await target.executeRaw(`INSERT INTO ${table} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${table}, $1::text::jsonb) ON CONFLICT ${conflict}`,
        [`[${rows.slice(i, i + 500).map(r => r.row).join(',')}]`]);
    }
  }
}

/**
 * Marks each copied page, fact and timeline entry that only the owner may see on the source and that the target wouldn't
 * already guard by itself: the source it came from is gone, so no lineage says so any more. Takes: `copyOwnerOnlyMarks` in migrate-takes.ts.
 */
export async function copyOwnerOnlyRows(source: BrainEngine, tx: BrainEngine): Promise<void> {
  if ((await tableColumns(source, 'owner_only_marks')).length === 0) return;
  const held = (table: string, sourceId: string) => `NOT COALESCE(${ownerOnlySourceSql(sourceId)}, FALSE) AND gbrain_owner_only_lineage('${table}', r.id)`;
  const from = {
    pages: `SELECT jsonb_build_object('source_id', r.source_id, 'slug', r.slug) AS coords FROM pages r WHERE ${held('pages', 'r.source_id')}`,
    facts: `SELECT jsonb_build_object('id', r.id) AS coords FROM facts r WHERE ${held('facts', 'r.source_id')}`,
    timeline_entries: `SELECT jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'date', r.date::text, 'summary', r.summary, 'source', r.source) AS coords
      FROM timeline_entries r JOIN pages p ON p.id = r.page_id WHERE ${held('timeline_entries', 'p.source_id')}`,
  };
  const to = {
    pages: 'pages r ON r.source_id = k.source_id AND r.slug = k.slug',
    facts: 'facts r ON r.id = k.id',
    timeline_entries: 'pages p ON p.source_id = k.source_id AND p.slug = k.slug JOIN timeline_entries r ON r.page_id = p.id AND r.date = k.date::date AND r.summary = k.summary AND r.source = k.source',
  };
  for (const table of ['pages', 'facts', 'timeline_entries'] as const) {
    const rows = await source.executeRaw<{ coords: string }>(`SELECT coords::text AS coords FROM (${from[table]}) held`);
    for (let i = 0; i < rows.length; i += 500) {
      await tx.executeRaw(
        `INSERT INTO owner_only_marks (row_table, row_id) SELECT DISTINCT '${table}', r.id::text
           FROM jsonb_to_recordset($1::text::jsonb) AS k(id bigint, source_id text, slug text, date text, summary text, source text) JOIN ${to[table]}
          WHERE NOT gbrain_owner_only_lineage('${table}', r.id) ON CONFLICT (row_table, row_id) DO NOTHING`, [`[${rows.slice(i, i + 500).map(r => r.coords).join(',')}]`]);
    }
  }
}
