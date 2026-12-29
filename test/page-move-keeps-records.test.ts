/**
 * When a page moves to another row (a sync rename that fell back to a new page, a duplicate page that is merged into the
 * page that stays, and `gbrain repair rename-identity`), every record of the page moves along. The old row is soft-deleted and purged later, and the purge takes whatever is
 * still on it. engine-sql/page-move.ts lists every table that names a page; the first test compares that list with the
 * database's own tables, so a new table cannot be forgotten.
 *
 * PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { PAGE_MOVE_TABLES } from '../src/core/engine-sql/page-move.ts';
import { SLUG_COLUMNS_EXEMPT, SLUG_COLUMNS_MOVED } from '../src/core/repair/slug-spelling.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { extractTakesFromDb } from '../src/core/cycle/extract-takes.ts';
import { renderTakesFence, type ParsedTake } from '../src/core/takes-fence.ts';
import { SLUG_STORES } from '../src/core/engine-sql/purge-slug-stores.ts';
import { edgePairHash, refreshRelationships } from '../src/core/link-relationships.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { sameReaders } from '../src/core/persistence/same-readers.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-page-move-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

type Row = Record<string, any>;
interface Ids { old: number; peer: number; other: number; oldSlug: string; source: string }

/** One row per table that has to move, on the old page `$1`. `p` is a page that stays. */
const SEEDS: Record<string, (ids: Ids) => [string, unknown[]]> = {
  links: i => ["INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'advises', 'stated by hand', 'manual')", [i.old, i.peer]],
  link_transitions: i => ["INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) VALUES ($3, $2, $1, 'advises', 'start', '2020-03-01', 'manual')", [i.old, i.peer, i.source]],
  link_relationships: i => [`INSERT INTO link_relationships (from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, recorded_at, evidence_hash)
    VALUES ($2, $1, 'advises', 'all', $3, 'state', '{}', 'live', '2020-03-02', 'x')`, [i.old, i.peer, i.source]],
  link_edge_proposals: i => ["INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status, ending_to_page_id) VALUES ($4, $2, $1, $3, 'works_at', 'h1', 'rejected', $1)", [i.old, i.peer, i.other, i.source]],
  wanted_links: i => ["INSERT INTO wanted_links (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, context, checked_at) VALUES ($1, $2, 'body', 'slug', $2, 'people/not-yet', 'mentions', '', now())", [i.old, i.source]],
  timeline_entries: i => ["INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-01-02', 'manual', 'Joined the board', 'told by phone')", [i.old]],
  takes: i => ["INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_at, resolved_quality, resolved_outcome) VALUES ($1, 1, 'Ships in May', 'bet', 'alice-example', 0.7, '2024-06-01', 'correct', true)", [i.old]],
  synthesis_evidence: i => ['INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($2, $1, 1, 3)', [i.old, i.peer]],
  drift_decisions: i => ["INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) SELECT id, page_id, row_num, 0.4, 'new facts' FROM takes WHERE page_id = $1", [i.old]],
  tags: i => ["INSERT INTO tags (page_id, tag, tag_source) VALUES ($1, 'by-hand', 'added')", [i.old]],
  raw_data: i => ["INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'crm', '{\"seats\": 4}')", [i.old]],
  files: i => ["INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ($2, $3, $1, 'deck.pdf', $2 || '/deck.pdf', 'c0', '{}')", [i.old, i.source, i.oldSlug]],
  secret_store_occurrence: i => [`WITH e AS (INSERT INTO secret_store (id, source_id, rule, ciphertext, nonce, tag, key_id, value_mac) VALUES ('ss_' || substr(md5($2), 1, 12), $2, 'api_key', 'sealed', 'nonce', 'tag', '0123456789abcdef', md5($2) || md5($2)) RETURNING id)
    INSERT INTO secret_store_occurrence (entry_id, source_id, page_id, slug, field, origin) SELECT id, $2, $1, $3, 'compiled_truth', 'repair' FROM e`, [i.old, i.source, i.oldSlug]],
  page_versions: i => ["INSERT INTO page_versions (page_id, compiled_truth, frontmatter) VALUES ($1, 'older text', '{}')", [i.old]],
  entity_identities: i => ["INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, canonical) VALUES ('person-' || $2, $2, $1, 'manual', true)", [i.old, i.source]],
  page_label_guards: i => ["INSERT INTO page_label_guards (page_id, tier) VALUES ($1, 'operator_curated')", [i.old]],
  guest_marks: i => ["INSERT INTO guest_marks (page_id, source_id, slug_at_write, audience_member, group_slug, sender_label, saved_at, writer_kind, writer_id) VALUES ($1, $2, $3, 'bob-example', 'g', 'Bob', now(), 'cli', 'w')", [i.old, i.source, i.oldSlug]],
  guest_promotions: i => ["INSERT INTO guest_promotions (guest_page_id, target_source_id, target_slug, promoted_by_kind, promoted_by_id) VALUES ($1, $2, 'notes/kept', 'cli', 'w')", [i.old, i.source]],
  learning_items: i => ["INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, state, decided_at, decided_by) VALUES ($3::uuid, $2, 'duplicate_to_confirm', 'pages', $1, 'answered', now(), 'owner')", [i.old, i.source, randomUUID()]],
  trust_proposals: i => ["INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, after_state, proposer) VALUES ('forget', $2, 'pages', $1, '{}', '{\"a\": 1}', 'test')", [i.old, i.source]],
  derivation_inputs: i => ["INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $2::int::text, 'pages', $1::int::text, $3)", [i.old, i.peer, i.source]],
  needs_rederive: i => ["INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1::int::text, $2, 'test')", [i.old, i.source]],
  write_gate_receipts: i => [`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families, reasons, acknowledged_at, acknowledged_by)
    VALUES ('pages', $1::int::text, $2, 'c1', 'flag', 1, 'flag', '{}', '{}', now(), 'owner')`, [i.old, i.source]],
  write_gate_holds: i => [`INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, payload) VALUES ('fact', $2, $3, $1, 'fp', 1, 'quarantine', '{}')`, [i.old, i.source, i.oldSlug]],
  core_edit_notices: i => ["INSERT INTO core_edit_notices (source_id, slug, page_id, base_text, actor) VALUES ($2, $3, $1, 'text before the edit', 'agent')", [i.old, i.source, i.oldSlug]],
  question_evidence: i => ["INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, page_id, page_slug) VALUES (1, 1, 's1', 'page', $2, $1, $3)", [i.old, i.source, i.oldSlug]],
  open_loops: i => ["INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, page_slug, status, detector) VALUES ($1, 'k1', 'commitment_owed_by_me', 'Send the deck', $2, 'open', 'manual')", [i.source, i.oldSlug]],
  take_proposals: i => ["INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, acted_by) VALUES ($1, $2, 'c', 'v', 'r', 'rejected', 'Raises in June', 'bet', 'alice-example', 0.5, 'm', 'owner')", [i.source, i.oldSlug]],
  page_retrievals: i => ["INSERT INTO page_retrievals (page_id, last_retrieved_at) VALUES ($1, '2024-05-01') ON CONFLICT (page_id) DO UPDATE SET last_retrieved_at = EXCLUDED.last_retrieved_at", [i.old]],
  retrieval_feedback: i => [`WITH e AS (INSERT INTO retrieval_events (id, op) VALUES ('ev-' || $1, 'search') RETURNING id)
    INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, rating, weight_before, weight_after) SELECT id, 'explicit', k.kind, $1, k.key, 5, 0.5, 0.6 FROM e,
      (VALUES ('page', $2::text), ('link', $2::text || '|advises|people/peer-example'), ('link', 'people/peer-example|advises|' || $2::text)) AS k(kind, key)`, [i.source, i.oldSlug]],
  retrieval_weights: i => ["INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight, updates) VALUES ($1, 'page', $2::text, 0.6, 1), ($1, 'link', $2::text || '|advises|people/peer-example', 0.7, 1)", [i.source, i.oldSlug]],
  people_promotion_receipts: i => [`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, step, plan)
    VALUES ('r-' || $1::text, $1, 'x', 'c1', 'd', 'create', $2::text, 'committed', 'done', jsonb_build_object('target', $2::text, 'title', 'Kept', 'moves', jsonb_build_array(jsonb_build_object('id', (SELECT id FROM f), 'page', $2::text))))`
    .replace('INSERT INTO people', `WITH f AS (INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, source) VALUES ($1, $2::text, $2::text, 'Knows the plan', 'test') RETURNING id) INSERT INTO people`), [i.source, i.oldSlug]],
  owner_only_marks: i => ["INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', $1::int::text)", [i.old]],
};
/** Tables besides SLUG_STORES whose rows a purge deletes or clears by the page's slug (feedback/store.ts, purge-name-stores.ts, people/purge.ts). */
const PURGED_BY_SLUG = ['retrieval_event_pages', 'retrieval_event_links', 'retrieval_feedback', 'retrieval_weights', 'eval_candidates', 'context_volunteer_events', 'mention_gazetteer_entries', 'people_promotion_receipts'];
/** Moved by their own functions, or covered by a test of their own below. */
const SEEDED_ELSEWHERE = ['slug_aliases', 'slug_rename_history', 'page_aliases', 'page_body_manifest'];

type Way = 'rename' | 'merge';
const WAYS = [['rename', ''], ['merge', ' (a merge of duplicates)']] as const;

