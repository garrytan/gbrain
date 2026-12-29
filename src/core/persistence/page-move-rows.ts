/**
 * The rows a page takes along when it moves to another source (page-move.ts, #295631). The page keeps its id, so what hangs
 * on the id (chunks and their vectors, links, tags, timeline, versions, takes, the pinned page state) follows by itself.
 * Everything keyed by source and slug is listed here, once:
 *
 *   MOVES   the row belongs to the page and its source changes
 *   COPIES  a withdrawal or purge record: it stays, and the target gets the same one, so a forgotten claim stays forgotten in
 *           both sources, also after the page moves back
 *   STAYS   the table names a source and a page, and its rows stay where they are, with the reason
 *
 * test/pages-move.test.ts compares the three lists with the tables of the live schema, so a new table has to be placed.
 */
import type { BrainEngine } from '../engine.ts';
import { nameKeyPagesSql } from '../entities/basename-dirs.ts';
import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql, readFromPageAloneSql } from '../facts/gone-page-facts.ts';
import { factKeyRuledSql, factProvenanceOriginRuledSql, factProvenancePagesAllowedSql, factProvenanceSlugSql } from '../facts/provenance-slug-sql.ts';
import { privacyPartSql, privatePagesFilterFragment } from '../search/private-visibility.ts';
import { resealPageOriginals } from '../secret-store/store.ts';
import { claimContextFacts, closeDoubtfulFacts } from './context-facts.ts';
import { LIMITED_SQL } from './kept-pages.ts';
import { followRename } from './moved-on.ts';

/** `opens`: the page leaves someone's private source and is opened on purpose. `near`: the facts to look at (nearFacts). */
export interface MoveKeys { from: string; to: string; from_incarnation: string; to_incarnation: string; slug: string; page_id: number; opens: boolean; near: NearFacts }
/** Every fact of the two sources that can have to do with the page, found when the highest fact id was `up_to`. */
export interface NearFacts { ids: number[]; up_to: number }
type Exec = Pick<BrainEngine, 'executeRaw'>;
type Row = Record<string, unknown>;
const FACTS_PER_STATEMENT = 1000;

/** Binds the `:name` parameters a statement uses, so none is sent unused (Postgres cannot type those). */
function bind(sql: string, keys: MoveKeys): [string, unknown[]] {
  const params: unknown[] = [], at = new Map<string, number>();
  const text = sql.replace(/(?<!:):(from_incarnation|to_incarnation|from|to|slug|page_id|near)\b/g, (_, name: Exclude<keyof MoveKeys, 'opens'>) => {
    if (!at.has(name)) at.set(name, params.push(name === 'near' ? keys.near.ids : keys[name]));
    return `$${at.get(name)}::${name === 'near' ? 'bigint[]' : name === 'page_id' ? 'bigint' : name.endsWith('incarnation') ? 'uuid' : 'text'}`;
  });
  return [text, params];
}

/** GBrain read the fact out of a page other than this one, and it is filed on none. A name some lanes record counts only while a page has it: it can be a session's. */
const fromAnotherPageSql = (f: string) => `((${f}.source IN (${PAGE_EXTRACTION_SOURCE_LIST.map(source => `'${source}'`).join(', ')}) AND COALESCE(${contextHeadSql(f)}, '') NOT IN ('', :slug))
  OR EXISTS (SELECT 1 FROM pages o WHERE o.source_id = ${f}.source_id AND o.slug = ${factProvenanceSlugSql(f)} AND o.slug <> :slug))`;
/**
 * A fact that lives on the page: written in its facts table, read out of its text, or saved about it with no page of its
 * own. A page that is opened on purpose doesn't take the last kind: opening a page says nothing about what the private
 * source remembers besides it.
 */
