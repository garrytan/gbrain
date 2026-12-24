import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OWNER_ONLY_LINEAGE_SINCE } from '../core/access/owner-only.ts';
import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import type { ProgressReporter } from '../core/progress.ts';
import { normalizeSlug, withStoredSlug } from '../core/utils.ts';
import { withTrustBackfill, withTrustPromotion } from '../core/persistence/context.ts';
import { TRUST_TIER_RANK, trustRankSql } from '../core/trust/tier.ts';
import { migrationReadPolicy, pageReadGuardSql, tableColumns, tableHasRows } from './migrate-files.ts';
import { assertReadRulesCanMove, copyOwnerOnlyRows, refuse } from './migrate-access.ts';
import { copyMigrationNeedsRederive } from './migrate-needs-rederive.ts';

export interface MigrateTakesResult {
  copied: number;
  /** Rows recorded against the copied takes: grades cached, evidence, horizons, proposals and the like. */
  linked: number;
  /** Takes left behind with a soft-deleted page, which this copier doesn't move either. */
  on_deleted_pages: number;
  /** Takes copied without their vector because the two databases size it differently. */
  embeddings_dropped: number;
  /** The row the target refused. Takes land all together or not at all, so any entry means none were copied. */
  failed: Array<{ row: string; code: string; reason: string }>;
}

/** Tables a target must not have rows in unless the move is forced: the copy clears or fills them, or their ids would name copied rows. */
const TARGET_TABLES = ['pages', 'facts', 'files', 'takes', 'take_proposals', 'take_grade_cache', 'take_nudge_log', 'take_purges', 'open_loops',
  'loop_suppressions', 'trust_proposals', 'write_gate_receipts'] as const;

/** The first of those tables that has rows; only a table this schema doesn't have reads as empty. */
export async function occupiedTargetTable(target: BrainEngine): Promise<string | null> {
  for (const table of TARGET_TABLES) if (await tableHasRows(target, table)) return table;
  return null;
}

/** The target config row that says which move is filling it. Never copied. */
export const COPY_RUN_KEY = 'migrate.copy_run';

const targetCopyRun = async (target: BrainEngine) =>
  (await target.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [COPY_RUN_KEY]))[0]?.value;

/** Marks the target as filled by this move, so a retry can tell it from another database at the same path or address. */
export async function markCopyRun(target: BrainEngine, run: string): Promise<void> {
  await target.executeRaw('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [COPY_RUN_KEY, run]);
}

export async function clearCopyRun(target: BrainEngine): Promise<void> {
  await target.executeRaw('DELETE FROM config WHERE key = $1', [COPY_RUN_KEY]);
}

/** Every table the takes step fills, with the rows it would fill it with. All of them must be empty before that step. */
const takeTables = () => [{ table: 'takes' } as LinkedTable, ...LINKED_TABLES, { table: 'derivation_inputs' },
  { table: 'needs_rederive', own: "derived_table = 'takes'" }, { table: 'owner_only_marks', own: "row_table = 'takes'" }];

/** The first of those tables that already has such rows. */
async function occupiedTakeTable(target: BrainEngine): Promise<string | null> {
  for (const { table, own = 'TRUE' } of takeTables()) {
    if ((await target.executeRaw(`SELECT 1 FROM ${table} WHERE ${own} LIMIT 1`)).length > 0) return table;
  }
  return null;
}

/**
 * How often anything was permanently removed from this brain. A purge deletes what the copy may already have read, so a
 * move switches over only when this is still what it was when the target was empty.
 */
export async function purgeCount(source: BrainEngine): Promise<string> {
  if (!(await tableColumns(source, 'sources')).includes('purge_epoch')) return '0';
  return (await source.executeRaw<{ purges: string }>('SELECT COALESCE(sum(purge_epoch), 0)::text AS purges FROM sources'))[0]!.purges;
}

/**
 * The first statement of a transaction that waits for a lock and then checks. With another isolation level as the database's
 * default, the check would still see the rows as they were before the wait, and miss what the lock waited for.
 */
async function readCommitted(tx: BrainEngine): Promise<void> {
  await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
}

/** Every table that decides who may read a take: its page, that page's origins and rules, holds, owner-only marks, members and settings. */
const ACCESS_TABLES = ['sources', 'pages', 'takes', 'facts', 'timeline_entries', 'links', 'slug_aliases', 'slug_rename_history', 'derivation_inputs',
  'owner_only_marks', 'needs_rederive', 'access_rules', 'access_pending_coverage', 'access_members', 'config'] as const;

/** Keeps everyone else from changing those tables, and every row recorded against a take, until the transaction ends. Waits for a change that is under way, a purge included. */
async function holdAccess(stx: BrainEngine): Promise<void> {
  const present = await stx.executeRaw<{ name: string }>('SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NOT NULL', [[...new Set([...ACCESS_TABLES, ...LINKED_TABLES.map(t => t.table)])]]);
  await stx.executeRaw(`LOCK TABLE ${present.map(t => t.name).join(', ')} IN SHARE MODE`);
}

/**
 * Why a retry may not go on filling this target, or null. `other`: nothing shows it is the database the earlier run was
 * filling, because another one is at that path or address now, or because an older release wrote the manifest, without `run`.
 * Takes land last, right before the switch, so a run that failed left none. Rows about takes were added since, or landed
 * in a run that stopped at the switch itself; the copy never replaces them.
 */
export async function resumeConflict(source: BrainEngine, target: BrainEngine, manifest: Partial<CopiedPages>, key: CopiedPages['key']): Promise<'other' | { why: string } | null> {
  if (manifest.run === undefined || await targetCopyRun(target) !== manifest.run) return 'other';
  if (await purgeCount(source) !== manifest.purge_count) return { why: PURGED_MEANWHILE };
  const table = await occupiedTakeTable(target);
  if (table) return { why: `Target brain's ${table} table already has rows about takes. They were added since the earlier migration failed, or it stopped at the very end.` };
  const gone: PageName[] = [];
  for (const page of await pagesOnlyOnTarget(source, target)) {
    const now = await pageDigest(target, page);
    // The earlier run put it in the trash there and nobody touched it since, so the purge on the source holds for it too.
    if (now?.endsWith(DELETED) && now === manifest.page_digests?.[key(page.source_id, page.slug)]) await target.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug]);
    else gone.push(page);
  }
  return gone.length > 0 ? { why: onlyOnTarget(gone) } : null;
}