for (const kind of testBackends()) describe(`a page's records move with it (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); if (close) await close(); else await engine.disconnect(); });

  const rows = <T = Row>(sql: string, params: unknown[] = []) => engine.executeRaw<T>(sql, params);
  const run = (sql: string, params: unknown[] = []) => maintenanceTransaction(engine, tx => tx.executeRaw<Row>(sql, params));
  const put = async (source: string, slug: string, type = 'person') =>
    Number((await engine.putPage(slug, { type, title: slug, compiled_truth: `${slug} body.` }, { sourceId: source })).id);

  /** A source with an old page, the page it became, and two pages that stay. `merge` puts the old page into the other one as a duplicate, which deletes it. */
  async function pair(way: Way = 'rename'): Promise<Ids & { now: number; nowSlug: string; move: () => Promise<unknown>; purge: () => Promise<void> }> {
    const source = `mv-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await rows("INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}')", [source]);
    const ids = { source, oldSlug: 'people/old-example', nowSlug: 'people/new-example', peer: await put(source, 'people/peer-example'), old: await put(source, 'people/old-example'),
      other: await put(source, 'companies/other-example', 'company'), now: 0 };
    ids.now = await put(source, ids.nowSlug);
    const merge = () => maintenanceTransaction(engine, async tx => {
      await tx.lockPageKeys([{ sourceId: source, slug: ids.nowSlug }, { sourceId: source, slug: ids.oldSlug }]);
      const [row] = await tx.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [source]);
      return mergeTwinInto(tx, { sourceId: source, incarnation: row!.incarnation, survivor: { page_id: ids.now, slug: ids.nowSlug }, twin: { page_id: ids.old, slug: ids.oldSlug } });
    });
    const move = () => way === 'merge' ? merge() : carryRenameIdentity(engine, source, ids.oldSlug, ids.nowSlug);
    const purge = async () => {
      await engine.softDeletePage(ids.oldSlug, { sourceId: source });
      await run("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [ids.old]);
      await engine.purgeDeletedPages(72, { onlyIds: [ids.old] });
      expect(await rows('SELECT 1 FROM pages WHERE id = $1', [ids.old])).toEqual([]);
    };
    return { ...ids, move, purge };
  }
  const fence = (claims: string[]) => renderTakesFence(claims.map((claim, i): ParsedTake => ({ rowNum: i + 1, claim, kind: 'bet', holder: 'alice-example', weight: 0.4, active: true })));
  const setText = (page: number, text: string) => run('UPDATE pages SET compiled_truth = $2 WHERE id = $1', [page, text]);
  const addTake = async (page: number, row: number, claim: string, extra: Row = {}) => {
    const set = Object.entries({ page_id: page, row_num: row, claim, kind: 'bet', holder: 'alice-example', weight: 0.4, ...extra });
    return Number((await run(`INSERT INTO takes (${set.map(([k]) => k).join(', ')}) VALUES (${set.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, set.map(([, v]) => v)))[0]!.id);
  };
  const claimsOn = async (page: number) => (await rows('SELECT row_num AS n, claim FROM takes WHERE page_id = $1 ORDER BY 1', [page])).map(r => `${r.n} ${r.claim}`);

  /** Raw data a move added for a row that could not have its key. */
  const added = async (page: number) => rows<{ source: string; data: Row }>("SELECT source, data FROM raw_data WHERE page_id = $1 AND source ~ '[(][0-9]+[)]$' ORDER BY source", [page]);

  /** Every column of the database that names a page: foreign keys, the usual names, and table-name/id pairs. */
  async function pageColumns(): Promise<Array<{ table: string; column: string }>> {
    return rows(`SELECT table_name AS "table", column_name AS "column" FROM (
        SELECT c.conrelid::regclass::text AS table_name, a.attname::text AS column_name FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
         WHERE c.contype = 'f' AND c.confrelid = 'pages'::regclass
        UNION
        SELECT c.table_name::text, c.column_name::text FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'pages'
           AND (c.column_name ~ '(^|_)page_ids?$' OR c.column_name ~ '(^|_)slugs?$' OR c.column_name = 'element_key' OR c.column_name IN ('target_table', 'related_table', 'derived_table', 'input_table', 'row_table'))
      ) x ORDER BY 1, 2`);
  }

  test('every table that names a page is on the list, with what a move does to it', async () => {
    // A slug that no purge deletes a row by and no rename follows is on the list of the slug spelling repair, with its reason.
    const spelled = (table: string, column: string) => `${table}.${column}` in SLUG_COLUMNS_EXEMPT || SLUG_COLUMNS_MOVED.includes(`${table}.${column}`);
    const found = new Set([...(await pageColumns()).filter(c => !spelled(c.table, c.column)).map(c => c.table), ...SLUG_STORES, ...PURGED_BY_SLUG]);
    expect([...found].filter(table => !(table in PAGE_MOVE_TABLES)).sort()).toEqual([]);
    const missing = await rows<{ t: string }>("SELECT t FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NULL", [Object.keys(PAGE_MOVE_TABLES)]);
    expect(missing.map(r => r.t).filter(t => t !== 'chunk_fts')).toEqual([]);
    const moves = Object.entries(PAGE_MOVE_TABLES).filter(([, entry]) => entry.rule === 'moves').map(([table]) => table);
    expect(moves.filter(table => !(table in SEEDS) && !SEEDED_ELSEWHERE.includes(table))).toEqual([]);
    for (const entry of Object.values(PAGE_MOVE_TABLES)) expect(entry.why.length).toBeGreaterThan(10);
  });

  for (const [way, by] of WAYS) test(`one record in every table that moves: all of it is on the surviving page, and is still there after the old page is purged${by}`, async () => {
    const p = await pair(way);
    const unseeded: string[] = [];
    for (const [table, seed] of Object.entries(SEEDS)) await run(...seed(p)).catch(error => unseeded.push(`${table}: ${error.message}`));
    expect(unseeded).toEqual([]);
    const [take] = await rows('SELECT id FROM takes WHERE page_id = $1', [p.old]);
    await p.move();

    const left: string[] = [];
    for (const { table, column } of await pageColumns()) {
      if (PAGE_MOVE_TABLES[table]?.rule !== 'moves' || table === 'owner_only_marks' || column.endsWith('_table') || column === 'element_key' || /slugs?$/.test(column) || column === 'page_ids') continue;
      if ((await rows(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [p.old])).length) left.push(`${table}.${column}`);
    }
    expect(left).toEqual([]);
    await p.purge();

    const one = async (sql: string, params: unknown[] = [p.now]) => (await rows(sql, params)) as Row[];
    expect(await one("SELECT to_page_id AS peer, context FROM links WHERE from_page_id = $1 AND link_source = 'manual'")).toEqual([{ peer: p.peer, context: 'stated by hand' }]);
    expect(await one("SELECT occurred_on::text AS day, producer FROM link_transitions WHERE from_page_id = $2 AND to_page_id = $1", [p.now, p.peer])).toEqual([{ day: '2020-03-01', producer: 'manual' }]);
    expect(await one("SELECT recorded_at < '2020-03-03' AS kept, status_now FROM link_relationships WHERE to_page_id = $1 AND from_page_id = $2 AND scope = 'all'", [p.now, p.peer])).toEqual([{ kept: true, status_now: 'live' }]);
    expect(await one("SELECT status, ending_to_page_id AS ending FROM link_edge_proposals WHERE from_page_id = $2 AND a_to_page_id = $1", [p.now, p.peer])).toEqual([{ status: 'rejected', ending: p.now }]);
    expect(await one('SELECT target_ref FROM wanted_links WHERE origin_page_id = $1')).toEqual([{ target_ref: 'people/not-yet' }]);
    expect(await one("SELECT summary, detail FROM timeline_entries WHERE page_id = $1")).toEqual([{ summary: 'Joined the board', detail: 'told by phone' }]);
    expect(await one('SELECT id, row_num, claim, resolved_quality FROM takes WHERE page_id = $1')).toEqual([{ id: take!.id, row_num: 1, claim: 'Ships in May', resolved_quality: 'correct' }]);
    expect(await one('SELECT synthesis_page_id AS by, take_row_num AS n, citation_index AS c FROM synthesis_evidence WHERE take_page_id = $1')).toEqual([{ by: p.peer, n: 1, c: 3 }]);
    expect(await one('SELECT reasoning, row_num FROM drift_decisions WHERE page_id = $1')).toEqual([{ reasoning: 'new facts', row_num: 1 }]);
    expect(await one('SELECT tag, tag_source FROM tags WHERE page_id = $1')).toEqual([{ tag: 'by-hand', tag_source: 'added' }]);
    expect(await one('SELECT source, data FROM raw_data WHERE page_id = $1')).toEqual([{ source: 'crm', data: { seats: 4 } }]);
    expect(await one('SELECT filename, page_slug FROM files WHERE page_id = $1')).toEqual([{ filename: 'deck.pdf', page_slug: p.nowSlug }]);
    expect(await one('SELECT slug FROM secret_store_occurrence WHERE page_id = $1')).toEqual([{ slug: p.nowSlug }]);
    expect(await one("SELECT compiled_truth FROM page_versions WHERE page_id = $1 AND compiled_truth = 'older text'")).toHaveLength(1);
    expect(await one('SELECT established_by, canonical FROM entity_identities WHERE page_id = $1')).toEqual([{ established_by: 'manual', canonical: true }]);
    expect(await one('SELECT tier FROM page_label_guards WHERE page_id = $1')).toEqual([{ tier: 'operator_curated' }]);
    expect(await one('SELECT audience_member FROM guest_marks WHERE page_id = $1')).toEqual([{ audience_member: 'bob-example' }]);
    expect(await one('SELECT target_slug FROM guest_promotions WHERE guest_page_id = $1')).toEqual([{ target_slug: 'notes/kept' }]);
    expect(await one("SELECT state, decided_by FROM learning_items WHERE target_table = 'pages' AND target_id = $1")).toEqual([{ state: 'answered', decided_by: 'owner' }]);
    expect(await one("SELECT action, status FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1")).toEqual([{ action: 'forget', status: 'pending' }]);
    expect(await one("SELECT derived_id FROM derivation_inputs WHERE input_table = 'pages' AND input_id = $1::int::text")).toEqual([{ derived_id: String(p.peer) }]);
    expect(await one("SELECT reason FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1::int::text")).toEqual([{ reason: 'test' }]);
    expect(await one("SELECT acknowledged_by FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = $1::int::text AND content_hash = 'c1'")).toEqual([{ acknowledged_by: 'owner' }]);
    expect(await one('SELECT fingerprint FROM write_gate_holds WHERE page_id = $1')).toEqual([{ fingerprint: 'fp' }]);
    expect(await one('SELECT slug, base_text FROM core_edit_notices WHERE page_id = $1')).toEqual([{ slug: p.nowSlug, base_text: 'text before the edit' }]);
    expect(await one('SELECT page_slug FROM question_evidence WHERE page_id = $1')).toEqual([{ page_slug: p.nowSlug }]);
    expect(await one('SELECT summary FROM open_loops WHERE source_id = $1 AND page_slug = $2', [p.source, p.nowSlug])).toEqual([{ summary: 'Send the deck' }]);
    expect(await one('SELECT status, acted_by FROM take_proposals WHERE source_id = $1 AND page_slug = $2', [p.source, p.nowSlug])).toEqual([{ status: 'rejected', acted_by: 'owner' }]);
    expect(await one("SELECT last_retrieved_at >= '2024-05-01' AS kept FROM page_retrievals WHERE page_id = $1")).toEqual([{ kept: true }]);
    expect(await one('SELECT element_kind AS kind, element_key AS key, rating FROM retrieval_feedback WHERE source_id = $1 ORDER BY 1 DESC, 2', [p.source])).toEqual([
      { kind: 'page', key: p.nowSlug, rating: 5 }, { kind: 'link', key: `${p.nowSlug}|advises|people/peer-example`, rating: 5 }, { kind: 'link', key: `people/peer-example|advises|${p.nowSlug}`, rating: 5 }]);
    expect(await one('SELECT element_key AS key, updates FROM retrieval_weights WHERE source_id = $1 ORDER BY 1', [p.source])).toEqual([{ key: p.nowSlug, updates: 1 }, { key: `${p.nowSlug}|advises|people/peer-example`, updates: 1 }]);
    expect(await one("SELECT target_slug, state, plan->>'target' AS target, plan->>'title' AS title, plan->'moves'->0->>'page' AS page FROM people_promotion_receipts WHERE source_id = $1", [p.source]))
      .toEqual([{ target_slug: p.nowSlug, state: 'committed', target: p.nowSlug, title: 'Kept', page: p.nowSlug }]);
    expect(await one("SELECT 1 AS marked FROM owner_only_marks WHERE row_table = 'pages' AND row_id = $1::int::text")).toEqual([{ marked: 1 }]);
    expect(await added(p.now)).toEqual([]);
  }, 120_000);

  for (const [way, by] of WAYS) test(`both pages hold the same record: it stays one record, and nothing is set aside${by}`, async () => {
    const p = await pair(way);
    for (const table of ['links', 'link_transitions', 'timeline_entries', 'takes', 'raw_data', 'tags', 'learning_items', 'trust_proposals', 'guest_promotions', 'page_label_guards', 'needs_rederive', 'derivation_inputs', 'take_proposals'] as const) {
      await run(...SEEDS[table]!(p));
      await run(...SEEDS[table]!({ ...p, old: p.now, oldSlug: p.nowSlug }));
    }
    await p.move();
    const n = async (sql: string) => Number((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, [p.now]))[0]!.n);
    expect(await n("links WHERE from_page_id = $1 AND link_source = 'manual'")).toBe(1);
    expect(await n('link_transitions WHERE to_page_id = $1')).toBe(1);
    expect(await n('timeline_entries WHERE page_id = $1')).toBe(1);
    expect(await n('takes WHERE page_id = $1')).toBe(1);
    expect(await n('raw_data WHERE page_id = $1')).toBe(1);
    expect(await n("tags WHERE page_id = $1 AND tag = 'by-hand'")).toBe(1);
    expect(await n("learning_items WHERE target_table = 'pages' AND target_id = $1")).toBe(1);
    expect(await n("trust_proposals WHERE target_table = 'pages' AND target_id = $1")).toBe(1);
    expect(await n('guest_promotions WHERE guest_page_id = $1')).toBe(1);
    expect(await added(p.now)).toEqual([]);
    if (way === 'merge') return;
    await p.move();
    expect(await n('takes WHERE page_id = $1')).toBe(1);
  }, 120_000);

  const factsText = (claims: Record<number, string>) => renderFactsTable(Object.entries(claims).map(([n, claim]) => ({ rowNum: Number(n), claim, kind: 'fact' as const, confidence: 1, visibility: 'world' as const, notability: 'medium' as const, source: 'test', active: true })));
  const addFact = async (source: string, page: string | null, row: number | null, fact: string, extra: Row = {}) => {
    const set = Object.entries({ source_id: source, entity_slug: page, source_markdown_slug: page, row_num: row, fact, visibility: 'world', source: 'test', valid_from: '2024-01-01', ...extra });
    return Number((await run(`INSERT INTO facts (${set.map(([k]) => k).join(', ')}) VALUES (${set.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, set.map(([, v]) => v)))[0]!.id);
  };
  const factsOn = async (source: string, page: string) => (await rows('SELECT id, row_num AS n, fact, expired_at IS NULL AS active, superseded_by AS by FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 ORDER BY id', [source, page]))
    .map((r): Row => ({ ...r, id: Number(r.id), by: r.by === null ? null : Number(r.by) }));

  for (const [way, by] of WAYS) {
    test(`facts: two pages use the same row number for different facts, and both facts stay${by}`, async () => {
      const p = await pair(way);
      await setText(p.now, `Text.\n\n${factsText({ 1: 'Lives in Lisbon', 4: 'Speaks Greek' })}`);
      const theirs = await addFact(p.source, p.oldSlug, 1, 'Runs the design team');
      const ended = await addFact(p.source, p.oldSlug, 2, 'Ran the sales team', { expired_at: '2024-02-01' });
      const free = await addFact(p.source, p.oldSlug, 3, 'Plays the cello');
      const kept = await addFact(p.source, p.nowSlug, 1, 'Lives in Lisbon');
      const second = await addFact(p.source, p.nowSlug, 2, 'Has two children');
      await p.move();
      await p.purge();
      expect(await factsOn(p.source, p.nowSlug)).toEqual([
        { id: theirs, n: 5, fact: 'Runs the design team', active: true, by: null },
        { id: ended, n: null, fact: 'Ran the sales team', active: false, by: null },
        { id: free, n: 3, fact: 'Plays the cello', active: true, by: null },
        { id: kept, n: 1, fact: 'Lives in Lisbon', active: true, by: null },
        { id: second, n: 2, fact: 'Has two children', active: true, by: null },
      ]);
      const seen = JSON.stringify(await dispatchToolCall(engine, 'recall', { entity: p.nowSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never));
      for (const fact of ['Runs the design team', 'Lives in Lisbon', 'Has two children', 'Plays the cello']) expect(seen).toContain(fact);
    }, 120_000);

    test(`facts: the same fact on both pages stays one, with everything that refers to either${by}`, async () => {
      const p = await pair(way);
      const theirs = await addFact(p.source, p.oldSlug, 1, 'Lives in Lisbon'), kept = await addFact(p.source, p.nowSlug, 1, 'Lives in Lisbon');
      const older = await addFact(p.source, null, null, 'Lives in Porto', { expired_at: '2024-02-01' }), other = await addFact(p.source, p.nowSlug, 2, 'Works from home');
      const [gone, stays] = [kept, theirs];
      await run('UPDATE facts SET superseded_by = $2 WHERE id = $1', [older, gone]);
      await run("INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, status, detector, fact_id) VALUES ($1, 'k', 'commitment_owed_by_me', 'Visit', 'open', 'manual', $2)", [p.source, gone]);
      await run("INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, item_id) VALUES (1, 1, 's1', 'fact', $1, $2)", [p.source, gone]);
      await run("INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, state, decided_by) VALUES ($1::uuid, $2, 'duplicate_to_confirm', 'facts', $3, 'kept', 'owner')", [randomUUID(), p.source, gone]);
      await run("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1::int::text, 'facts', $2::int::text, $3)", [p.peer, gone, p.source]);
      await run("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1::int::text)", [gone]);
      await run("INSERT INTO people_candidate_labels (source_id, candidate_id, evidence_hash, label, model, fact_ids) VALUES ($1, 'c', 'h', 'person', 'm', ARRAY[$2, $3]::bigint[])", [p.source, gone, other]);
      await run("INSERT INTO fact_relink_attempts (source_id, fact_id, outcome) VALUES ($1, $2, 'no_match')", [p.source, gone]);
      await run("INSERT INTO decide_sweep_deferred (source_id, fact_id, slot, reason) VALUES ($1, $2, 's', 'r')", [p.source, gone]);
      await run(`INSERT INTO decide_proposals (source_id, sweep_id, pair_index, new_fact_id, old_fact_id, direction, p_supersede, threshold, proposal_floor, status)
        VALUES ($1, 'claim_conflicts:' || $1, 1, $2, $3, 'new_supersedes_old', 0.9, 0.8, 0.5, 'rejected'), ($1, 'claim_conflicts:' || $1, 2, $2, $4, 'new_supersedes_old', 0.9, 0.8, 0.5, 'pending')`, [p.source, gone, other, stays]);
      await p.move();
      await p.purge();
      expect(await factsOn(p.source, p.nowSlug)).toEqual([{ id: stays, n: 1, fact: 'Lives in Lisbon', active: true, by: null }, { id: other, n: 2, fact: 'Works from home', active: true, by: null }]);
      const at = async (sql: string, params: unknown[] = [p.source]) => (await rows<{ id: string }>(sql, params)).map(r => Number(r.id));
      expect(await at('SELECT superseded_by AS id FROM facts WHERE id = $1', [older])).toEqual([stays]);
      expect(await at('SELECT fact_id AS id FROM open_loops WHERE source_id = $1')).toEqual([stays]);
      expect(await at("SELECT item_id AS id FROM question_evidence WHERE source_id = $1 AND kind = 'fact'")).toEqual([stays]);
      expect(await at("SELECT target_id AS id FROM learning_items WHERE source_id = $1 AND target_table = 'facts'")).toEqual([stays]);
      expect(await at("SELECT input_id AS id FROM derivation_inputs WHERE source_id = $1 AND input_table = 'facts'")).toEqual([stays]);
      expect(await at("SELECT row_id AS id FROM owner_only_marks WHERE row_table = 'facts' AND row_id = $1::int::text", [stays])).toEqual([stays]);
      expect(await at('SELECT unnest(fact_ids) AS id FROM people_candidate_labels WHERE source_id = $1')).toEqual([stays, other]);
      expect(await at('SELECT fact_id AS id FROM fact_relink_attempts WHERE source_id = $1')).toEqual([stays]);
      expect(await at('SELECT fact_id AS id FROM decide_sweep_deferred WHERE source_id = $1')).toEqual([stays]);
      expect((await rows('SELECT new_fact_id AS a, old_fact_id AS b, status FROM decide_proposals WHERE source_id = $1', [p.source])).map(r => [Number(r.a), Number(r.b), r.status])).toEqual([[stays, other, 'rejected']]);
    }, 120_000);

    test(`facts: a private one stays private and a forgotten one stays forgotten${by}`, async () => {
      const p = await pair(way);
      await addFact(p.source, p.oldSlug, 1, 'Lives in Lisbon', { visibility: 'private' });
      await addFact(p.source, p.nowSlug, 1, 'Lives in Lisbon', { visibility: 'world' });
      const forgotten = await addFact(p.source, p.oldSlug, 2, 'Has a peanut allergy');
      const copy = await addFact(p.source, p.nowSlug, 7, 'Has a peanut allergy');
      await recordFactWithdrawal(engine, forgotten, p.source);
      await p.move();
      await p.purge();
      const all = await factsOn(p.source, p.nowSlug);
      expect(all.filter(f => f.fact === 'Has a peanut allergy').map(f => [f.id, f.active])).toEqual([[forgotten, false], [copy, false]]);
      const seen = JSON.stringify(await dispatchToolCall(engine, 'recall', { entity: p.nowSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never));
      expect(seen).not.toContain('peanut');
      expect(all.filter(f => f.fact === 'Lives in Lisbon' && f.active)).toHaveLength(1);
      expect(await rows("SELECT visibility FROM facts WHERE source_id = $1 AND fact = 'Lives in Lisbon'", [p.source])).toEqual([{ visibility: 'private' }]);
    }, 120_000);

    test(`facts: a claim purged under the surviving name neither comes back nor stops the move${by}`, async () => {
      const p = await pair(way);
      await addFact(p.source, p.oldSlug, 1, 'Has a peanut allergy');
      await addFact(p.source, p.oldSlug, 2, 'Lives in Lisbon');
      await addFact(p.source, p.nowSlug, 1, 'Plays the cello');
      await run("INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', $2, gbrain_fact_fingerprint('Has a peanut allergy')), ($1, 'world', $2, gbrain_fact_fingerprint('Has a peanut allergy'))", [p.source, p.nowSlug]);
      await p.move();
      expect((await factsOn(p.source, p.nowSlug)).filter(f => f.active).map(f => f.fact).sort()).toEqual(['Lives in Lisbon', 'Plays the cello']);
      await p.purge();
      const seen = JSON.stringify(await dispatchToolCall(engine, 'recall', { entity: p.nowSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never));
      expect(seen).not.toContain('peanut');
    }, 120_000);

    test(`facts: two observations of one value stay two when they say different things${by}`, async () => {
      const p = await pair(way);
      const slot = { dimension: 'employer', value: 'widget-co', value_hash: 'w' };
      const theirs = await addFact(p.source, p.oldSlug, null, 'Joined widget-co as a designer', slot), kept = await addFact(p.source, p.nowSlug, null, 'Works at widget-co', slot);
      const about = await addFact(p.source, p.oldSlug, null, 'Met at widget-co', { ...slot, source_markdown_slug: 'people/peer-example' });
      const aboutNow = await addFact(p.source, p.nowSlug, null, 'Seen at widget-co', { ...slot, source_markdown_slug: 'people/peer-example' });
      await p.move();
      await p.purge();
      expect((await rows('SELECT id, fact, dimension FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL ORDER BY id', [p.source, p.nowSlug])).map((r): Row => ({ ...r, id: Number(r.id) }))).toEqual([
        { id: theirs, fact: 'Joined widget-co as a designer', dimension: null }, { id: kept, fact: 'Works at widget-co', dimension: 'employer' },
        { id: about, fact: 'Met at widget-co', dimension: null }, { id: aboutNow, fact: 'Seen at widget-co', dimension: 'employer' }]);
    }, 120_000);

    test(`facts: a private one with its own context is not opened by the same claim in the surviving text${by}`, async () => {
      const p = await pair(way);
      await setText(p.now, `Text.\n\n${factsText({ 1: 'Lives in Lisbon', 2: 'Works at widget-co' })}`);
      await setText(p.old, `Text.\n\n${factsText({ 2: 'Works at widget-co' })}`);
      const own = await addFact(p.source, p.oldSlug, 1, 'Lives in Lisbon', { visibility: 'private', context: 'Said over dinner' }), open = await addFact(p.source, p.nowSlug, 1, 'Lives in Lisbon');
      const stated = await addFact(p.source, p.oldSlug, 2, 'Works at widget-co', { visibility: 'private', context: 'Said over lunch' }), openToo = await addFact(p.source, p.nowSlug, 2, 'Works at widget-co');
      await p.move();
      await p.purge();
      expect((await rows('SELECT id, row_num AS n, visibility, context, expired_at IS NULL AS active FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 ORDER BY id', [p.source, p.nowSlug])).map((r): Row => ({ ...r, id: Number(r.id) }))).toEqual([
        { id: own, n: 3, visibility: 'private', context: 'Said over dinner', active: true }, { id: open, n: 1, visibility: 'world', context: null, active: true },
        { id: stated, n: null, visibility: 'private', context: 'Said over lunch', active: false }, { id: openToo, n: 2, visibility: 'world', context: null, active: true }]);
      const seen = JSON.stringify(await dispatchToolCall(engine, 'recall', { entity: p.nowSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never));
      expect(seen).toContain('Lives in Lisbon');
      expect(seen).not.toContain('Said over');
    }, 120_000);

    test(`facts: the same words about two people stay two facts${by}`, async () => {
      const p = await pair(way);
      await setText(p.now, `Text.\n\n${factsText({ 1: 'Lives in Lisbon' })}`);
      await setText(p.old, `Text.\n\n${factsText({ 1: 'Lives in Lisbon' })}`);
      const theirs = await addFact(p.source, p.oldSlug, 1, 'Lives in Lisbon', { entity_slug: 'people/peer-example' }), own = await addFact(p.source, p.nowSlug, 1, 'Lives in Lisbon');
      await p.move();
      await p.purge();
      expect((await rows('SELECT id, row_num AS n, entity_slug AS about FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL ORDER BY id', [p.source, p.nowSlug])).map((r): Row => ({ ...r, id: Number(r.id) }))).toEqual([
        { id: theirs, n: 2, about: 'people/peer-example' }, { id: own, n: 1, about: p.nowSlug }]);
    }, 120_000);

    test(`facts: one that stays with the old page takes nothing from the surviving page${by}`, async () => {
      const p = await pair(way);
      const slot = { dimension: 'employer', value: 'widget-co', value_hash: 'w' };
      await addFact(p.source, p.oldSlug, null, 'Works at widget-co', { ...slot, visibility: 'private', source_markdown_slug: 'people/peer-example' });
      const kept = await addFact(p.source, p.nowSlug, null, 'Works at widget-co', { ...slot, expired_at: '2024-02-01', source_markdown_slug: 'people/peer-example' });
      await run("INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', $2, gbrain_fact_fingerprint('Works at widget-co'))", [p.source, p.nowSlug]);
      await p.move();
      await p.purge();
      expect((await rows('SELECT id, dimension FROM facts WHERE source_id = $1 AND entity_slug = $2', [p.source, p.nowSlug])).map((r): Row => ({ ...r, id: Number(r.id) }))).toEqual([{ id: kept, dimension: 'employer' }]);
    }, 120_000);

    test(`facts: a private one purged under the surviving name takes no open one with it${by}`, async () => {
      const p = await pair(way);
      const theirs = await addFact(p.source, p.oldSlug, 1, 'Has a peanut allergy', { visibility: 'private' }), kept = await addFact(p.source, p.nowSlug, 1, 'Has a peanut allergy');
      await run("INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', $2, gbrain_fact_fingerprint('Has a peanut allergy'))", [p.source, p.nowSlug]);
      await p.move();
      expect((await factsOn(p.source, p.oldSlug)).map(f => f.id)).toEqual([theirs]);
      await p.purge();
      expect(await factsOn(p.source, p.nowSlug)).toEqual([{ id: kept, n: 1, fact: 'Has a peanut allergy', active: true, by: null }]);
    }, 120_000);

    test(`facts: one that still holds is not marked as replaced because its double was${by}`, async () => {
      const p = await pair(way);
      const slot = { dimension: 'employer', value: 'widget-co', value_hash: 'w' };
      const holds = await addFact(p.source, p.oldSlug, null, 'Works at widget-co', slot), next = await addFact(p.source, p.nowSlug, null, 'Works at acme-example');
      const ended = await addFact(p.source, p.nowSlug, null, 'Works at widget-co', { ...slot, expired_at: '2024-02-01' });
      await run('UPDATE facts SET superseded_by = $2 WHERE id = $1', [ended, next]);
      await p.move();
      await p.purge();
      expect((await factsOn(p.source, p.nowSlug)).map(f => [f.id, f.active, f.by])).toEqual([[holds, true, null], [next, true, null], [ended, false, next]]);
    }, 120_000);

    test(`a link between the two pages is still there, and the page is found as before${by}`, async () => {
      const p = await pair(way);
      await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'supersedes', 'the newer note', 'manual')", [p.old, p.now]);
      await run("INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) VALUES ($3, $1, $2, 'supersedes', 'start', '2020-03-01', 'manual')", [p.old, p.now, p.source]);
      await p.move();
      await p.purge();
      expect(await rows('SELECT context FROM links WHERE from_page_id = $1', [p.now])).toEqual([{ context: 'the newer note' }]);
      expect(await rows('SELECT occurred_on::text AS day FROM link_transitions WHERE from_page_id = $1', [p.now])).toEqual([{ day: '2020-03-01' }]);
      const found = JSON.stringify(await dispatchToolCall(engine, 'get_page', { slug: p.oldSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never));
      expect(found).toContain(p.nowSlug);
    }, 120_000);
  }

  test('a page hidden by what it was made from, or by a folder being closed, has other readers than an open one', async () => {
    const p = await pair();
    const same = () => sameReaders(engine, p.old, p.now);
    const madeFrom = (page: number, from: string | null) => run("UPDATE pages SET frontmatter = CASE WHEN $2::text IS NULL THEN frontmatter - 'derived_from' ELSE frontmatter || jsonb_build_object('derived_from', $2::text) END WHERE id = $1", [page, from]);
    await run("UPDATE pages SET frontmatter = frontmatter || '{\"visibility\": \"private\"}' WHERE id = $1", [p.peer]);
    expect(await same()).toBe(true);
    await madeFrom(p.old, 'companies/other-example');
    expect(await same()).toBe(true);
    await madeFrom(p.old, 'people/peer-example');
    expect(await same()).toBe(false);
    await madeFrom(p.now, 'people/peer-example');
    expect(await same()).toBe(false);
    await madeFrom(p.old, null);
    await run("UPDATE pages SET frontmatter = frontmatter || '{\"visibility\": \"private\"}' WHERE id = $1", [p.old]);
    expect(await same()).toBe(false);
    await run("UPDATE pages SET frontmatter = frontmatter || '{\"visibility\": \"private\"}' WHERE id = $1", [p.now]);
    expect(await same()).toBe(true);
    await run("UPDATE pages SET frontmatter = '{}' WHERE id = ANY($1::int[])", [[p.old, p.now]]);
    expect(await same()).toBe(true);
    await rows("UPDATE pages SET frontmatter = '{\"readable_by\": [\"alice-example\"]}' WHERE id = $1", [p.other]);
    await madeFrom(p.old, 'companies/other-example'); await madeFrom(p.now, 'companies/other-example');
    expect(await same()).toBe(false);
    await madeFrom(p.old, null); await madeFrom(p.now, null);
    await run('INSERT INTO access_policy_state (source_id) VALUES ($1)', [p.source]);
    await run("INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, $2, 'pending', 1), ($1, $3, 'pending', 1)", [p.source, p.oldSlug, p.nowSlug]);
    expect(await same()).toBe(false);
  }, 120_000);

  test('both pages hold a different record under one key: both are still there after the purge', async () => {
    const p = await pair();
    const both = async (sql: string, old: unknown[], now: unknown[]) => { await run(sql, [p.old, ...old]); await run(sql, [p.now, ...now]); };
    await both("INSERT INTO raw_data (page_id, source, data, fetched_at) VALUES ($1, 'crm', $2::text::jsonb, $3::timestamptz)", ['{"seats": 4}', '2024-01-01'], ['{"seats": 9}', '2024-02-01']);
    await both(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context, assertion_tense) VALUES ($1, ${p.peer}, 'advises', 'manual', $2, $3)`, ['since the first round', 'past'], ['as chair', null]);
    await both(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context) VALUES ($1, ${p.other}, 'mentions', 'markdown', $2)`, ['old sentence'], ['new sentence']);
    await both(`INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, date_precision) VALUES ('${p.source}', $1, ${p.peer}, 'advises', 'start', '2020-01-01', 'manual', $2)`, ['day'], ['year']);
    await both("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-01-02', 'manual', 'Joined the board', $2)", ['told by phone'], ['from the minutes']);
    await both(`INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, established_at) VALUES ($2, '${p.source}', $1, $3, $4::timestamptz)`, [`a-${p.source}`, 'manual', '2023-01-01'], [`b-${p.source}`, 'dedupe:auto', '2024-01-01']);
    await both(`INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, state, decided_by) VALUES ('${randomUUID()}', '${p.source}', 'duplicate_to_confirm', 'pages', $1, $2, 'owner')`, ['kept'], ['undone']);
    await both(`INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, after_state, proposer) VALUES ('forget', '${p.source}', 'pages', $1, '{}', $2::text::jsonb, 'test')`, ['{"a": 1}'], ['{"a": 2}']);
    await both(`INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status) VALUES ('${p.source}', ${p.peer}, $1, ${p.other}, 'works_at', 'h1', $2)`, ['rejected'], ['compatible']);
    for (const [slug, by] of [[p.oldSlug, 'owner'], [p.nowSlug, 'someone-else']]) await run("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, acted_by) VALUES ($1, $2, 'c', 'v', 'r', 'rejected', 'Raises in June', 'bet', 'a', 0.5, 'm', $3)", [p.source, slug, by]);
    await p.move();
    await p.purge();

    expect(await rows('SELECT source, data FROM raw_data WHERE page_id = $1 ORDER BY source', [p.now])).toEqual([
      { source: 'crm', data: { seats: 9 } },
      { source: expect.stringMatching(/^crm \(\d+\)$/), data: { seats: 4 } },
      { source: expect.stringMatching(/^entity_identities \(\d+\)$/), data: expect.objectContaining({ entity_id: `b-${p.source}`, established_by: 'dedupe:auto' }) },
    ]);
    expect(await rows('SELECT entity_id FROM entity_identities WHERE page_id = $1', [p.now])).toEqual([{ entity_id: `a-${p.source}` }]);
    expect(await rows("SELECT context, assertion_tense AS tense FROM links WHERE from_page_id = $1 AND link_source = 'manual'", [p.now])).toEqual([{ context: 'as chair\nsince the first round', tense: 'past' }]);
    expect(await rows("SELECT context FROM links WHERE from_page_id = $1 AND link_source = 'markdown'", [p.now])).toEqual([{ context: 'new sentence' }]);
    expect(await rows('SELECT date_precision FROM link_transitions WHERE from_page_id = $1', [p.now])).toEqual([{ date_precision: 'day' }]);
    expect(await rows('SELECT detail, source FROM timeline_entries WHERE page_id = $1 ORDER BY source', [p.now])).toEqual([
      { detail: 'from the minutes', source: 'manual' }, { detail: 'told by phone', source: expect.stringMatching(/^manual \(\d+\)$/) }]);
    expect(await rows("SELECT state, target_id = $2 AS here FROM learning_items WHERE source_id = $1 ORDER BY state", [p.source, p.now])).toEqual([{ state: 'kept', here: false }, { state: 'undone', here: true }]);
    expect(await rows("SELECT status, after_state FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 ORDER BY status", [p.now])).toEqual([
      { status: 'pending', after_state: { a: 2 } }, { status: 'superseded', after_state: { a: 1 } }]);
    expect(await rows('SELECT status FROM link_edge_proposals WHERE from_page_id = $1 AND a_to_page_id = $2 ORDER BY status', [p.peer, p.now])).toEqual([{ status: 'compatible' }, { status: 'rejected' }]);
    expect(await rows('SELECT acted_by FROM take_proposals WHERE source_id = $1 AND page_slug = $2 ORDER BY 1', [p.source, p.nowSlug])).toEqual([{ acted_by: 'owner' }, { acted_by: 'someone-else' }]);

    const reply = await dispatchToolCall(engine, 'get_raw_data', { slug: p.nowSlug }, { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never);
    expect(JSON.stringify(reply)).toContain('seats');
  }, 120_000);

  test('takes: a different claim on a used row number gets the next free number, and what refers to it follows', async () => {
    const p = await pair();
    const take = async (page: number, row: number, claim: string, extra = '') => Number((await run(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight${extra ? `, ${extra.split('=')[0]}` : ''})
      VALUES ($1, $2, $3, 'bet', 'alice-example', 0.5${extra ? `, ${extra.split('=')[1]}` : ''}) RETURNING id`, [page, row, claim]))[0]!.id);
    const first = await take(p.old, 1, 'Ships in April', 'superseded_by=2');
    const second = await take(p.old, 2, 'Ships in May');
    const third = await take(p.old, 5, 'Hires a chief of staff', 'resolved_at=now()');
    const theirs = await take(p.now, 1, 'Ships in June');
    const theirThird = await take(p.now, 2, 'Hires a chief of staff');
    for (const [row, by] of [[1, p.peer], [2, p.other], [5, p.other]] as const) await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, $3, $3)', [by, p.old, row]);
    await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 2, 9)', [p.peer, p.now]);
    await run("INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 1, 0.2, 'late'), ($3, $4, 2, 0.9, 'hired')", [first, p.old, theirThird, p.now]);
    await run("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'x', '2027-01-01', 'owner')", [theirThird]);
    await run("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, promoted_row_num) VALUES ($1, $2, 'c', 'v', 'r', 'accepted', 'Ships in May', 'bet', 'a', 0.5, 'm', 2)", [p.source, p.oldSlug]);
    await p.move();
    await p.purge();
    const now = await rows('SELECT id, row_num, claim, superseded_by, resolved_at IS NOT NULL AS resolved FROM takes WHERE page_id = $1 ORDER BY row_num', [p.now]);
    expect(now.map((r): Row => ({ ...r, id: Number(r.id) }))).toEqual([
      { id: theirs, row_num: 1, claim: 'Ships in June', superseded_by: null, resolved: false },
      { id: theirThird, row_num: 2, claim: 'Hires a chief of staff', superseded_by: null, resolved: false },
      { id: third, row_num: 5, claim: 'Hires a chief of staff', superseded_by: null, resolved: true },
      { id: first, row_num: 6, claim: 'Ships in April', superseded_by: 7, resolved: false },
      { id: second, row_num: 7, claim: 'Ships in May', superseded_by: null, resolved: false },
    ]);
    expect(await rows('SELECT synthesis_page_id AS by, take_row_num AS n, citation_index AS c FROM synthesis_evidence WHERE take_page_id = $1 ORDER BY 2, 1', [p.now]))
      .toEqual([{ by: p.peer, n: 2, c: 9 }, { by: p.other, n: 5, c: 5 }, { by: p.peer, n: 6, c: 1 }, { by: p.other, n: 7, c: 2 }]);
    expect(await rows('SELECT take_id::int AS id, row_num, reasoning FROM drift_decisions WHERE page_id = $1 ORDER BY 2', [p.now]))
      .toEqual([{ id: theirThird, row_num: 2, reasoning: 'hired' }, { id: first, row_num: 6, reasoning: 'late' }]);
    expect(await rows('SELECT basis FROM take_horizons WHERE take_id = $1', [theirThird])).toEqual([{ basis: 'owner' }]);
    expect(await rows('SELECT promoted_row_num AS n FROM take_proposals WHERE source_id = $1 AND page_slug = $2', [p.source, p.nowSlug])).toEqual([{ n: 7 }]);
    expect(await added(p.now)).toEqual([]);
  }, 120_000);

  test('two outcomes of one take are both kept, and a caller sees no take of a holder it may not read', async () => {
    const p = await pair();
    const sql = "INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_at, resolved_quality) VALUES ($1, $2, $3, 'bet', $4, 0.7, now(), $5)";
    await run(sql, [p.old, 1, 'Ships in May', 'world', 'correct']);
    await run(sql, [p.now, 1, 'Ships in May', 'world', 'incorrect']);
    await run(sql, [p.old, 2, 'Leaves in autumn', 'alice-example', 'correct']);
    await run(sql, [p.now, 2, 'Leaves in autumn', 'alice-example', 'incorrect']);
    await p.move();
    await p.purge();
    expect(await rows('SELECT row_num AS n, holder, resolved_quality AS q FROM takes WHERE page_id = $1 ORDER BY 1', [p.now])).toEqual([
      { n: 1, holder: 'world', q: 'incorrect' }, { n: 2, holder: 'alice-example', q: 'incorrect' }, { n: 3, holder: 'world', q: 'correct' }, { n: 4, holder: 'alice-example', q: 'correct' }]);
    const remote = { remote: true, sourceId: p.source, takesHoldersAllowList: ['world'] } as never;
    const listed = JSON.stringify(await dispatchToolCall(engine, 'takes_list', { page_slug: p.nowSlug }, remote));
    expect(listed).toContain('Ships in May');
    expect(listed).not.toContain('Leaves in autumn');
    expect(JSON.stringify(await dispatchToolCall(engine, 'get_raw_data', { slug: p.nowSlug }, remote))).not.toContain('Leaves in autumn');
  }, 60_000);

  test('a take that only copies the old text does not become a second one', async () => {
    const p = await pair();
    await setText(p.old, fence(['Ships in May']));
    await addTake(p.old, 1, 'Ships in May');
    await addTake(p.now, 1, 'Ships in May', { weight: 0.9 });
    await p.move();
    expect(await rows('SELECT row_num AS n, weight::float AS w FROM takes WHERE page_id = $1', [p.now])).toEqual([{ n: 1, w: expect.closeTo(0.9) }]);
  }, 60_000);

  test('a take whose successor only the database knows is no copy: it keeps its successor', async () => {
    const p = await pair();
    const text = (claims: string[]) => renderTakesFence(claims.map((claim, i): ParsedTake => ({ rowNum: i + 1, claim, kind: 'bet', holder: 'alice-example', weight: 0.4, active: i > 0, source: 'meeting notes' })));
    await setText(p.now, text(['Ships in May', 'Ships in June']));
    for (const [page, next, weight] of [[p.now, 'Ships in June', 0.4], [p.old, 'Ships in July', 0.7]] as const) {
      await addTake(page, 1, 'Ships in May', { source: 'meeting notes', weight, active: false, superseded_by: 2 });
      await addTake(page, 2, next, { source: 'meeting notes' });
    }
    await p.move();
    expect(await rows('SELECT t.row_num AS n, s.claim AS next FROM takes t JOIN takes s ON s.page_id = t.page_id AND s.row_num = t.superseded_by WHERE t.page_id = $1 ORDER BY 1', [p.now]))
      .toEqual([{ n: 1, next: 'Ships in June' }, { n: 3, next: 'Ships in July' }]);
  }, 60_000);

  test('a take the new text replaced stays with the old text, unless something refers to it or it has an outcome', async () => {
    const p = await pair();
    const claims = { old: ['Ships in April', 'Hires in May', 'Moves in June', 'Raises in July', 'Sells in spring', 'Opens an office', 'Goes remote'], now: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(x => `New ${x}`) };
    const ids: number[] = [];
    for (const [page, list] of [[p.old, claims.old], [p.now, claims.now]] as const) {
      await setText(page, fence(list));
      for (const [i, claim] of list.entries()) { const id = await addTake(page, i + 1, claim); if (page === p.old) ids.push(id); }
    }
    await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 2, 1)', [p.peer, p.old]);
    await run("INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 3, 0.2, 'late')", [ids[2], p.old]);
    await run("UPDATE takes SET resolved_at = now(), resolved_quality = 'correct' WHERE id = $1", [ids[3]]);
    await run("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'x', '2027-01-01', 'owner')", [ids[4]]);
    await run("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, promoted_row_num) VALUES ($1, $2, 'c', 'v', 'r', 'accepted', 'Opens an office', 'bet', 'a', 0.5, 'm', 6)", [p.source, p.oldSlug]);
    await run("INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, item_id) VALUES (1, 1, 's1', 'take', $1, $2)", [p.source, ids[6]]);
    await p.move();
    expect(await claimsOn(p.old)).toEqual(['1 Ships in April']);
    await p.purge();
    expect(await claimsOn(p.now)).toEqual([...claims.now.map((claim, i) => `${i + 1} ${claim}`), '8 Hires in May', '9 Moves in June', '10 Raises in July', '11 Sells in spring', '12 Opens an office', '13 Goes remote']);
    expect(await rows('SELECT take_row_num AS n FROM synthesis_evidence WHERE take_page_id = $1', [p.now])).toEqual([{ n: 8 }]);
    expect(await rows('SELECT row_num AS n FROM drift_decisions WHERE page_id = $1', [p.now])).toEqual([{ n: 9 }]);
    expect(await rows('SELECT horizon_date::text AS day FROM take_horizons WHERE take_id = $1', [ids[4]])).toEqual([{ day: '2027-01-01' }]);
    expect(await rows('SELECT promoted_row_num AS n FROM take_proposals WHERE source_id = $1', [p.source])).toEqual([{ n: 12 }]);
  }, 60_000);

  test('takes that look the same but are not both stay: another successor (also one of the same words), another outcome date, another date set by the owner, one synthesis that cites both', async () => {
    const p = await pair();
    for (const [page, next, day] of [[p.old, 'Ships in July', '2024-06-01'], [p.now, 'Ships in August', '2024-07-01']] as const) {
      await addTake(page, 1, 'Ships in May', { active: false, superseded_by: 2 });
      await addTake(page, 2, next);
      await addTake(page, 3, 'Hires in May', { resolved_at: day, resolved_quality: 'correct' });
      const dated = await addTake(page, 4, 'Moves in June');
      await run("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'x', $2::date, 'owner')", [dated, day]);
      await addTake(page, 5, 'Raises in July');
      await addTake(page, 6, 'Sells in May', { active: false, superseded_by: 7 });
      await addTake(page, 7, 'Sells in July', { holder: page === p.old ? 'alice-example' : 'bob-example' });
      await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 5, $3)', [p.peer, page, page === p.old ? 3 : 9]);
    }
    await p.move();
    await p.purge();
    expect(await rows("SELECT s.holder FROM takes t JOIN takes s ON s.page_id = t.page_id AND s.row_num = t.superseded_by WHERE t.page_id = $1 AND t.claim = 'Sells in May' ORDER BY 1", [p.now]))
      .toEqual([{ holder: 'alice-example' }, { holder: 'bob-example' }]);
    expect(await rows("SELECT t.claim, s.claim AS next FROM takes t JOIN takes s ON s.page_id = t.page_id AND s.row_num = t.superseded_by WHERE t.page_id = $1 AND t.claim = 'Ships in May' ORDER BY 2", [p.now]))
      .toEqual([{ claim: 'Ships in May', next: 'Ships in August' }, { claim: 'Ships in May', next: 'Ships in July' }]);
    expect(await rows("SELECT resolved_at::date::text AS day FROM takes WHERE page_id = $1 AND claim = 'Hires in May' ORDER BY 1", [p.now])).toEqual([{ day: '2024-06-01' }, { day: '2024-07-01' }]);
    expect(await rows("SELECT h.horizon_date::text AS day FROM take_horizons h JOIN takes t ON t.id = h.take_id WHERE t.page_id = $1 ORDER BY 1", [p.now])).toEqual([{ day: '2024-06-01' }, { day: '2024-07-01' }]);
    expect((await rows('SELECT citation_index AS c FROM synthesis_evidence WHERE synthesis_page_id = $1 ORDER BY 1', [p.peer])).map(r => r.c)).toEqual([3, 9]);
  }, 60_000);

  test('what refers to a merged take or timeline entry refers to the one that stays', async () => {
    const p = await pair();
    const kept = await addTake(p.old, 1, 'Ships in May'), merged = await addTake(p.now, 1, 'Ships in May');
    const entry = async (page: number) => Number((await run("INSERT INTO timeline_entries (page_id, date, source, summary) VALUES ($1, '2024-01-02', 'manual', 'Joined the board') RETURNING id", [page]))[0]!.id);
    const gone = await entry(p.old), stays = await entry(p.now);
    for (const [kind, item] of [['take', merged], ['timeline', gone]]) await run("INSERT INTO question_evidence (question_id, answer_revision, sentence_id, kind, source_id, item_id) VALUES (1, 1, $1, $1, $2, $3)", [kind, p.source, item]);
    await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 3), ($3, $4, 1, 5)', [p.peer, p.old, p.other, p.now]);
    await p.move();
    await p.purge();
    expect((await rows('SELECT id FROM takes WHERE page_id = $1', [p.now])).map(r => Number(r.id))).toEqual([kept]);
    expect((await rows('SELECT id FROM timeline_entries WHERE page_id = $1', [p.now])).map(r => Number(r.id))).toEqual([stays]);
    expect((await rows('SELECT kind, item_id FROM question_evidence WHERE source_id = $1 ORDER BY 1', [p.source])).map(r => [r.kind, Number(r.item_id)])).toEqual([['take', kept], ['timeline', stays]]);
    expect((await rows('SELECT citation_index AS c FROM synthesis_evidence WHERE take_page_id = $1 AND take_row_num = 1 ORDER BY 1', [p.now])).map(r => r.c)).toEqual([3, 5]);
  }, 60_000);

  test('links between the two pages keep both notes, and a day keeps its most exact date', async () => {
    const p = await pair();
    for (const [from, to, note, precision] of [[p.old, p.now, 'first note', 'year'], [p.now, p.old, 'second note', 'day']] as const) {
      await run("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context) VALUES ($1, $2, 'same_as', 'manual', $3)", [from, to, note]);
      await run("INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, date_precision) VALUES ($3, $1, $2, 'same_as', 'start', '2020-01-01', 'manual', $4)", [from, to, p.source, precision]);
    }
    await p.move();
    expect(await rows('SELECT context FROM links WHERE from_page_id = $1 AND to_page_id = $1', [p.now])).toEqual([{ context: 'first note\nsecond note' }]);
    expect(await rows('SELECT date_precision FROM link_transitions WHERE from_page_id = $1', [p.now])).toEqual([{ date_precision: 'day' }]);
  }, 60_000);

  test('a detail or an identity is not dropped because its words stand elsewhere on the page', async () => {
    const p = await pair();
    await setText(p.old, 'We met in May and talked about the board.');
    for (const [page, detail] of [[p.old, 'May'], [p.now, 'June']]) await run("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-01-02', 'manual', 'Joined the board', $2)", [page, detail]);
    for (const [page, detail] of [[p.old, 'We met in May'], [p.now, 'In June']]) await run("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-01-03', 'markdown', 'Read from the text', $2)", [page, detail]);
    for (const [page, detail] of [[p.old, 'In April'], [p.now, 'In June']]) await run("INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-01-04', 'markdown', 'In neither text', $2)", [page, detail]);
    const [identity] = await run("INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, established_at) VALUES ('a-' || $2::text, $2, $1, 'dedupe:auto', '2024-01-01') RETURNING id", [p.old, p.source]);
    await run("INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, established_at) VALUES ('b-' || $2::text, $2, $1, 'manual', '2023-01-01')", [p.now, p.source]);
    await run("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'entity_identities (' || $2::text || ')', '{\"mine\": true}')", [p.now, String(identity!.id)]);
    await p.move();
    await p.purge();
    const details = async (summary: string) => (await rows('SELECT detail FROM timeline_entries WHERE page_id = $1 AND summary = $2 ORDER BY 1', [p.now, summary])).map(r => r.detail);
    expect([await details('Joined the board'), await details('Read from the text'), await details('In neither text')]).toEqual([['June', 'May'], ['In June'], ['In April', 'In June']]);
    expect((await rows('SELECT data FROM raw_data WHERE page_id = $1 ORDER BY source', [p.now])).map(r => r.data)).toEqual([{ mine: true }, expect.objectContaining({ entity_id: `a-${p.source}` })]);
  }, 60_000);

  test('ratings of two links that become one, and one synthesis citing a take at two places, are both kept', async () => {
    const p = await pair();
    await run("INSERT INTO retrieval_events (id, op) VALUES ($1, 'search')", [`ev-${p.source}`]);
    for (const [slug, before, updates] of [[p.oldSlug, 0.2, 8], [p.nowSlug, 0.7, 3]] as const) for (const key of [`${slug}|advises|people/peer-example`, `people/peer-example|advises|${slug}`]) {
      await run("INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, rating, weight_before, weight_after) VALUES ($1, 'explicit', 'link', $2, $3, 5, $4, 0.8)", [`ev-${p.source}`, p.source, key, before]);
      await run("INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight, updates) VALUES ($1, 'link', $2, $3, $4)", [p.source, key, updates === 8 ? 0.3 : 0.7, updates]);
    }
    await addTake(p.other, 1, 'Ships in May');
    await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $3, 1, 3), ($2, $3, 1, 6)', [p.old, p.now, p.other]);
    await p.move();
    await p.purge();
    const links = [`people/new-example|advises|people/peer-example`, `people/peer-example|advises|people/new-example`];
    expect(await rows('SELECT element_key AS key, updates FROM retrieval_weights WHERE source_id = $1 ORDER BY 1', [p.source])).toEqual(links.map(key => ({ key, updates: 8 })));
    expect((await rows('SELECT element_key AS key FROM retrieval_feedback WHERE source_id = $1 ORDER BY 1', [p.source])).map(r => r.key)).toEqual(links);
    expect((await rows<{ data: Row }>("SELECT data FROM raw_data WHERE page_id = $1 AND source LIKE 'retrieval_feedback%' ORDER BY data->>'element_key'", [p.now])).map(r => [r.data.element_key, Number(r.data.weight_before).toFixed(1)]))
      .toEqual([[`people/old-example|advises|people/peer-example`, '0.2'], [`people/peer-example|advises|people/old-example`, '0.2']]);
    expect((await rows<{ data: Row }>("SELECT data FROM raw_data WHERE page_id = $1 AND source LIKE 'retrieval_weights%'", [p.now])).map(r => [Number(r.data.weight).toFixed(1), r.data.updates])).toEqual([['0.7', 3], ['0.7', 3]]);
    expect(await rows('SELECT citation_index AS c FROM synthesis_evidence WHERE synthesis_page_id = $1', [p.now])).toEqual([{ c: 6 }]);
    expect((await rows<{ data: Row }>("SELECT data FROM raw_data WHERE page_id = $1 AND source LIKE 'synthesis_evidence%'", [p.now])).map(r => r.data.citation_index)).toEqual([3]);
  }, 60_000);

  test('the repair keeps the numbers of the text that is imported next: outcomes and accepted proposals stay with their takes', async () => {
    const p = await pair();
    // p.now is the page that comes back, p.old the provisional one whose text replaces its text.
    const text = fence(['Ships in June', 'Ships in May']);
    await setText(p.now, fence(['Ships in May', 'Sells in May']));
    await setText(p.old, text);
    await addTake(p.now, 1, 'Ships in May');
    await addTake(p.now, 2, 'Sells in May', { resolved_at: '2024-07-01', resolved_quality: 'incorrect' });
    await addTake(p.old, 1, 'Ships in June');
    await addTake(p.old, 2, 'Ships in May', { resolved_at: '2024-06-01', resolved_quality: 'correct' });
    await run("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, promoted_row_num) VALUES ($1, $2, 'c', 'v', 'r', 'accepted', 'Ships in May', 'bet', 'a', 0.5, 'm', 2)", [p.source, p.nowSlug]);
    // As rename-identity.ts does: the retired page has another slug by the time its records move, and the import follows.
    await run("UPDATE pages SET slug = slug || '~retired' WHERE id = $1", [p.old]);
    await maintenanceTransaction(engine, tx => movePageIdReferences(tx, p.old, p.now, { slug: p.nowSlug, text }));
    await setText(p.now, text);
    const now = () => rows('SELECT row_num AS n, claim, resolved_quality AS quality FROM takes WHERE page_id = $1 ORDER BY 1', [p.now]);
    const stated = [{ n: 1, claim: 'Ships in June', quality: null }, { n: 2, claim: 'Ships in May', quality: 'correct' }];
    expect(await now()).toEqual([...stated, { n: 3, claim: 'Sells in May', quality: 'incorrect' }]);
    expect(await rows('SELECT page_slug, promoted_row_num AS n FROM take_proposals WHERE source_id = $1', [p.source])).toEqual([{ page_slug: p.nowSlug, n: 2 }]);
    await extractTakesFromDb(engine, { slugs: [p.nowSlug], sourceId: p.source });
    expect((await now()).slice(0, 2)).toEqual(stated);
  }, 60_000);

  test('the text that survives gave its rows new numbers before its takes were stored again: every outcome stays on its claim', async () => {
    for (const repair of [false, true]) {
      const p = await pair(), text = fence(['Ships in May', 'Ships in June', 'Sells in the spring']);
      const [host, guest] = repair ? [p.old, p.now] : [p.now, p.old];
      await addTake(guest, 1, 'Ships in May', { resolved_at: '2024-06-01', resolved_quality: 'correct' });
      await addTake(host, 1, 'Ships in June', { resolved_at: '2024-07-01', resolved_quality: 'incorrect' });
      await addTake(host, 3, 'Sells in spring', { resolved_at: '2024-07-01', resolved_quality: 'partial' });
      if (repair) {
        await run("UPDATE pages SET slug = slug || '~retired' WHERE id = $1", [p.old]);
        await maintenanceTransaction(engine, tx => movePageIdReferences(tx, p.old, p.now, { slug: p.nowSlug, text }));
        await setText(p.now, text);
      } else {
        await setText(p.now, text);
        await p.move();
      }
      await extractTakesFromDb(engine, { slugs: [p.nowSlug], sourceId: p.source });
      expect(await rows('SELECT row_num AS n, claim, resolved_quality AS quality FROM takes WHERE page_id = $1 ORDER BY 1', [p.now])).toEqual([
        { n: 1, claim: 'Ships in May', quality: 'correct' }, { n: 2, claim: 'Ships in June', quality: 'incorrect' }, { n: 3, claim: 'Sells in the spring', quality: 'partial' }]);
    }
  }, 60_000);

  test('the repair points a take that keeps its number to where its successor went', async () => {
    const p = await pair();
    await addTake(p.now, 1, 'Ships in May');
    await addTake(p.now, 2, 'Hires in May', { active: false, superseded_by: 3 });
    await addTake(p.now, 3, 'Hires in June');
    await addTake(p.old, 1, 'Hires in June');
    await addTake(p.old, 3, 'Sells in June');
    await run("UPDATE pages SET slug = slug || '~retired' WHERE id = $1", [p.old]);
    await maintenanceTransaction(engine, tx => movePageIdReferences(tx, p.old, p.now, { slug: p.nowSlug, text: '' }));
    expect(await rows('SELECT row_num AS n, claim, superseded_by AS next FROM takes WHERE page_id = $1 ORDER BY 1', [p.now])).toEqual([
      { n: 1, claim: 'Hires in June', next: null }, { n: 2, claim: 'Hires in May', next: 1 }, { n: 3, claim: 'Sells in June', next: null }, { n: 4, claim: 'Ships in May', next: null }]);
  }, 60_000);

  test('a copy of the old text never replaces a take of the new page that has another successor', async () => {
    const p = await pair();
    const text = (next: string) => renderTakesFence(['Ships in May', next].map((claim, i): ParsedTake => ({ rowNum: i + 1, claim, kind: 'bet', holder: 'alice-example', weight: 0.4, active: i > 0, ...(i ? {} : { source: 'superseded by #2' }) })));
    for (const [page, next] of [[p.old, 'Ships in July'], [p.now, 'Ships in August']] as const) {
      await setText(page, text(next));
      await addTake(page, 1, 'Ships in May', { source: 'superseded by #2', active: false, superseded_by: 2 });
      await addTake(page, 2, next);
    }
    await p.move();
    const chain = () => rows('SELECT t.row_num AS n, t.claim, s.claim AS next FROM takes t LEFT JOIN takes s ON s.page_id = t.page_id AND s.row_num = t.superseded_by WHERE t.page_id = $1 ORDER BY 1', [p.now]);
    expect((await chain()).slice(0, 2)).toEqual([{ n: 1, claim: 'Ships in May', next: 'Ships in August' }, { n: 2, claim: 'Ships in August', next: null }]);
    await extractTakesFromDb(engine, { slugs: [p.nowSlug], sourceId: p.source });
    expect(await chain()).toEqual([{ n: 1, claim: 'Ships in May', next: 'Ships in August' }, { n: 2, claim: 'Ships in August', next: null }]);
  }, 60_000);

  test('nothing moves when row-level security hides only the held writes', async () => {
    const p = await pair();
    await run(...SEEDS.write_gate_holds!(p));
    const role = `mv_holds_${randomUUID().slice(0, 8)}`;
    await expect(maintenanceTransaction(engine, async tx => {
      await tx.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await tx.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await tx.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      for (const { name } of await tx.executeRaw<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity AND relname <> 'write_gate_holds'")) await tx.executeRaw(`ALTER TABLE ${name} OWNER TO ${role}`);
      await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      await movePageIdReferences(tx, p.old, p.now);
    })).rejects.toThrow('(write_gate_holds)');
    expect((await rows('SELECT page_id FROM write_gate_holds WHERE source_id = $1', [p.source])).map(r => Number(r.page_id))).toEqual([p.old]);
  }, 120_000);

  if (kind === 'postgres') test('a login that cannot see every record, or cannot carry an owner-only mark, moves nothing', async () => {
    const p = await pair();
    await run(...SEEDS.raw_data!(p));
    await run(...SEEDS.owner_only_marks!(p));
    const tag = randomUUID().slice(0, 8), limited = `mv_limited_${tag}`, unmarked = `mv_unmarked_${tag}`;
    try {
      for (const [role, bypass] of [[limited, 'NOBYPASSRLS'], [unmarked, 'BYPASSRLS']]) {
        await rows(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER ${bypass}`);
        await rows(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await rows(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
        await rows(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      }
      await rows(`REVOKE INSERT ON owner_only_marks FROM ${unmarked}`);
      for (const [role, message] of [[limited, 'row-level security'], [unmarked, 'owner only']]) {
        await expect(maintenanceTransaction(engine, async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); await movePageIdReferences(tx, p.old, p.now); })).rejects.toThrow(message);
        expect(await rows('SELECT page_id FROM raw_data WHERE page_id = ANY($1::int[])', [[p.old, p.now]])).toEqual([{ page_id: p.old }]);
      }
    } finally {
      for (const role of [limited, unmarked]) { await rows(`DROP OWNED BY ${role}`); await rows(`DROP ROLE ${role}`); }
    }
  }, 120_000);

  test('an answered relationship question still counts after the move, whichever page the evidence names', async () => {
    const p = await pair();
    const later = await put(p.source, 'companies/later-example', 'company');
    // The dream phase looks a question up by its two pages in id order and by the hash of their evidence.
    for (const to of [p.old, p.other]) await run("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'works_at', 'manual', $1)", [p.peer, to]);
    for (const to of [p.other, later]) await run("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'works_at', 'manual', $1)", [p.old, to]);
    await maintenanceTransaction(engine, tx => refreshRelationships(tx, [[p.peer, p.old], [p.peer, p.other], [p.old, p.other], [p.old, later]].map(([from, to]) => ({ from_page_id: from!, to_page_id: to!, link_type: 'works_at' }))));
    const hash = async (from: number, to: number) => (await rows<{ h: string }>("SELECT evidence_hash AS h FROM link_relationships WHERE from_page_id = $1 AND to_page_id = $2 AND scope = 'all'", [from, to]))[0]!.h;
    const ask = async (from: number, a: number, b: number) => run("INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status) VALUES ($1, $2, $3, $4, 'works_at', $5, 'rejected')",
      [p.source, from, a, b, edgePairHash(await hash(from, a), await hash(from, b))]);
    await ask(p.peer, p.old, p.other);
    await ask(p.old, p.other, later);
    await p.move();
    expect(p.other).toBeLessThan(p.now);
    for (const [from, a, b] of [[p.peer, p.other, p.now], [p.now, p.other, later]] as const) {
      expect(await rows('SELECT status FROM link_edge_proposals WHERE from_page_id = $1 AND a_to_page_id = $2 AND b_to_page_id = $3 AND evidence_hash = $4',
        [from, a, b, edgePairHash(await hash(from, a), await hash(from, b))])).toEqual([{ status: 'rejected' }]);
    }
  }, 60_000);

  test.each(['the page that stays', 'the page that goes'])('the owner\'s answer about %s wins over an open question about the same pair, and a question between the two pages is closed', async where => {
    const p = await pair();
    const later = await put(p.source, 'companies/later-example', 'company');
    const targets = [p.old, p.other, p.now, later];
    for (const to of targets) await run("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id) VALUES ($1, $2, 'works_at', 'manual', $1)", [p.peer, to]);
    await maintenanceTransaction(engine, tx => refreshRelationships(tx, targets.map(to => ({ from_page_id: p.peer, to_page_id: to, link_type: 'works_at' }))));
    const hash = async (to: number) => (await rows<{ h: string }>("SELECT evidence_hash AS h FROM link_relationships WHERE from_page_id = $1 AND to_page_id = $2 AND scope = 'all'", [p.peer, to]))[0]!.h;
    const order = (x: number, y: number) => (x < y ? [x, y] : [y, x]) as [number, number];
    const ask = async (x: number, y: number, status: string, evidence?: string) => {
      const [a, b] = order(x, y);
      return Number((await run("INSERT INTO link_edge_proposals (source_id, from_page_id, a_to_page_id, b_to_page_id, link_type, evidence_hash, status, ending_to_page_id, close_date, generated_line) VALUES ($1, $2, $3, $4, 'works_at', $5, $6, $3, '2024-01-01', 'Ended') RETURNING id",
        [p.source, p.peer, a, b, evidence ?? edgePairHash(await hash(a), await hash(b)), status]))[0]!.id);
    };
    const [answered, asked] = where === 'the page that stays' ? [p.now, p.old] : [p.old, p.now];
    const ids: Array<[open: number, answer: number, other: number]> = [];
    for (const other of [p.other, later]) ids.push([await ask(asked, other, 'proposed'), await ask(answered, other, 'rejected'), other]);
    const between = [await ask(p.old, p.now, 'proposed'), await ask(p.old, p.now, 'proposed', 'older evidence')];
    await p.move();
    const status = async (id: number) => (await rows('SELECT status FROM link_edge_proposals WHERE id = $1', [id]))[0]!.status;
    for (const id of between) expect(await status(id)).toBe('stale');
    for (const [open, answer, other] of ids) {
      expect([await status(open), await status(answer)]).toEqual(['stale', 'rejected']);
      const [a, b] = order(other, p.now);
      expect(await rows('SELECT id::int AS id FROM link_edge_proposals WHERE from_page_id = $1 AND a_to_page_id = $2 AND b_to_page_id = $3 AND evidence_hash = $4', [p.peer, a, b, edgePairHash(await hash(a), await hash(b))])).toEqual([{ id: answer }]);
    }
  }, 60_000);

  test('a take or timeline entry that replaces one marked for the owner only gets the mark', async () => {
    const p = await pair();
    const takes = [await addTake(p.now, 1, 'Ships in May'), await addTake(p.old, 1, 'Ships in May')];
    const entry = async (page: number) => Number((await run("INSERT INTO timeline_entries (page_id, date, source, summary) VALUES ($1, '2024-01-02', 'manual', 'Joined the board') RETURNING id", [page]))[0]!.id);
    const entries = [await entry(p.now), await entry(p.old)];
    for (const [table, id] of [['takes', takes[1]], ['timeline_entries', entries[1]]]) await run('INSERT INTO owner_only_marks (row_table, row_id) VALUES ($1, $2::bigint::text)', [table, id]);
    await p.move();
    await p.purge();
    for (const table of ['takes', 'timeline_entries']) {
      expect(await rows(`SELECT EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = '${table}' AND m.row_id = t.id::text) AS marked FROM ${table} t WHERE t.page_id = $1`, [p.now])).toEqual([{ marked: true }]);
    }
  }, 60_000);

  test('of two equal takes or timeline entries, the one the owner confirmed stays', async () => {
    for (const confirmed of ['old', 'now'] as const) {
      const p = await pair();
      await setText(p.now, fence(['Hires in May']));
      for (const page of [p.old, p.now]) {
        await maintenanceTransaction(engine, async tx => {
          await tx.executeRaw("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, 'Hires in May', 'bet', 'alice-example', 0.4), ($1, 2, 'Ships in May', 'bet', 'alice-example', 0.4)", [page]);
          await tx.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary) VALUES ($1, '2024-01-02', 'manual', 'Joined the board')", [page]);
          if (page === p[confirmed]) await withTrustPromotion(tx, 'user_confirmed', async () => {
            for (const table of ['takes', 'timeline_entries']) await tx.executeRaw(`UPDATE ${table} SET trust_tier = 'user_confirmed' WHERE page_id = $1`, [page]);
          });
        });
      }
      const [event] = [await put(p.source, 'events/joined-example', 'event')];
      await run('UPDATE timeline_entries SET event_page_id = $2 WHERE page_id = $1', [confirmed === 'old' ? p.now : p.old, event]);
      await p.move();
      await p.purge();
      expect(await rows('SELECT row_num AS n, claim, trust_tier AS trust FROM takes WHERE page_id = $1 ORDER BY 1', [p.now])).toEqual([
        { n: 1, claim: 'Hires in May', trust: 'user_confirmed' }, { n: 2, claim: 'Ships in May', trust: 'user_confirmed' }]);
      expect(await rows('SELECT summary, trust_tier AS trust, event_page_id::int AS event FROM timeline_entries WHERE page_id = $1', [p.now])).toEqual([{ summary: 'Joined the board', trust: 'user_confirmed', event }]);
    }
  }, 60_000);

  test('a take meets the text of the new page before that text\'s takes are stored: the same claim is the same take, another claim does not get its outcome', async () => {
    const p = await pair();
    await setText(p.now, fence(['Ships in June', 'Hires in May', 'Moves in June']));
    const outcome = { resolved_at: '2024-06-01', resolved_quality: 'correct' };
    for (const [row, claim] of [[1, 'Kept only in the database'], [2, 'Hires in May'], [5, 'Moves in June']] as const) await addTake(p.old, row, claim, outcome);
    await addTake(p.old, 4, 'Moves in June', { active: false, resolved_at: '2024-05-01', resolved_quality: 'incorrect' });
    await p.move();
    await p.purge();
    const now = () => rows('SELECT row_num AS n, claim, resolved_quality AS quality FROM takes WHERE page_id = $1 ORDER BY 1', [p.now]);
    expect(await now()).toEqual([{ n: 2, claim: 'Hires in May', quality: 'correct' }, { n: 3, claim: 'Moves in June', quality: 'correct' }, { n: 4, claim: 'Moves in June', quality: 'incorrect' }, { n: 6, claim: 'Kept only in the database', quality: 'correct' }]);
    await extractTakesFromDb(engine, { slugs: [p.nowSlug], sourceId: p.source });
    expect((await now()).slice(0, 3)).toEqual([{ n: 1, claim: 'Ships in June', quality: null }, { n: 2, claim: 'Hires in May', quality: 'correct' }, { n: 3, claim: 'Moves in June', quality: 'correct' }]);
  }, 60_000);

  test('a claim purged under the new name does not come back and does not stop the move', async () => {
    const p = await pair();
    await addTake(p.old, 1, 'Ships in May');
    await addTake(p.old, 2, 'Hires in May', { superseded_by: 1 });
    await run('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 1), ($1, $2, 2, 2)', [p.peer, p.old]);
    await run("INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, promoted_row_num) VALUES ($1, $2, 'c', 'v', 'r', 'accepted', 'Ships in May', 'bet', 'a', 0.5, 'm', 1)", [p.source, p.oldSlug]);
    await run("INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ($1, $2, gbrain_fact_fingerprint('Ships in May'))", [p.source, p.nowSlug]);
    await p.move();
    await p.purge();
    expect(await rows('SELECT row_num AS n, claim, superseded_by FROM takes WHERE page_id = $1', [p.now])).toEqual([{ n: 2, claim: 'Hires in May', superseded_by: null }]);
    expect(await rows('SELECT take_page_id AS page, take_row_num AS n FROM synthesis_evidence WHERE synthesis_page_id = $1', [p.peer])).toEqual([{ page: p.now, n: 2 }]);
    expect(await rows('SELECT status, promoted_row_num AS n FROM take_proposals WHERE source_id = $1 AND page_slug = $2', [p.source, p.nowSlug])).toEqual([{ status: 'superseded', n: null }]);
  }, 60_000);

  test('an accepted proposal never comes to name another claim, and one that a crash left without its row gets the row its take has', async () => {
    const propose = (p: Ids, slug: string, claim: string, row: number | null) => run(`INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id, promoted_row_num)
      VALUES ($1, $2, 'c', 'v', 'r', 'accepted', $3, 'bet', 'a', 0.5, 'm', $4) RETURNING id`, [p.source, slug, claim, row]);
    const proposals = (p: Ids & { nowSlug: string }) => rows('SELECT claim_text AS claim, status, promoted_row_num AS n FROM take_proposals WHERE source_id = $1 AND page_slug = $2 ORDER BY 1', [p.source, p.nowSlug]);
    // Its take was removed from the old page, which has no take left.
    let p = await pair();
    await propose(p, p.oldSlug, 'Ships in May', 1);
    await addTake(p.now, 1, 'Ships in June');
    await p.move();
    expect(await proposals(p)).toEqual([{ claim: 'Ships in May', status: 'superseded', n: null }]);
    // Its take was removed from the surviving page, and a take that moves there gets the number; nobody uses number 5.
    p = await pair();
    await propose(p, p.nowSlug, 'Ships in May', 1);
    await propose(p, p.nowSlug, 'Ships in July', 5);
    await addTake(p.now, 7, 'Hires in May', { superseded_by: 1 });
    await addTake(p.old, 1, 'Ships in June');
    await p.move();
    expect(await proposals(p)).toEqual([{ claim: 'Ships in July', status: 'accepted', n: 5 }, { claim: 'Ships in May', status: 'superseded', n: null }]);
    expect(await rows('SELECT row_num AS n, superseded_by FROM takes WHERE page_id = $1 ORDER BY 1', [p.now])).toEqual([{ n: 1, superseded_by: null }, { n: 7, superseded_by: null }]);
    // The accept wrote the take, and a crash stopped it before it saved the row number.
    p = await pair();
    const [{ id }] = await propose(p, p.oldSlug, 'Ships in May', null) as Array<{ id: number }>;
    await addTake(p.old, 1, 'Ships in May', { source: `take_proposals#${id} (edited)` });
    await addTake(p.now, 1, 'Ships in June');
    await p.move();
    expect(await proposals(p)).toEqual([{ claim: 'Ships in May', status: 'accepted', n: 2 }]);
  }, 60_000);

  test('a saved version of a large page keeps its text, and does not mix with the surviving page', async () => {
    const source = `mv-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await rows("INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}')", [source]);
    const old = await createSegmentedPage(engine, { slug: 'notes/old-large', sourceId: source, truth: 'old line\n'.repeat(12_000) });
    const now = await createSegmentedPage(engine, { slug: 'notes/new-large', sourceId: source, truth: 'new line\n'.repeat(9_000) });
    await engine.transaction(tx => tx.createVersion('notes/old-large', { sourceId: source }));
    await engine.transaction(tx => tx.createVersion('notes/new-large', { sourceId: source }));
    const text = async (page: number, generation?: number) => {
      const parts = await engine.readManifest(page, generation === undefined ? {} : { generation });
      const bodies = await engine.readSegmentTexts(source, parts.map(part => part.sha256));
      return parts.map(part => Buffer.from(bodies.get(Buffer.from(part.sha256).toString('hex'))!).toString('utf8')).join('');
    };
    await carryRenameIdentity(engine, source, 'notes/old-large', 'notes/new-large');
    expect(await text(old.id)).toBe('old line\n'.repeat(12_000));
    await engine.softDeletePage('notes/old-large', { sourceId: source });
    await run("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [old.id]);
    await engine.purgeDeletedPages(72, { onlyIds: [old.id] });
    await engine.sweepSegments({ sourceId: source, graceMs: 0 });
    const versions = await rows<{ g: string; hash: string }>('SELECT body_generation AS g, content_hash AS hash FROM page_versions WHERE page_id = $1 ORDER BY id', [now.id]);
    expect(versions).toHaveLength(2);
    expect(await Promise.all(versions.map(v => text(now.id, Number(v.g))))).toEqual(['old line\n'.repeat(12_000), 'new line\n'.repeat(9_000)]);
    expect(await text(now.id)).toBe('new line\n'.repeat(9_000));
  }, 120_000);

  test('a real sync that renames a file onto an existing page keeps the outcome of a take and the attached payload', async () => {
    const source = `mv-${randomUUID().replace(/-/g, '').slice(0, 12)}`, root = join(home, source);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    mkdirSync(join(root, 'people'), { recursive: true });
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 'example@example.invalid'); git('config', 'user.name', 'Example');
    writeFileSync(join(root, 'people', 'alice.md'), '---\ntype: person\ntitle: Alice\n---\n\nAlice is a person with a page.\n');
    git('add', '-A'); git('commit', '-qm', 'initial');
    await rows("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}')", [source, root]);
    const sync = () => performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, async () => {
      await sync();
      const alice = Number((await rows("SELECT id FROM pages WHERE source_id = $1 AND slug = 'people/alice'", [source]))[0]!.id);
      await run("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, resolved_at, resolved_quality) VALUES ($1, 1, 'Ships in May', 'bet', 'alice-example', 0.7, now(), 'correct')", [alice]);
      await run("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'crm', '{\"seats\": 4}')", [alice]);
      const bob = await put(source, 'people/bob');
      renameSync(join(root, 'people', 'alice.md'), join(root, 'people', 'bob.md'));
      git('add', '-A'); git('commit', '-qm', 'rename alice onto bob');
      expect((await sync()).status).toBe('synced');
      expect(await rows('SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE id = $1', [alice])).toEqual([{ gone: true }]);
      await run("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [alice]);
      await engine.purgeDeletedPages(72, { onlyIds: [alice] });
      expect(await rows('SELECT claim, resolved_quality FROM takes WHERE page_id = $1', [bob])).toEqual([{ claim: 'Ships in May', resolved_quality: 'correct' }]);
      expect(await rows('SELECT source, data FROM raw_data WHERE page_id = $1', [bob])).toEqual([{ source: 'crm', data: { seats: 4 } }]);
    });
  }, 120_000);
});