const ownFactSql = (f: string, opens: boolean, source = ':from') => `(${f}.id = ANY(:near) AND ${f}.source_id = ${source} AND (${f}.source_markdown_slug = :slug OR ${readFromPageAloneSql(f, ':slug')}${opens ? '' : ` OR (${f}.source_markdown_slug IS NULL AND ${f}.entity_slug = :slug AND NOT COALESCE(${fromAnotherPageSql(f)}, false))`}))`;
/** A fact that names the page, by its slug or as the bare name `recall` reads as that page. */
const aboutSql = (f: string) => `${f}.id = ANY(:near) AND ${f}.source_id = :from AND (${f}.entity_slug = :slug OR (strpos(${f}.entity_slug, '/') = 0 AND :slug = ANY(${nameKeyPagesSql(`${f}.entity_slug`)})))`;
/** What another page, or the private source itself, holds about this page: it stays. */
const foreignFactSql = (f: string, opens: boolean) => `(${aboutSql(f)} AND NOT COALESCE(${ownFactSql(f, opens)}, false))`;
const NAMES = `SELECT :slug UNION SELECT a.alias_slug FROM slug_aliases a WHERE a.source_id = :from AND a.canonical_slug = :slug
    UNION SELECT h.old_slug FROM slug_rename_history h WHERE h.source_id = :from AND h.new_slug = :slug`;
const MADE_FACTS = "FROM derivation_inputs d WHERE d.derived_table = 'facts' AND d.input_table = 'pages' AND d.input_id IN (:page_id::text, :from || ':' || :slug)";
/** A fact made from the page, under its name or one it had before, wherever it is filed. */
const madeFromSql = (f: string) => `(${f}.id = ANY(:near) AND ${f}.source_id = :from AND (${factProvenanceSlugSql(f)} IN (${NAMES})
  OR ${f}.id::text IN (SELECT d.derived_id ${MADE_FACTS})))`;

/**
 * The facts every statement below looks at. No index finds an expired fact by what it is about, so this one query reads the
 * facts of both sources once. It runs before the publication, whose statements have five seconds and whose locks other
 * writes wait for; `nearNow` adds what came since, by index.
 */
export async function nearFacts(exec: Exec, page: Omit<MoveKeys, 'near'>): Promise<NearFacts> {
  const keys = { ...page, near: { ids: [], up_to: 0 } };
  const [last] = await exec.executeRaw<{ id: string }>('SELECT COALESCE(max(id), 0) AS id FROM facts');
  const rows = await exec.executeRaw<Row>(...bind(`WITH names AS MATERIALIZED (SELECT array_agg(n.slug) AS all_names FROM (${NAMES}) n(slug))
    SELECT f.id FROM facts f, names WHERE f.source_id IN (:from, :to) AND (f.source_markdown_slug = :slug OR f.entity_slug = :slug
      OR ${contextHeadSql('f')} = ANY(all_names) OR ${factProvenanceSlugSql('f')} = ANY(all_names)
      OR (strpos(f.entity_slug, '/') = 0 AND :slug = ANY(${nameKeyPagesSql('f.entity_slug')})))
    UNION SELECT d.derived_id::bigint ${MADE_FACTS}`, keys));
  return { ids: rows.map(row => Number(row.id)), up_to: Number(last!.id) };
}

/** `keys` with the facts written or renamed since `nearFacts` as well. */
async function nearNow(tx: Exec, keys: MoveKeys): Promise<MoveKeys> {
  const live = (column: string, values: string) => `SELECT f.id FROM facts f WHERE f.source_id IN (:from, :to) AND f.expired_at IS NULL AND f.${column} IN (${values})`;
  const rows = await tx.executeRaw<Row>(...bind(`${live('source_markdown_slug', ':slug')} UNION ${live('entity_slug', ':slug')}
    UNION ${live('source_session', `SELECT lane || n.slug FROM (${NAMES}) n(slug), unnest(ARRAY['put_page:', 'sync:']) lane`)}
    UNION SELECT f.id FROM facts f WHERE f.source_id IN (:from, :to) AND f.source_markdown_slug IS NULL AND md5(${contextHeadSql('f')}) IN (SELECT md5(n.slug) FROM (${NAMES}) n(slug))
    UNION SELECT d.derived_id::bigint ${MADE_FACTS}
    UNION SELECT f.id FROM facts f WHERE f.id > ${keys.near.up_to} AND f.source_id IN (:from, :to)`, keys));
  return { ...keys, near: { ...keys.near, ids: [...new Set([...keys.near.ids, ...rows.map(row => Number(row.id))])] } };
}