/** What the switch compares the source with: see `MigrateManifest`. */
interface CopiedPages {
  run: string;
  purge_count?: string;
  completed_slugs: readonly string[];
  source_states?: Readonly<Record<string, string>>;
  /** The source's facts just before they were read for the copy, from `emptyRefilledTables`. */
  facts?: string;
  page_digests?: Readonly<Record<string, string>>;
  page_levels?: string;
  key: (sourceId: string, slug: string) => string;
}

interface PageName { source_id: string; slug: string }
const pageNames = (engine: BrainEngine) => engine.executeRaw<PageName>('SELECT source_id, slug FROM pages ORDER BY source_id, slug');

/**
 * The target's pages, live or deleted, that the source doesn't have at all any more: purged or renamed there since they
 * were copied, gone with their source, or added on the target. An older copier stored some slugs in their normalized
 * spelling: that is the source's page too, unless the target also has it under its own.
 */
async function pagesOnlyOnTarget(source: BrainEngine, target: BrainEngine): Promise<PageName[]> {
  const name = (p: PageName, slug = p.slug) => JSON.stringify([p.source_id, slug]);
  const there = await pageNames(target), copied = new Set(there.map(p => name(p)));
  const here = new Set((await pageNames(source)).map(p => copied.has(name(p)) ? name(p) : name(p, normalizeSlug(p.slug))));
  return there.filter(p => !here.has(name(p)));
}
const onlyOnTarget = (pages: readonly PageName[]) => `The new database has ${pages.length} page(s) that this brain doesn't have, such as ${pages[0]!.source_id}/${pages[0]!.slug}. They were removed or renamed here since they were copied, or added there.`;

/** Pages that were added, edited, deleted or restored on the source after they were read for the copy. The next run copies them again. */
async function changedDuringCopy(source: BrainEngine, move: CopiedPages): Promise<string[]> {
  const completed = new Set(move.completed_slugs);
  return (await source.executeRaw<PageDigest>(PAGE_DIGEST_SQL)).filter(p => {
    const key = move.key(p.source_id, p.slug), read = move.source_states?.[key];
    return read === undefined ? !completed.has(key) : read !== pageState(p);
  }).map(p => `${p.source_id}/${p.slug}`);
}

/** What decides who gets each fact, whether it still holds and how far it is trusted, in one value for the whole table. */
async function factsState(source: BrainEngine): Promise<string | undefined> {
  const has = new Set(await tableColumns(source, 'facts'));
  if (has.size === 0) return undefined;
  const row = ['id', 'source_id', 'fact', 'entity_slug', 'visibility', 'expired_at', 'valid_until', 'source_markdown_slug', 'source_session', 'trust_tier'].filter(c => has.has(c)).join(', ');
  return (await source.executeRaw<{ state: string }>(`SELECT count(*) || ' ' || COALESCE(md5(string_agg(md5(jsonb_build_array(${row})::text), '' ORDER BY id)), '') AS state FROM facts`))[0]?.state;
}

/** Every stored version of the rows the takes step reads before `holdAccess`, and the last id each table gave out, in one value: any write to one of them changes it, also one that was undone since. */
async function takesState(stx: BrainEngine): Promise<string> {
  const parts: string[] = [];
  for (const table of ['takes', ...LINKED_TABLES.map(t => t.table), 'derivation_inputs']) {
    const has = await tableColumns(stx, table);
    if (has.length > 0) parts.push(`(SELECT count(*) || ':' || COALESCE(md5(string_agg(ctid::text || xmin::text, ',' ORDER BY ctid)), '') FROM ${table})`);
    if (has.includes('id')) parts.push(`'${await highestId(stx, table)}'`);
  }
  return (await stx.executeRaw<{ state: string }>(`SELECT concat_ws(' ', ${parts.join(', ')}) AS state`))[0]!.state;
}

const PURGED_MEANWHILE = 'Something was permanently removed from this brain since the migration started, and the new database may still have it.';

/** The tables a run empties and fills again, with what makes a row the same one on both sides. */
const REFILLED: ReadonlyArray<{ table: string; same: readonly string[] }> = [
  { table: 'facts', same: ['id', 'source_id', 'fact'] },
  { table: 'open_loops', same: ['id', 'source_id', 'dedup_key'] },
  { table: 'loop_suppressions', same: ['id', 'source_id', 'kind', 'value'] },
  { table: 'files', same: ['source_id', 'storage_path'] },
];

/**
 * `factTrust` of the target after the earlier run copied its facts says whether anyone changed a level there since. Without it, only
 * a level above this brain's shows that: a copy by an older gbrain has them all as `unknown`.
 */
const TRUST = `GREATEST(${trustRankSql('trust_tier')}, 1)`;
export async function factTrust(engine: BrainEngine): Promise<string> {
  return (await engine.executeRaw<{ levels: string }>(`SELECT count(*) || ' ' || COALESCE(md5(string_agg(id || ' ' || ${TRUST}, ',' ORDER BY id)), '') AS levels FROM facts`))[0]!.levels;
}

/**
 * Empties those tables, so the copy can fill them again. Throws, and deletes nothing, when one has a row this brain
 * doesn't, because that may be the only copy, or a fact that was made private, withdrawn or given another trust level there only. Nobody else writes to them between that check and the delete, and the copy
 * itself deletes nothing: a row added later stays, and if its id is one the copy needs, the refused row stops the switch.
 * Returns the state of the source's facts, so the switch can tell whether they changed since: the next run copies them all again.
 */