const GENERATION_KEYS = "ARRAY['source_slug:' || :slug, 'depth:' || :slug, 'page:' || :slug || ':conversation']";

const bySlug = (table: string, column = 'slug', free = '') => `UPDATE ${table} t SET source_id = :to WHERE t.source_id = :from AND t.${column} = :slug${free}`;
const byPage = (table: string) => `UPDATE ${table} t SET source_id = :to WHERE t.source_id = :from AND t.page_id = :page_id`;

/** Copied before anything moves: the guards on `facts` read these in the source a fact enters. */
const copies = (opens: boolean): ReadonlyArray<readonly [table: string, sql: string]> => [
  ['fact_withdrawals', `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at)
    SELECT :to, w.visibility, w.subject, w.fact_hash, w.withdrawn_at FROM fact_withdrawals w WHERE w.source_id = :from AND (w.subject = :slug
      OR (w.visibility, w.subject, w.fact_hash) IN (SELECT f.visibility, subject, fact_hash FROM facts f, unnest(ARRAY['*', f.entity_slug]) subject,
        unnest(ARRAY[gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)]) fact_hash WHERE ${ownFactSql('f', opens)}))
    ON CONFLICT DO NOTHING`],
  ['fact_purges', `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, request_id, actor, reason, purged_at)
    SELECT :to, p.visibility, p.subject, p.fact_hash, p.request_id, p.actor, p.reason, p.purged_at FROM fact_purges p WHERE p.source_id = :from AND p.subject IN ('*', :slug)
    ON CONFLICT DO NOTHING`],
  ['take_purges', `INSERT INTO take_purges (source_id, subject, claim_hash, request_id, purged_at)
    SELECT :to, p.subject, p.claim_hash, p.request_id, p.purged_at FROM take_purges p WHERE p.source_id = :from AND p.subject IN ('*', :slug)
    ON CONFLICT DO NOTHING`],
];

/** Run in this order after the page row changed its source. */
const moves = (opens: boolean): ReadonlyArray<readonly [table: string, sql: string]> => [
  ['facts', `UPDATE facts t SET source_id = :to WHERE ${ownFactSql('t', opens)}`],
  ['derived_generation_attempts', `UPDATE derived_generation_attempts t SET source_id = :to WHERE t.source_id = :from AND t.owner_key = ANY(${GENERATION_KEYS})`],
  ['derived_generation_activations', `UPDATE derived_generation_activations t SET source_id = :to WHERE t.source_id = :from AND t.owner_key = ANY(${GENERATION_KEYS})`],
  ['derived_generations', `UPDATE derived_generations t SET source_id = :to WHERE t.source_id = :from AND t.owner_key = ANY(${GENERATION_KEYS})`],
  ['page_aliases', bySlug('page_aliases')],
  ['slug_aliases', bySlug('slug_aliases', 'canonical_slug', ' AND NOT EXISTS (SELECT 1 FROM slug_aliases o WHERE o.source_id = :to AND o.alias_slug = t.alias_slug)')],
  ['slug_rename_history', bySlug('slug_rename_history', 'new_slug', ' AND NOT EXISTS (SELECT 1 FROM slug_rename_history o WHERE o.source_id = :to AND o.old_slug = t.old_slug AND o.new_slug = t.new_slug)')],
  ['mention_gazetteer_entries', bySlug('mention_gazetteer_entries', 'target_slug', ' AND NOT EXISTS (SELECT 1 FROM mention_gazetteer_entries o WHERE o.source_id = :to AND o.name_norm = t.name_norm AND o.target_slug = t.target_slug AND o.case_sensitive = t.case_sensitive)')],
  ['page_mention_state', byPage('page_mention_state')],
  ['take_proposals', bySlug('take_proposals', 'page_slug')],
  ['open_loops', bySlug('open_loops', 'page_slug', ' AND NOT EXISTS (SELECT 1 FROM open_loops o WHERE o.source_id = :to AND o.dedup_key = t.dedup_key)')],
  ['core_edit_notices', byPage('core_edit_notices')],
  ['files', byPage('files')],
  ['chronicle_page_state', byPage('chronicle_page_state')],
  ['chronicle_judge_reservations', byPage('chronicle_judge_reservations')],
  ['question_evidence', byPage('question_evidence')],
  ['write_gate_holds', byPage('write_gate_holds')],
  ['entity_identities', byPage('entity_identities')],
  ['secret_store_occurrence', byPage('secret_store_occurrence')],
  ['link_transitions', 'UPDATE link_transitions t SET source_id = :to WHERE t.source_id = :from AND (t.origin_page_id = :page_id OR (t.origin_page_id IS NULL AND t.from_page_id = :page_id))'],
  ['link_edge_proposals', 'UPDATE link_edge_proposals t SET source_id = :to WHERE t.source_id = :from AND t.from_page_id = :page_id'],
  ['wanted_links', 'UPDATE wanted_links t SET source_id = :to WHERE t.source_id = :from AND t.origin_page_id = :page_id'],
  ['context_volunteer_events', bySlug('context_volunteer_events')],
  ...(['needs_rederive', 'derivation_inputs'] as const).map(table => [table, `UPDATE ${table} t SET source_id = :to WHERE t.source_id = :from AND (t.derived_table, t.derived_id) IN (SELECT 'pages', :page_id::text
    UNION ALL SELECT 'facts', f.id::text FROM facts f WHERE ${ownFactSql('f', opens, ':to')}
    UNION ALL SELECT 'takes', k.id::text FROM takes k WHERE k.page_id = :page_id
    UNION ALL SELECT 'timeline_entries', e.id::text FROM timeline_entries e WHERE e.page_id = :page_id)`] as const),
];