export async function emptyRefilledTables(source: BrainEngine, target: BrainEngine, trustLeft?: string): Promise<string | undefined> {
  await target.transaction(async tx => {
    await readCommitted(tx);
    await tx.executeRaw(`LOCK TABLE ${REFILLED.map(t => t.table).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    for (const { table, same } of REFILLED) {
      if (!await tableHasRows(tx, table)) continue;
      const has = new Set(await tableColumns(source, table));
      const row = `md5(jsonb_build_array(${same.filter(c => has.has(c)).join(', ')})::text)`;
      const hidden = table === 'facts' && has.has('visibility') ? `(visibility = 'private')::int + 2 * (expired_at IS NOT NULL)::int` : '0';
      const rows = async (engine: BrainEngine, trust: string) => (await engine.executeRaw<{ row: string; hidden: number; trust: number }>(`SELECT ${row} AS row, ${hidden} AS hidden, ${trust} AS trust FROM ${table}`))
        .map(r => ({ row: r.row, hidden: Number(r.hidden), trust: Number(r.trust) }));
      const facts = table === 'facts', trustChanged = !facts ? 'no' : trustLeft === undefined ? 'maybe' : await factTrust(tx) === trustLeft ? 'no' : 'yes';
      // A source from before trust levels has only facts that arrive as `unknown`.
      const here = new Map((has.size > 0 ? await rows(source, facts ? has.has('trust_tier') ? TRUST : String(TRUST_TIER_RANK.unknown) : '0') : []).map(r => [r.row, r]));
      const own = (await rows(tx, facts ? TRUST : '0')).filter(r => {
        const from = here.get(r.row);
        return !from || (r.hidden & ~from.hidden) !== 0 || (trustChanged === 'yes' ? r.trust !== from.trust : trustChanged === 'maybe' && r.trust > from.trust);
      }).length;
      if (own > 0) throw new Error(`The new database's ${table} table has ${own} row${own === 1 ? '' : 's'} that this brain doesn't have, or that ${own === 1 ? 'was' : 'were'} made private, withdrawn or given another trust level there. Copying the table again would lose that. `
        + 'Nothing there was replaced, and this brain stays in use. Save what you need from the new database, then run the migration with --force, which starts over and discards what is there.');
    }
    for (const { table } of REFILLED) await tx.executeRaw(`DELETE FROM ${table}`);
  });
  return factsState(source);
}

/**
 * After `--force` has deleted the target's pages, clears what doesn't go with a page, in the same transaction. Holds,
 * owner-only marks and lineage name rows by id only, and the copy reuses fact and take ids. Marks go last, because
 * deleting a row can add one.
 */
export async function clearForcedTarget(tx: BrainEngine): Promise<void> {
  await clearCopyRun(tx);
  for (const table of [...TARGET_TABLES, 'needs_rederive', 'derivation_inputs', 'slug_aliases', 'slug_rename_history']) await tx.executeRaw(`DELETE FROM ${table}`);
  await tx.executeRaw("DELETE FROM owner_only_marks WHERE row_table <> '*'");
}

const ROWS_DIGEST = (table: string, row: string, where = 'TRUE') =>
  `(SELECT string_agg(md5(jsonb_build_array(${row})::text), ',' ORDER BY md5(jsonb_build_array(${row})::text)) FROM ${table} r WHERE r.page_id = p.id AND ${where})`;
/** Each page's source, name, whether it is deleted, and a digest of what `copyPageToTarget` brings along. Tags, timeline entries and raw data can change without the page. */
const PAGE_DIGEST_SQL = `SELECT source_id, slug, md5(jsonb_build_array(title, type, content_hash, frontmatter, extract(epoch FROM date_trunc('milliseconds', updated_at)),
    ${ROWS_DIGEST('tags', 'r.tag')}, ${ROWS_DIGEST('raw_data', 'r.source, r.data')}, ${ROWS_DIGEST('timeline_entries', "r.date, r.source, r.summary, COALESCE(r.detail, '')", 'r.event_page_id IS NULL')})::text) AS digest, deleted_at IS NOT NULL AS deleted
  FROM pages p`;
interface PageDigest { source_id: string; slug: string; digest: string; deleted: boolean }

export async function pageDigest(engine: BrainEngine, page: { source_id: string; slug: string }): Promise<string | undefined> {
  const [row] = await engine.executeRaw<PageDigest>(`${PAGE_DIGEST_SQL} WHERE source_id = $1 AND slug = $2`, [page.source_id, page.slug]);
  return row && pageState(row);
}
/** The digest, and whether the page is deleted. A live page's is just its digest. */
const pageState = (row: PageDigest) => row.deleted ? row.digest + DELETED : row.digest;
const DELETED = ' deleted';

/**
 * Before a page is copied again: throws when the target's copy is neither what the earlier run left (`left`) nor what the
 * source has now, because replacing it would lose what someone changed there. Until the page is in, nobody else changes or creates it.
 */
export async function assertCopyUnchanged(source: BrainEngine, tx: BrainEngine, page: { source_id: string; slug: string }, left: string | undefined): Promise<void> {
  await readCommitted(tx);
  await withStoredSlug(page.slug, () => tx.lockPageKeys([{ sourceId: page.source_id, slug: page.slug }]));
  if ((await tx.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug])).length === 0) return;
  await tx.executeRaw('LOCK TABLE tags, raw_data, timeline_entries IN SHARE ROW EXCLUSIVE MODE');
  const now = await pageDigest(tx, page);
  if (now === left || now === await pageDigest(source, page)) return;
  throw new Error('the copy in the new database changed too, and copying the page again would lose that change. `--force` starts over and discards what is there');
}

/**
 * The pages in `completed` that must be copied again, as `key(source_id, slug)`: they or their rows changed on the source since an
 * earlier run copied them (`page_digests` has what each was then, `source_states` what it was here just before), or the target doesn't have them. A page changed on the target
 * only is left alone. A page stored under a spelling the current slug rules change is left to
 * `filterRemainingMigrationPages`, which knows what an older copier did with it.
 */
export async function changedSinceCopied(source: BrainEngine, target: BrainEngine, completed: ReadonlySet<string>, move: Pick<CopiedPages, 'page_digests' | 'source_states'>, key: CopiedPages['key']): Promise<Set<string>> {
  if (completed.size === 0) return new Set();
  const { page_digests: left = {}, source_states: read = {} } = move;
  const copied = new Map((await target.executeRaw<PageDigest>(`${PAGE_DIGEST_SQL} WHERE deleted_at IS NULL`)).map(r => [key(r.source_id, r.slug), r.digest]));
  return new Set((await source.executeRaw<PageDigest>(`${PAGE_DIGEST_SQL} WHERE deleted_at IS NULL`))
    .map(r => ({ page: key(r.source_id, r.slug), digest: r.digest, respelled: r.slug !== normalizeSlug(r.slug) }))
    .filter(r => completed.has(r.page) && (copied.has(r.page) ? (copied.get(r.page) !== r.digest && left[r.page] !== r.digest) || (read[r.page] ?? r.digest) !== r.digest : !r.respelled))
    .map(r => r.page));
}

const LIVE_PAGE_WITH_TAKES = 'p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM takes pt WHERE pt.page_id = p.id)';

interface PageAccess { source_id: string; slug: string; readers: string | null; open: boolean; unmigrated: boolean }

/** Who may read each live page that has takes. A guard that can't be decided counts as private on the source and as open on the target. */
async function pageAccess(engine: BrainEngine, version: number, honorAliases: boolean, unsure: 'private' | 'open'): Promise<PageAccess[]> {
  const { open, unmigrated } = pageReadGuardSql('p', version, honorAliases, true);
  return engine.executeRaw<PageAccess>(
    `SELECT p.source_id, p.slug, (SELECT string_agg(r, ',' ORDER BY r) FROM unnest(p.page_readers) r) AS readers,
            COALESCE(${open}, ${unsure === 'open'}) AS open, COALESCE(${unmigrated}, TRUE) AS unmigrated
       FROM pages p WHERE ${LIVE_PAGE_WITH_TAKES}`);
}

/**
 * Refuses the move, before anything is copied or cleared, when a take could be read by more people on the target: this
 * copier brings over neither members nor access rules, and dropping the takes instead would lose them.
 */
export async function assertTakesCanMove(source: BrainEngine, target: BrainEngine): Promise<void> {
  const tables = [];
  for (const table of ['takes', 'take_proposals']) if ((await tableColumns(source, table)).length > 0) tables.push(table);
  if (tables.length === 0) return;
  const [has] = await source.executeRaw<{ rows: boolean }>(`SELECT ${tables.map(t => `EXISTS (SELECT 1 FROM ${t})`).join(' OR ')} AS rows`);
  if (!has?.rows) return;

  const policy = await migrationReadPolicy(source, target);
  if (policy.sourceVersion === undefined || policy.targetVersion === undefined || policy.sourceVersion < policy.targetVersion) {
    refuse('This brain has takes, and its database is not up to date, so they can\'t be moved safely yet. Nothing was copied.',
      'Run `gbrain init --migrate-only`, then the same migrate command again.',
      'An older database stores grades and privacy marks differently, so takes copied from it could lose their grade or be shown to more people.',
      'takes_schema_behind', ['gbrain', 'init', '--migrate-only']);
  }
  const hint = 'Keep using this brain where it is, or move it with graduation, which carries takes and access rules (`gbrain config unset migrate.graduation`, PGLite to Postgres only).';
  if (policy.differs) {
    refuse('This brain has takes, and other people can read one of the two databases or their read settings differ. Nothing was copied.',
      `If the new database was used before, choose an empty one. ${hint}`,
      'Engine migration doesn\'t move members or access rules, so a take could be shown to people who can\'t read it now.', 'takes_read_policy');
  }
  const kept = (await pageAccess(source, policy.sourceVersion!, policy.honorAliases, 'private')).filter(p => p.unmigrated);
  if (kept.length > 0) {
    refuse(`${kept.length} page(s) with takes are private because of a rule that doesn't move, such as ${kept[0]!.source_id}/${kept[0]!.slug}. Nothing was copied.`,
      hint, 'Folder rules, access inherited from an original page, and owner-only history stay behind in an engine migration, so those takes could be shown to people who can\'t read them now.', 'takes_page_access');
  }
}

class RowRefused extends Error {
  constructor(readonly row: string, readonly refusal: unknown) { super(`the target refused ${row}`); }
}

/** The `row` of a failure that isn't about takes: what was copied before no longer matches this brain. */
const THE_SWITCH = 'the switch';
const stopSwitch = (why: string) => new RowRefused(THE_SWITCH, new Error(why));

const PAGE_COORDS = (id: string) => `(SELECT jsonb_build_array(p.source_id, p.slug) FROM pages p WHERE p.id = ${id} AND p.deleted_at IS NULL)`;
const LIVE_PAGE = (id: string) => `EXISTS (SELECT 1 FROM pages lp WHERE lp.id = ${id} AND lp.deleted_at IS NULL)`;
const LIVE_TAKE = (id: string) => `EXISTS (SELECT 1 FROM takes lt JOIN pages lp ON lp.id = lt.page_id AND lp.deleted_at IS NULL WHERE lt.id = ${id})`;
const NUMERIC_ID = (id: string) => `(CASE WHEN ${id} ~ '^[0-9]{1,18}$' THEN ${id}::bigint END)`;

interface LinkedTable {
  table: string;
  /** Which source rows `t` come along. */
  where: string;
  /** Which target rows are about takes, when the table also holds others. */
  own?: string;
  pages?: readonly string[];
  /** Nothing refers to the row by its id, so the target assigns a new one. */
  newId?: boolean;
}

const LINKED_TABLES: readonly LinkedTable[] = [
  { table: 'synthesis_evidence', pages: ['synthesis_page_id', 'take_page_id'], where: `${LIVE_PAGE('t.synthesis_page_id')} AND ${LIVE_PAGE('t.take_page_id')}` },
  { table: 'drift_decisions', pages: ['page_id'], where: `${LIVE_TAKE('t.take_id')} AND ${LIVE_PAGE('t.page_id')}` },
  { table: 'take_horizons', where: LIVE_TAKE('t.take_id') },
  { table: 'take_domain_assignments', where: LIVE_TAKE('t.take_id') },
  { table: 'take_grade_cache', where: LIVE_TAKE('t.take_id') },
  { table: 'take_proposals', where: 'TRUE' },
  { table: 'take_nudge_log', where: `t.take_id IS NULL OR ${LIVE_TAKE('t.take_id')}` },
  { table: 'take_purges', where: 'TRUE' },
  { table: 'trust_proposals', own: "target_table = 'takes'",
    where: `t.target_table = 'takes' AND ${LIVE_TAKE('t.target_id')} AND (t.related_table IS NULL OR t.related_table = 'facts' OR (t.related_table = 'takes' AND ${LIVE_TAKE('t.related_id')}))` },
  { table: 'write_gate_receipts', newId: true, own: "target_table = 'takes'", where: `t.target_table = 'takes' AND ${LIVE_TAKE(NUMERIC_ID('t.target_id'))}` },
];

const BATCH = 200;

/**
 * Runs `each` on every batch of a source query, through one cursor so a large brain is neither held in memory nor read in
 * one statement. `name` is unique per query, because drivers cache a FETCH's columns by its text.
 */
async function inBatches<T>(stx: BrainEngine, name: string, sql: string, each: (rows: T[]) => Promise<void>): Promise<void> {
  await stx.executeRaw(`DECLARE copy_${name} NO SCROLL CURSOR FOR ${sql}`);
  for (;;) {
    const rows = await stx.executeRaw<T>(`FETCH ${BATCH} FROM copy_${name}`);
    if (rows.length > 0) await each(rows);
    if (rows.length < BATCH) break;
  }
  await stx.executeRaw(`CLOSE copy_${name}`);
}

const parsed = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;

/** The declared size of the takes vector column, such as 1536. */
async function vectorSize(engine: BrainEngine): Promise<string | null> {
  const [row] = await engine.executeRaw<{ type: string }>(
    `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = to_regclass('takes') AND attname = 'embedding' AND NOT attisdropped`);
  return row?.type.match(/\((\d+)\)/)?.[1] ?? null;
}

/**
 * Copies takes, everything recorded against them, every row's lineage and the takes' `needs_rederive` holds in one target
 * transaction, so the target never holds a take without the hold or the owner-only mark that hides it (#13003). Take ids are
 * kept, because facts and several tables below refer to them by id; page ids are looked up again by source and slug.
 * It runs last, once everything else has landed, and only adds rows: it stops if the target has any about takes, if
 * another move is filling it now, or if something was purged on the source since the move started or a take changed while
 * they were copied. Those checks, the read checks, the owner-only marks and the holds come after the
 * rows and under `holdAccess`, which lasts until the switch: whatever changed before them counts, and nothing can change
 * between them and the switch.
 */
async function copyTakesThenSwitch(source: BrainEngine, target: BrainEngine, move: CopiedPages, switchOver: () => void, onRow?: () => void): Promise<MigrateTakesResult> {
  const result: MigrateTakesResult = { copied: 0, linked: 0, on_deleted_pages: 0, embeddings_dropped: 0, failed: [] };
  const hasTakes = (await tableColumns(source, 'takes')).length > 0;
  try {
    await source.transaction(async stx => {
      await readCommitted(stx);
      await target.transaction(async tx => {
        await readCommitted(tx);
        // Until the takes are in, nobody else changes the tables this fills, who the members are, or how pages are read.
        await tx.executeRaw(`LOCK TABLE ${[...new Set([...takeTables().map(t => t.table), ...ACCESS_TABLES])].join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
        if (await targetCopyRun(tx) !== move.run) throw new RowRefused('every take', new Error('another move is filling that database now'));
        const occupied = await occupiedTakeTable(tx);
        if (occupied) throw new RowRefused('every take', new Error(`its ${occupied} table already has rows about takes`));
        const takes = hasTakes ? await takesState(stx) : '';
        if (hasTakes) {
          await copyTakes(stx, tx, result, onRow);
          if ((await tableColumns(stx, 'derivation_inputs')).length > 0) await copyLineage(stx, tx);
        }
        await holdAccess(stx);
        if (await purgeCount(stx) !== move.purge_count) throw stopSwitch(`${PURGED_MEANWHILE} Run the migration again with --force`);
        const gone = await pagesOnlyOnTarget(stx, tx);
        if (gone.length > 0) throw stopSwitch(`${onlyOnTarget(gone)} Run the migration again`);
        const changed = await changedDuringCopy(stx, move);
        if (changed.length > 0) throw stopSwitch(`${changed.length} page(s) changed on this brain while the move ran, such as ${changed[0]}. Run the migration again, and it copies them again`);
        if (await factsState(stx) !== move.facts) throw stopSwitch('facts changed on this brain while the move ran. Run the migration again, and it copies them again');
        if (hasTakes && await takesState(stx) !== takes) throw stopSwitch('takes changed on this brain while they were copied. Run the migration again, and it copies them again');
        if (await pageLevels(stx) !== move.page_levels) throw stopSwitch('the trust of a page changed on this brain while the move ran. Run the migration again, and it copies it again');
        if ((await tableColumns(stx, 'facts')).length > 0) await startIdsAbove(tx, 'facts', await highestId(stx, 'facts'));
        await assertReadRulesCanMove(stx, 'The move stopped before the switch, so this brain stays in use.');
        await copyOwnerOnlyMarks(stx, tx, hasTakes);
        if (hasTakes) {
          await assertNoWiderAccess(stx, tx, await migrationReadPolicy(stx, tx));
          await copyMigrationNeedsRederive(stx, tx, 'takes');
        }
      });
      switchOver();
    });
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (!(error instanceof RowRefused)) throw error;
    const failure = classifyItemFailure(error.refusal);
    if (failure.scope === 'run' || failure.code === 'statement_timeout' || failure.code === 'lock_timeout') throw error.refusal;
    return { ...result, copied: 0, linked: 0, embeddings_dropped: 0, failed: [{ row: error.row, code: failure.code, reason: failure.message.slice(0, 500) }] };
  }
  return result;
}

/**
 * The highest id a brain ever gave out or set aside in a table, those of deleted rows included. `also` is one more id it
 * names. Reads the counter itself: `pg_sequence_last_value` is NULL for one that `startIdsAbove` has set and nobody has used.
 */
async function highestId(engine: BrainEngine, table: string, also = '0'): Promise<string> {
  const [sequence] = await engine.executeRaw<{ name: string | null }>(`SELECT pg_get_serial_sequence('${table}', 'id') AS name`);
  const counted = sequence?.name ? `(SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM ${sequence.name})` : '0';
  return (await engine.executeRaw<{ id: string }>(`SELECT GREATEST(${counted}, (SELECT COALESCE(max(id), 0) FROM ${table}), ${also})::text AS id`))[0]!.id;
}

/** New rows get ids above that one, so an id left in another row never comes to mean a new row. */
async function startIdsAbove(tx: BrainEngine, table: string, id: string): Promise<void> {
  await tx.executeRaw(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST($1::text::bigint, $2::text::bigint) + 1, false)`, [id, await highestId(tx, table)]);
}

export const pageTier = async (engine: BrainEngine, page: PageName) => (await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', [page.source_id, page.slug]))[0]?.trust_tier;
/** How far each page is trusted and where it came from, in one value for the whole table. */
async function pageLevels(source: BrainEngine): Promise<string | undefined> {
  if (!(await tableColumns(source, 'pages')).includes('trust_tier')) return undefined;
  return (await source.executeRaw<{ state: string }>(`SELECT count(*) || ' ' || COALESCE(md5(string_agg(md5(jsonb_build_array(id, trust_tier, write_origin)::text), '' ORDER BY id)), '') AS state FROM pages`))[0]!.state;
}

/**
 * Gives the pages on the target the trust stored with them on the source; the copy leaves them all `unknown`. A page whose
 * text changed on the target, or that was given a level there, is only ever lowered to what the source says. `given` has
 * the level this gave each page so far, unless the page was copied again since, so a retry can tell a level that was set
 * there. Runs before the text projections are rebuilt, because a chunk shows which facts are trusted less than their page,
 * and queues a rebuilt page that changes, or has facts, for another one. Returns the source's levels, so the switch can tell whether they changed since.
 */
export async function copyPageTrust(source: BrainEngine, tx: BrainEngine, given: Record<string, string>, key: CopiedPages['key']): Promise<string | undefined> {
  const levels = await pageLevels(source);
  if (levels === undefined) return undefined;
  const rows = await source.executeRaw<PageName & { row: string }>(
    `SELECT source_id, slug, jsonb_build_object('source_id', source_id, 'slug', slug, 'hash', content_hash, 'updated', date_trunc('milliseconds', updated_at),
              'tier', CASE WHEN ${trustRankSql('trust_tier')} > 0 THEN trust_tier ELSE 'external_untrusted' END, 'origin', write_origin)::text AS row
       FROM pages ${Object.keys(given).length > 0 ? '' : "WHERE trust_tier <> 'unknown' OR write_origin IS NOT NULL"}`);
  for (let at = 0; at < rows.length; at += 1000) {
    const batch = rows.slice(at, at + 1000).map(r => `${r.row.slice(0, -1)},"given":${JSON.stringify(given[key(r.source_id, r.slug)] ?? null)}}`);
    const changed = await withTrustBackfill(tx, () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw<PageName & { given: string }>(
      `UPDATE pages t SET trust_tier = p.tier, write_origin = NULLIF(p.origin, 'null'::jsonb)
         FROM jsonb_to_recordset($1::text::jsonb) AS p(source_id text, slug text, hash text, updated timestamptz, tier text, origin jsonb, given text)
        WHERE t.source_id = p.source_id AND t.slug = p.slug AND (t.trust_tier, t.write_origin) IS DISTINCT FROM (p.tier, NULLIF(p.origin, 'null'::jsonb))
          AND ((t.content_hash IS NOT DISTINCT FROM COALESCE(p.hash, t.content_hash) AND date_trunc('milliseconds', t.updated_at) = p.updated AND t.trust_tier = COALESCE(p.given, 'unknown'))
            OR (p.tier <> 'unknown' AND ${trustRankSql('p.tier')} < ${trustRankSql('t.trust_tier')}))
       RETURNING t.source_id, t.slug, t.trust_tier AS given`, [`[${batch.join(',')}]`])));
    // A statement of its own, because a trigger removes a rebuilt page's job when the page is updated. A job that still waits stays.
    await tx.executeRaw(
      `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason)
       SELECT s.incarnation, t.slug, t.knowledge_revision, 'trust_tier_changed' FROM jsonb_to_recordset($1::text::jsonb) AS c(source_id text, slug text)
         JOIN pages t ON t.source_id = c.source_id AND t.slug = c.slug AND t.deleted_at IS NULL JOIN sources s ON s.id = t.source_id
       ON CONFLICT (source_incarnation, slug) DO NOTHING`, [JSON.stringify(changed)]);
    for (const page of changed) given[key(page.source_id, page.slug)] = page.given;
  }
  // Facts are copied again on every run, and the text an earlier run rebuilt still marks them by the levels they had then.
  await tx.executeRaw(
    `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason)
     SELECT s.incarnation, t.slug, t.knowledge_revision, 'trust_tier_changed' FROM pages t JOIN sources s ON s.id = t.source_id
      WHERE t.deleted_at IS NULL AND EXISTS (SELECT 1 FROM facts f WHERE f.source_id = t.source_id AND f.source_markdown_slug = t.slug)
     ON CONFLICT (source_incarnation, slug) DO NOTHING`);
  return levels;
}

/** The last check before takes are saved: a page changed or shared while the move ran must not open its takes to more people. */
async function assertNoWiderAccess(stx: BrainEngine, tx: BrainEngine, policy: Awaited<ReturnType<typeof migrationReadPolicy>>): Promise<void> {
  const copied = await pageAccess(tx, policy.targetVersion ?? 0, policy.honorAliases, 'open');
  if (copied.length === 0 && !await tableHasRows(tx, 'take_proposals')) return;
  if (policy.differs) throw new RowRefused('every take', new Error('other people can read one of the two databases now, or their read settings differ'));
  const key = (p: PageAccess) => JSON.stringify([p.source_id, p.slug]);
  const before = new Map((await pageAccess(stx, policy.sourceVersion ?? 0, policy.honorAliases, 'private')).map(p => [key(p), p]));
  const wider = copied.find(p => {
    const from = before.get(key(p));
    return !from || from.unmigrated || from.readers !== p.readers || (p.open && !from.open);
  });
  if (wider) throw new RowRefused(`the takes on ${wider.source_id}/${wider.slug}`, new Error('more people could read that page on the target than on this brain'));
}

async function copyTakes(stx: BrainEngine, tx: BrainEngine, result: MigrateTakesResult, onRow?: () => void): Promise<void> {
  const pageIds = new Map((await tx.executeRaw<{ id: number; source_id: string; slug: string }>('SELECT id, source_id, slug FROM pages WHERE deleted_at IS NULL'))
    .map(p => [JSON.stringify([p.source_id, p.slug]), Number(p.id)]));
  const columns = async (table: string) => {
    const has = new Set(await tableColumns(stx, table));
    return (await tableColumns(tx, table)).filter(c => has.has(c));
  };

  /** Rows travel as JSON text, so no number or timestamp passes through JavaScript. */
  const copy = async (table: string, cols: readonly string[], opts: { where: string; order?: string; pages?: readonly string[]; extra?: string; before?: (rows: Array<{ key: string; extra: boolean }>) => Record<string, unknown>[] }): Promise<number> => {
    let copied = 0;
    const list = cols.map(c => `"${c}"`).join(', ');
    const insert = (engine: BrainEngine, rows: readonly string[]) => engine.executeRaw(
      `INSERT INTO ${table} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${table}, $1::text::jsonb)`, [`[${rows.join(',')}]`]);
    const refs = (opts.pages ?? []).map(c => `'${c}', ${PAGE_COORDS(`t.${c}`)}`).join(', ');
    await inBatches<{ key: string; row: string; pages: unknown; extra: boolean }>(stx, table,
      `SELECT COALESCE(to_jsonb(t)->>'id', to_jsonb(t)->>'take_id', to_jsonb(t)->>'take_row_num', '?') AS key, to_jsonb(t)::text AS row,
              jsonb_build_object(${refs})::text AS pages, ${opts.extra ?? 'FALSE'} AS extra
         FROM ${table} t WHERE ${opts.where} ${opts.order ?? ''}`, async rows => {
      const changes = opts.before?.(rows);
      const ready = rows.map((row, i) => {
        const set: Record<string, unknown> = { ...changes?.[i] };
        for (const [column, page] of Object.entries(parsed<Record<string, [string, string] | null>>(row.pages))) {
          set[column] = page && pageIds.get(JSON.stringify(page));
          if (set[column] == null) throw new RowRefused(`${table} id ${row.key}`, new Error(`its page ${page ? `${page[0]}/${page[1]}` : ''} isn't in the target brain`));
        }
        const patch = JSON.stringify(set).slice(1, -1);
        return patch ? `${row.row.slice(0, -1)},${patch}}` : row.row;
      });
      try {
        await tx.transaction(sp => insert(sp, ready));
      } catch (error) { // capability-refusal-ok: a refusal is rethrown; any other error is raised again with the row it belongs to
        rethrowCapabilityRefusal(error);
        if (classifyItemFailure(error).scope === 'run') throw error;
        for (const [i, row] of ready.entries()) {
          try { await insert(tx, [row]); } catch (refusal) { rethrowCapabilityRefusal(refusal); throw new RowRefused(`${table} id ${rows[i]!.key}`, refusal); }
        }
      }
      copied += rows.length;
      for (const _ of rows) onRow?.();
    });
    return copied;
  };
  const dropVector = await vectorSize(stx) !== await vectorSize(tx);
  const takeCols = await columns('takes');
  result.copied = await withTrustBackfill(tx, () => withTrustPromotion(tx, 'user_confirmed', () => copy('takes', takeCols, {
    where: LIVE_PAGE('t.page_id'), order: 'ORDER BY t.id', pages: ['page_id'], extra: takeCols.includes('embedding') ? 't.embedding IS NOT NULL' : 'FALSE',
    before: rows => rows.map(r => {
      if (!dropVector || !r.extra) return {};
      result.embeddings_dropped++;
      return { embedding: null, embedded_at: null, embedding_model: null, embedded_text_hash: null };
    }),
  })));
  await startIdsAbove(tx, 'takes', await highestId(stx, 'takes', (await tableColumns(stx, 'facts')).includes('consolidated_into') ? '(SELECT COALESCE(max(consolidated_into), 0) FROM facts)' : '0'));
  const [left] = await stx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM takes t WHERE NOT ${LIVE_PAGE('t.page_id')}`);
  result.on_deleted_pages = Number(left?.n ?? 0);

  for (const { table, where, pages, newId } of LINKED_TABLES) {
    const cols = (await columns(table)).filter(c => !(newId && c === 'id'));
    if (cols.length === 0) continue;
    result.linked += await copy(table, cols, { where, pages, order: cols.includes('id') ? 'ORDER BY t.id' : '' });
    if (cols.includes('id')) await startIdsAbove(tx, table, await highestId(stx, table));
  }
}

/** Marks each copied row that only the owner may see on the source. */
async function copyOwnerOnlyMarks(stx: BrainEngine, tx: BrainEngine, hasTakes: boolean): Promise<void> {
  if (Number(await stx.getConfig('version')) < OWNER_ONLY_LINEAGE_SINCE) return; // assertReadRulesCanMove: a brain that old has nothing to mark
  const [brain] = await stx.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_lineage() AS held');
  if (!brain?.held) return;
  await tx.executeRaw('SELECT gbrain_owner_only_hold()');
  await copyOwnerOnlyRows(stx, tx);
  if (hasTakes) {
    await inBatches<{ id: string }>(stx, 'owner_only', `SELECT t.id::text AS id FROM takes t WHERE ${LIVE_PAGE('t.page_id')} AND gbrain_owner_only_lineage('takes', t.id)`, async rows => {
      await tx.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', unnest($1::text[]) ON CONFLICT (row_table, row_id) DO NOTHING", [rows.map(r => r.id)]);
    });
  }
  // `*` closes every derived page and row, the ones made later too. It goes last, because the marks above skip what the target already guards.
  if ((await tableColumns(stx, 'owner_only_marks')).length === 0) return;
  const whole = await stx.executeRaw<{ row_id: string }>("SELECT row_id FROM owner_only_marks WHERE row_table = '*'");
  await tx.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) SELECT '*', unnest($1::text[]) ON CONFLICT (row_table, row_id) DO NOTHING", [whole.map(r => r.row_id)]);
}

/**
 * What each page, fact, take and timeline row was derived from. A later purge or trust change walks these edges across
 * all four, so copying only the ones that touch a take would end the walk before it reaches the take. An input page is
 * recorded by id or as `source:slug`; one that isn't on the target keeps its name, because its id could come to mean
 * another page there.
 */
async function copyLineage(stx: BrainEngine, tx: BrainEngine): Promise<void> {
  const from = (side: 'derived' | 'input') => `CASE d.${side}_table WHEN 'pages' THEN (SELECT jsonb_build_array(p.source_id, p.slug) FROM pages p WHERE p.id = ${NUMERIC_ID(`d.${side}_id`)})
      WHEN 'timeline_entries' THEN (SELECT jsonb_build_array(p.source_id, p.slug, te.date::text, te.summary, te.source) FROM timeline_entries te JOIN pages p ON p.id = te.page_id
        WHERE te.id = ${NUMERIC_ID(`d.${side}_id`)}) END`;
  const to = (side: 'derived' | 'input') => `SELECT p.id::text AS id FROM pages p WHERE e.${side}_table = 'pages' AND p.source_id = e.${side}->>0 AND p.slug = e.${side}->>1
      UNION ALL (SELECT te.id::text FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE e.${side}_table = 'timeline_entries' AND p.source_id = e.${side}->>0 AND p.slug = e.${side}->>1
        AND te.date = (e.${side}->>2)::date AND md5(te.summary) = md5(e.${side}->>3) AND te.source = e.${side}->>4 LIMIT 1)
      UNION ALL SELECT f.id::text FROM facts f WHERE e.${side}_table = 'facts' AND f.id = ${NUMERIC_ID(`e.${side}_id`)}
      UNION ALL SELECT t.id::text FROM takes t WHERE e.${side}_table = 'takes' AND t.id = ${NUMERIC_ID(`e.${side}_id`)}`;
  const inputName = `CASE WHEN d.input_table = 'pages' THEN COALESCE((SELECT p.source_id || ':' || p.slug FROM pages p WHERE p.id = ${NUMERIC_ID('d.input_id')}), CASE WHEN d.input_id !~ '^[0-9]+$' THEN d.input_id END) END`;
  await inBatches<{ row: string }>(stx, 'lineage',
    `SELECT (to_jsonb(d) || jsonb_build_object('derived', ${from('derived')}, 'input', ${from('input')}, 'input_name', ${inputName}))::text AS row FROM derivation_inputs d`, async rows => {
    await tx.executeRaw(
      `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
       SELECT e.derived_table, d.id, e.input_table, i.id, e.source_id, e.created_at
         FROM jsonb_to_recordset($1::text::jsonb) AS e(derived_table text, derived_id text, input_table text, input_id text, source_id text, created_at timestamptz, derived jsonb, input jsonb, input_name text)
        CROSS JOIN LATERAL (${to('derived')}) d LEFT JOIN LATERAL (${to('input')}) f ON TRUE CROSS JOIN LATERAL (SELECT COALESCE(f.id, e.input_name) AS id) i
        WHERE i.id IS NOT NULL
       ON CONFLICT DO NOTHING`, [`[${rows.map(r => r.row).join(',')}]`]);
  });
}

/** Copies the takes and runs `switchOver`. When a take couldn't be copied, prints which one, sets the exit verdict and doesn't switch. */
export async function copyTakesAndSwitch(source: BrainEngine, target: BrainEngine, move: CopiedPages, switchOver: () => void, progress: ProgressReporter): Promise<MigrateTakesResult> {
  console.log('Copying takes...');
  progress.start('migrate.copy_takes');
  const result = await copyTakesThenSwitch(source, target, move, switchOver, () => progress.tick(1));
  progress.finish();
  for (const f of result.failed) {
    if (f.row === THE_SWITCH) console.error(`\nThe move stopped before the switch, so this brain stays in use: ${f.reason}.`);
    else {
      console.error(`\nNo takes were copied: the target refused ${f.row} (${f.code}): ${f.reason}`);
      console.error('The active engine was NOT switched. Fix the cause, then re-run `gbrain migrate`; takes are copied again from the start.');
    }
    setCliExitVerdict(1);
  }
  return result;
}

export function takesSummary(result: MigrateTakesResult | null): string {
  if (!result) return '0 (not copied yet: takes go last, once everything else is in)';
  const notes = [
    result.failed.length > 0 ? 'FAILED, none copied' : '',
    result.linked > 0 ? `with ${result.linked} linked row(s)` : '',
    result.on_deleted_pages > 0 ? `${result.on_deleted_pages} on deleted pages not copied` : '',
    result.embeddings_dropped > 0 ? `${result.embeddings_dropped} embedding(s) dropped, so run a re-embed on the target` : '',
  ].filter(Boolean).join('; ');
  return notes ? `${result.copied} (${notes})` : String(result.copied);
}