/** Tables that name a source and a page (by slug or id) and whose rows a move leaves where they are. */
export const STAYS: Readonly<Record<string, string>> = {
  belief_events: 'history of the old source; the ledger closes it there and opens it in the target',
  belief_page_lifetimes: 'written by the ledger',
  belief_redactions: 'history of the old source',
  chunk_fts: 'follows the page through a trigger',
  extract_atoms_page_state: 'carried by hand in rehomeRows: a trigger drops it when the source changes',
  link_relationships: 'computed again from the links',
  page_body_manifest: 'only pages stored in segments, which do not move',
  page_body_stagings: 'only pages stored in segments, which do not move',
  page_projection_jobs: 'queued by a trigger',
  page_purges: 'a purge of the old source says nothing about the target',
  page_write_guards: 'a lock row',
  persistence_requests: 'receipts of the old source',
  persistence_effects: 'receipts of the old source',
  kept_pages: 'the owner\'s copies of deleted pages; a purge finds them by the page\'s number in any source',
  guest_marks: 'only pages of guest sources, which do not move',
  guest_promotions: 'only pages of guest sources, which do not move',
  ingest_applied_captures: 'which capture was already saved; its receipt',
  entity_identity_reviews: 'a decision already made; the identity itself moves',
  fact_relink_attempts: 'a log',
  learning_items: 'a list already shown',
  memory_proposals: 'a proposal names the source it was made for',
  people_promotion_receipts: 'a receipt',
  pinned_questions: 'the question lives in its source; its answer page is a page like any other',
  query_cache: 'the page generation clock drops it',
  retrieval_event_pages: 'what a past search returned',
  retrieval_event_links: 'what a past search returned',
  session_context_state: 'what one session was shown',
  page_segment_derivation_purges: 'only pages stored in segments, which do not move',
};

export const movedTables = (): string[] => [...new Set([...moves(false), ...copies(false)].map(([table]) => table))];

/** Rows left in the target under this page's name (a purged page's, for example) that the move would mix with its own. */
export async function targetLeftovers(exec: Exec, keys: MoveKeys): Promise<string[]> {
  const rows = await exec.executeRaw<{ what: string }>(...bind(`SELECT 'facts' AS what WHERE EXISTS (SELECT 1 FROM facts f WHERE f.id = ANY(:near) AND f.source_id = :to AND (f.source_markdown_slug = :slug OR ${readFromPageAloneSql('f', ':slug')}))
    UNION ALL SELECT 'generated notes' WHERE EXISTS (SELECT 1 FROM derived_generations g WHERE g.source_id = :to AND g.owner_key = ANY(${GENERATION_KEYS}))
    UNION ALL SELECT 'proposed takes' WHERE EXISTS (SELECT 1 FROM take_proposals p WHERE p.source_id = :to AND p.page_slug = :slug)
    UNION ALL SELECT 'aliases' WHERE EXISTS (SELECT 1 FROM page_aliases a WHERE a.source_id = :to AND a.slug = :slug)`, await nearNow(exec, keys)));
  return rows.map(row => row.what);
}

export interface MoveCounts { facts: number; facts_elsewhere: number; loops_kept: number }
export async function moveCounts(exec: Exec, keys: MoveKeys): Promise<MoveCounts> {
  const [row] = await exec.executeRaw<{ facts: string; elsewhere: string; loops: string }>(...bind(`SELECT (SELECT count(*) FROM facts f WHERE ${ownFactSql('f', keys.opens)} AND f.expired_at IS NULL) AS facts,
    (SELECT count(*) FROM facts f WHERE ${foreignFactSql('f', keys.opens)} AND f.expired_at IS NULL) AS elsewhere,
    (SELECT count(*) FROM open_loops l JOIN open_loops o ON o.source_id = :to AND o.dedup_key = l.dedup_key WHERE l.source_id = :from AND l.page_slug = :slug) AS loops`, keys));
  return { facts: Number(row!.facts), facts_elsewhere: Number(row!.elsewhere), loops_kept: Number(row!.loops) };
}

/**
 * Puts the page and its rows in the target source. The caller holds both page keys, writes as the coordinator of both
 * sources and keeps the stored trust tiers: nothing here authors text.
 */
export async function rehomeRows(tx: BrainEngine, planned: MoveKeys): Promise<{ facts: number[] }> {
  const keys = await nearNow(tx, planned);
  const run = (sql: string) => tx.executeRaw<Row>(...bind(sql, keys));
  // A person who is on every page can have thousands of facts, and each one is checked, so a statement takes FACTS_PER_STATEMENT of them.
  const runByFacts = async (sql: string) => {
    const rows: Row[] = [];
    for (let at = 0; at === 0 || at < keys.near.ids.length; at += FACTS_PER_STATEMENT) {
      rows.push(...await tx.executeRaw<Row>(...bind(sql, { ...keys, near: { ...keys.near, ids: keys.near.ids.slice(at, at + FACTS_PER_STATEMENT) } })));
    }
    return rows;
  };
  // Facts read out of the page under a name it had before take the present one and go along; where that can't be told, they stay and close.
  await claimContextFacts(tx, keys.from, [keys.slug]);
  await closeDoubtfulFacts(tx, [keys.page_id]);
  // The target has neither the other pages such a fact is about or was made from nor their folder's rules, so if one of them is hidden, or a rule covers one that is gone, the fact needs a mark of its own. One in the page's own facts table stands in the page's text and is read with it.
  const open = `EXISTS (SELECT 1 FROM pages p WHERE p.id = pp.id AND ${privatePagesFilterFragment('p')} AND NOT ${LIMITED_SQL})`;
  await runByFacts(`UPDATE facts t SET visibility = 'private' WHERE ${ownFactSql('t', keys.opens)} AND (t.source_markdown_slug IS NULL OR t.row_num IS NULL) AND t.visibility = 'world'
    AND (NOT ${factProvenancePagesAllowedSql('t', `pp.id = :page_id OR ${open}`)} OR NOT (true ${factProvenanceOriginRuledSql('t', { satisfiedArraySql: 'ARRAY[]::text[]' })}) OR (t.entity_slug IS NOT NULL AND t.entity_slug <> :slug AND (${factKeyRuledSql('t', 'ARRAY[]::text[]')})) OR EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = :from AND pp.id <> :page_id AND NOT ${open}
      AND (pp.slug = t.entity_slug OR (strpos(t.entity_slug, '/') = 0 AND pp.slug = ANY(${nameKeyPagesSql('t.entity_slug')})))))`);
  // A fact is hidden while the page it is about is private in the fact's own source. With the page gone, only its own mark hides it; the same goes for one that was made from the page.
  const [page] = await run(`SELECT NOT ${privacyPartSql('p')} AS hidden FROM pages p WHERE p.id = :page_id`);
  if (page!.hidden === true) await runByFacts(`UPDATE facts t SET visibility = 'private' WHERE (${foreignFactSql('t', keys.opens)} OR (${madeFromSql('t')} AND NOT COALESCE(${ownFactSql('t', keys.opens)}, false))) AND t.visibility = 'world'`);
  // Whatever names the page as what it was made from, in any source, keeps naming it: the page's rules go on hiding it, and a purge finds it.
  await run(`UPDATE derivation_inputs d SET input_id = :to || ':' || :slug WHERE d.input_table = 'pages' AND d.input_id = :from || ':' || :slug
    AND NOT EXISTS (SELECT 1 FROM derivation_inputs o WHERE o.derived_table = d.derived_table AND o.derived_id = d.derived_id AND o.input_table = 'pages' AND o.input_id = :to || ':' || :slug)`);
  for (const [, sql] of copies(keys.opens)) await (sql.includes(':near') ? runByFacts : run)(sql);
  // A trigger forgets that the page was already read for atoms when its source changes, and reading it again costs money.
  const scanned = await run('SELECT to_jsonb(s) AS state FROM extract_atoms_page_state s WHERE s.page_id = :page_id');
  await run(`UPDATE pages p SET source_id = :to, source_path = NULL, withheld_source_path = NULL, database_only_reason = NULL,
    source_uri = CASE WHEN p.source_uri LIKE 'file:%' THEN NULL ELSE p.source_uri END WHERE p.id = :page_id AND p.source_id = :from AND p.slug = :slug`);
  if (scanned.length) {
    await tx.executeRaw(`INSERT INTO extract_atoms_page_state SELECT r.* FROM jsonb_populate_recordset(NULL::extract_atoms_page_state, $1::text::jsonb) r ON CONFLICT DO NOTHING`,
      [JSON.stringify(scanned.map(row => ({ ...row.state as object, source_incarnation: keys.to_incarnation })))]);
  }
  let facts: number[] = [];
  for (const [table, sql] of moves(keys.opens)) {
    const rows = await (sql.includes(':near') ? runByFacts : run)(table === 'facts' ? `${sql} RETURNING t.id` : sql);
    if (table === 'facts') facts = rows.map(row => Number(row.id));
  }
  await run('UPDATE open_loops t SET counterparty_source_id = :to WHERE t.counterparty_source_id = :from AND t.counterparty_slug = :slug');
  await followRename(tx, keys.page_id);
  // A sealed original goes along when only this page refers to it; the plan refuses a page that shares one (sharedSecret).
  await resealPageOriginals(tx, keys.page_id, keys.to);
  return { facts };
}

/** Does the page refer to a sealed original that another page or a commit also refers to, or that the target already holds? */
export async function sharedSecret(exec: Exec, keys: MoveKeys): Promise<boolean> {
  return (await exec.executeRaw(...bind(`SELECT 1 FROM secret_store_occurrence o JOIN secret_store s ON s.id = o.entry_id WHERE o.source_id = :from AND o.page_id = :page_id
    AND (EXISTS (SELECT 1 FROM secret_store_occurrence x WHERE x.entry_id = o.entry_id AND x.page_id IS DISTINCT FROM o.page_id)
      OR EXISTS (SELECT 1 FROM secret_store y WHERE y.source_id = :to AND y.value_mac = s.value_mac)) LIMIT 1`, keys))).length > 0;
}
