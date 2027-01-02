/**
 * 1. Protects: a main table that was copied and swapped by hand lost its key, defaults, NOT NULL and links, and nothing failed:
 *    an entry taken out of its page stayed stored, its page got it back later, rows of deleted pages stayed. Doctor names it, a
 *    save says what it could not match and never writes such an entry into the text, and initSchema or `gbrain repair
 *    table-rules` makes the table whole without losing a row.
 * 2. Fails when: a lost rule goes unnamed, a whole brain (fresh or upgraded from an old release) is called damaged, a row is
 *    lost, a taken-out entry returns to its page, or a refused repair changes anything.
 * 3. Real seams: PGLite and Postgres engines, the real save path, initSchema, the repair runner.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite/vector';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { childTableOrphansCheck } from '../src/commands/doctor/checks/core-health.ts';
import { tableRulesFields } from '../src/commands/doctor/checks/schema-health.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { materializeTimeline, prepareCanonicalProjections } from '../src/core/persistence/canonical-projections.ts';
import { dropKeptPages, putKeptPageBack } from '../src/core/persistence/kept-pages.ts';
import { rehomeRows } from '../src/core/persistence/page-move-rows.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeConfirmToken } from '../src/core/facts/purge.ts';
import { loadOperation } from '../src/core/operation-load.ts';
import { unkeyedTimelinePages } from '../src/core/timeline-extract.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { orphanChildrenRepair } from '../src/core/repair/orphan-children.ts';
import { tableRulesRepair } from '../src/core/repair/table-rules.ts';
import { lostTableRules, MAIN_TABLES, repairTableRules, repairTableRulesOnInit, tableRulesLine } from '../src/core/table-rules.ts';
import { dropSetAsideOfErased, nameSetAsidePages, openSetAside, setAsideAccess, setAsideRows } from '../src/core/set-aside.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ctxFor = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const entry = (day: string, what: string) => `- **2026-03-${day}** | meeting — ${what}`;
const note = (...entries: string[]) => `---\ntitle: Widget plan\ntype: note\n---\n\nThe plan for widget-co.\n\n<!-- timeline -->\n\n${entries.join('\n')}\n`;

/** What `CREATE TABLE _clean AS SELECT ... ; DROP TABLE x; ALTER TABLE _clean RENAME TO x` leaves, with the indexes and triggers a later schema replay puts back. */
async function swap(engine: BrainEngine, table: string): Promise<void> {
  await engine.transaction(async tx => {
    const again = (await tx.executeRaw<{ d: string }>(`SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i WHERE i.indrelid = '${table}'::regclass AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u'))
      UNION ALL SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal`)).map(row => row.d);
    await tx.executeRaw(`CREATE TABLE _clean AS SELECT * FROM ${table}`);
    await tx.executeRaw(`DROP TABLE ${table} CASCADE`);
    await tx.executeRaw(`ALTER TABLE _clean RENAME TO ${table}`);
    for (const statement of again) await tx.executeRaw(statement);
  });
}

for (const kind of testBackends()) describe(`rules of the main tables (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  beforeEach(async () => {
    close = null;
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    // A brain loaded from the test snapshot returns from initSchema before the repair.
    else await withEnv({ GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  }, 60_000);
  afterEach(async () => { if (close) await close(); else await engine.disconnect(); }, 60_000);

  const rows = <T>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
  const revisionOf = async (slug: string) => {
    const [page] = await rows<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE slug = $1', [slug]);
    return page ? { expected_revision: page.revision } : {};
  };
  const save = async (slug: string, content: string) => (await submitPageMutation(ctxFor(engine), { operation: 'put_page', params: { slug, content, ...await revisionOf(slug) } }) as { outcome?: Record<string, any> } & Record<string, any>);
  const outcomeOf = (result: Record<string, any>) => result.outcome ?? result;
  const stored = async (slug: string) => (await rows<{ summary: string }>('SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.date, t.summary', [slug])).map(row => row.summary);
  const textOf = async (slug: string) => { const page = (await engine.getPage(slug, { sourceId: 'default' }))!; return `${page.compiled_truth}\n${page.timeline}`; };
  const rulesOf = async (table: string) => rows<{ rule: string }>(`SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conrelid = '${table}'::regclass AND contype IN ('p', 'f')
    UNION ALL SELECT a.attname || ' ' || a.attnotnull || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = '${table}'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = ANY($1::text[]) ORDER BY 1`, [['id', ...Object.keys(MAIN_TABLES[table]!.defaults), ...MAIN_TABLES[table]!.required]]);

  /** A page with three entries whose table is then swapped; the next two entries are stored without a number. */
  async function damagedTimeline() {
    await save('notes/gone', note(entry('01', 'Kickoff of a page that goes')));
    await save('notes/widget', note(entry('02', 'Kickoff')));
    await swap(engine, 'timeline_entries');
    await save('notes/widget', note(entry('02', 'Kickoff'), entry('03', 'Price agreed'), entry('04', 'Launch moved')));
    await rows("DELETE FROM pages WHERE slug = 'notes/gone'");
  }

  test('a fresh brain has every rule, and the list knows every key and link of a main table', async () => {
    expect(await lostTableRules(engine)).toEqual([]);
    const links = (await rows<{ t: string; c: string; p: string; d: string }>(`SELECT k.conrelid::regclass::text AS t, a.attname AS c, k.confrelid::regclass::text AS p, k.confdeltype AS d FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND k.conrelid::regclass::text = ANY($1::text[]) `, [Object.keys(MAIN_TABLES)])).map(row => `${row.t}.${row.c} ${row.p} ${row.d === 'n' ? 'SET NULL' : row.d === 'c' ? 'CASCADE' : row.d}`).sort();
    expect(links).toEqual(Object.entries(MAIN_TABLES).flatMap(([t, { links }]) => Object.entries(links).map(([c, [p, d]]) => `${t}.${c} ${p} ${d}`)).sort());
    expect(tableRulesFields([], 0).status).toBe('ok');
  });

  test('a save on a swapped timeline table says what it could not match and keeps the entry out of the text', async () => {
    await damagedTimeline();
    const lost = await lostTableRules(engine);
    expect(lost.map(rule => `${rule.rule} ${rule.column}`)).toEqual(expect.arrayContaining(['key id', 'default id', 'not_null id', 'default created_at', 'link page_id', 'link event_page_id']));
    const check = tableRulesFields(lost, 0);
    expect(check.status).toBe('fail');
    expect(check.message).toContain('timeline_entries lacks: primary key');
    expect(check.message).toContain('a save cannot find it again');

    const result = outcomeOf(await save('notes/widget', note(entry('02', 'Kickoff'), entry('04', 'Launch moved'))));
    expect(result.timeline_rows_not_changed).toMatchObject({ removed: 1, changed: 0, not_in_page: 0 });
    const again = outcomeOf(await save('notes/widget', note(entry('02', 'Kickoff'), entry('04', 'Launch moved'), entry('05', 'Second order'))));
    expect(again.timeline_rows_not_changed).toMatchObject({ removed: 0, not_in_page: 1 });
    expect(await textOf('notes/widget')).not.toContain('Price agreed');
    expect(await stored('notes/widget')).toContain('Price agreed');
  });

  test('the repair makes the table whole, loses no row, and the next save does not bring a taken-out entry back', async () => {
    const whole = await rulesOf('timeline_entries');
    await damagedTimeline();
    await save('notes/widget', note(entry('02', 'Kickoff'), entry('04', 'Launch moved')));
    const [pageId] = await rows<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/widget'");
    await rows("INSERT INTO timeline_entries (page_id, date, source, summary, detail, trust_tier) VALUES ($1, '2026-03-09', 'mail', 'Only the database has this', '', 'unknown')", [pageId!.id]);
    const before = await rows<{ id: number | null; summary: string }>('SELECT id, summary FROM timeline_entries ORDER BY summary');

    const scope = await resolveRepairScope(engine);
    expect((await runRepair(ctxFor(engine), tableRulesRepair, scope, { apply: false })).applied).toBe(0);
    expect(await lostTableRules(engine)).not.toEqual([]);
    const run = await runRepair(ctxFor(engine), tableRulesRepair, scope, { apply: true });
    expect(run.applied).toBe(1);

    expect(await lostTableRules(engine)).toEqual([]);
    expect(await rulesOf('timeline_entries')).toEqual(whole);
    const after = await rows<{ id: number; summary: string; known: boolean }>("SELECT id, summary, created_at <> '1970-01-01 00:00:00+00' AS known FROM timeline_entries ORDER BY summary");
    const aside = await rows<{ why: string; summary: string }>("SELECT why, row_data->>'summary' AS summary FROM gbrain_repair.set_aside ORDER BY why");
    expect([...after, ...aside].map(row => row.summary).sort()).toEqual(before.map(row => row.summary).sort());
    expect(aside).toEqual([{ why: 'missing_parent', summary: 'Kickoff of a page that goes' }, { why: 'taken_out_of_page', summary: 'Price agreed' }]);
    for (const row of before) if (row.id != null && row.summary === 'Kickoff') expect(after.find(a => a.summary === 'Kickoff')!.id).toBe(row.id);
    expect(after.find(row => row.summary === 'Launch moved')).toMatchObject({ known: false });
    expect(Math.min(...after.filter(row => row.summary !== 'Kickoff').map(row => row.id))).toBeGreaterThan(1_000_000);

    const saved = outcomeOf(await save('notes/widget', note(entry('02', 'Kickoff'), entry('05', 'Second order'))));
    expect(saved.timeline_rows_not_changed).toBeUndefined();
    expect(saved.timeline_rows_removed.count).toBe(1);
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Second order', 'Only the database has this']);
    expect(await textOf('notes/widget')).not.toContain('Price agreed');
    expect(await textOf('notes/widget')).not.toContain('Only the database has this');
    await rows("DELETE FROM pages WHERE slug = 'notes/widget'");
    expect(await rows('SELECT 1 FROM timeline_entries')).toEqual([]);
    expect(await setAsideRows(engine)).toBe(2);
    expect(tableRulesFields([], 2).message).toContain('gbrain_repair.set_aside');
    expect(await repairTableRules(engine, 'timeline_entries')).toEqual({ table: 'timeline_entries', status: 'whole' });
  }, 30_000);

  test('an entry the owner confirmed stays when it was taken out of its page, and the owner is asked', async () => {
    await damagedTimeline();
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE timeline_entries SET trust_tier = 'user_confirmed' WHERE summary = 'Price agreed'")));
    await save('notes/widget', note(entry('02', 'Kickoff')));
    expect((await repairTableRules(engine, 'timeline_entries')).set_aside).toEqual({ missing_parent: 1, taken_out_of_page: 1 });
    expect(await rows("SELECT row_data->>'summary' AS summary FROM gbrain_repair.set_aside WHERE why = 'taken_out_of_page'")).toEqual([{ summary: 'Launch moved' }]);
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Price agreed']);

    await rows("UPDATE pages SET links_extracted_at = NULL");
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Price agreed']);
    expect(await rows("SELECT t.summary, tp.status, tp.before_state->>'change' AS change FROM trust_proposals tp JOIN timeline_entries t ON t.id = tp.target_id WHERE tp.target_table = 'timeline_entries'"))
      .toEqual([{ summary: 'Price agreed', status: 'pending', change: 'removed' }]);
  }, 60_000);

  test('a page whose trust changes while the repair waits for the table is read again', async () => {
    await damagedTimeline();
    const mark = async () => (await unkeyedTimelinePages(engine, 0))[0]!.revision, before = await mark();
    await rows("UPDATE pages SET trust_tier = 'unknown' WHERE slug = 'notes/widget'");
    expect(await mark()).not.toBe(before);
  }, 60_000);

  test('page_versions and the timeline table repaired in one run: the entries taken out of a page are still found', async () => {
    await save('notes/widget', note(entry('02', 'Kickoff')));
    for (const table of ['page_versions', 'timeline_entries']) await swap(engine, table);
    await save('notes/widget', note(entry('02', 'Kickoff'), entry('03', 'Price agreed')));
    await save('notes/widget', note(entry('02', 'Kickoff')));
    await save('notes/widget', note(entry('02', 'Kickoff'), entry('05', 'Second order')));
    expect(await rows('SELECT 1 FROM page_versions WHERE id IS NULL')).not.toEqual([]);
    await engine.initSchema({ ifNeeded: true });
    expect(await lostTableRules(engine)).toEqual([]);
    expect(await rows("SELECT why, row_data->>'summary' AS summary FROM gbrain_repair.set_aside")).toEqual([{ why: 'taken_out_of_page', summary: 'Price agreed' }]);
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Second order']);
  }, 60_000);

  test('initSchema repairs by itself, and does not try again within a day', async () => {
    await damagedTimeline();
    await engine.initSchema({ ifNeeded: true });
    expect(await lostTableRules(engine)).toEqual([]);
    await swap(engine, 'timeline_entries');
    await engine.initSchema({ ifNeeded: true });
    expect(await lostTableRules(engine)).not.toEqual([]);
    await engine.setConfig('table_rules.tried_at', new Date(Date.now() - 25 * 3_600_000).toISOString());
    await engine.initSchema({ ifNeeded: true });
    expect(await lostTableRules(engine)).toEqual([]);
  }, 60_000);

  test('pages and everything that points to them come back, and an emptied reference keeps its old row', async () => {
    await save('notes/a', note(entry('02', 'Kickoff')));
    await save('notes/b', note(entry('03', 'Review')));
    await rows(`INSERT INTO links (from_page_id, to_page_id, link_type, context, origin_page_id) SELECT a.id, b.id, 'mentions', '', 987654 FROM pages a, pages b WHERE false`);
    for (const table of ['links', 'pages']) await swap(engine, table);
    await rows(`INSERT INTO links (from_page_id, to_page_id, link_type, context, origin_page_id) SELECT a.id, b.id, 'mentions', '', 3000000 FROM pages a, pages b WHERE a.slug = 'notes/a' AND b.slug = 'notes/b'`);
    const pages = await rows('SELECT id, slug, knowledge_revision::text AS revision, updated_at::text AS updated FROM pages ORDER BY slug');
    expect(new Set((await lostTableRules(engine)).map(rule => rule.table))).toEqual(new Set(['pages', 'content_chunks', 'links', 'tags', 'raw_data', 'timeline_entries', 'page_versions', 'files', 'takes']));
    expect((await runRepair(ctxFor(engine), tableRulesRepair, await resolveRepairScope(engine), { apply: true })).applied).toBe(9);
    expect(await lostTableRules(engine)).toEqual([]);
    expect(await rows('SELECT id, slug, knowledge_revision::text AS revision, updated_at::text AS updated FROM pages ORDER BY slug')).toEqual(pages);
    expect(await rows("SELECT link_type, origin_page_id FROM links WHERE link_type = 'mentions' AND id > 1000000")).toEqual([{ link_type: 'mentions', origin_page_id: null }]);
    expect(await rows("SELECT why, row_data->>'origin_page_id' AS origin FROM gbrain_repair.set_aside")).toEqual([{ why: 'emptied: origin_page_id', origin: '3000000' }]);
    const [next] = await rows<{ id: number }>("INSERT INTO pages (slug, type, title) VALUES ('notes/c', 'note', 'C') RETURNING id");
    expect(next!.id).toBeGreaterThan(3_000_000);
  }, 60_000);

  test('a row that is set aside takes along what belonged to it in other tables, and the repair keeps and counts that too', async () => {
    await save('notes/a', note(entry('02', 'Kickoff')));
    const [page] = await rows<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/a'");
    for (const table of ['takes', 'content_chunks']) await rows(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_page_id_fkey`);
    await rows(`INSERT INTO takes (id, page_id, row_num, claim, kind, holder) VALUES (71, ${page!.id}, 1, 'Stays', 'take', 'world'), (72, 999999, 1, 'Page is gone', 'take', 'world')`);
    await rows("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES (71, 'a', '2026-06-01', 'owner'), (72, 'b', '2026-07-01', 'owner')");
    await rows("INSERT INTO take_domain_assignments (take_id, domain, pack) VALUES (72, 'pricing', 'base'), (72, 'hiring', 'base')");
    await rows("INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES (72, 999999, 1, 0.4, 'The order was cut')");
    await rows(`INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES (${page!.id}, 999999, 1, 1)`);
    await rows("CREATE TABLE widget_notes (id int PRIMARY KEY, decision_id bigint REFERENCES drift_decisions(id) ON DELETE CASCADE, take_id bigint REFERENCES takes(id) ON DELETE SET NULL)");
    try {
      await rows('INSERT INTO widget_notes SELECT 1, id, 72 FROM drift_decisions UNION ALL SELECT 2, NULL, 72 UNION ALL SELECT 3, NULL, 71');
      const result = await repairTableRules(engine, 'takes');
      expect(result).toMatchObject({ status: 'repaired', rows_before: 2, rows_after: 1, set_aside: { missing_parent: 1 }, links_emptied: 1,
        went_along: { drift_decisions: 1, synthesis_evidence: 1, take_domain_assignments: 2, take_horizons: 1, widget_notes: 1 } });
      expect(tableRulesLine(result)).toContain('the rows of other tables that belonged to them: ');
      expect(tableRulesLine(result)).toContain('2 of take_domain_assignments');
      expect(await rows("SELECT table_name || ' ' || why AS kept, count(*)::int AS n FROM gbrain_repair.set_aside GROUP BY 1 ORDER BY 1")).toEqual([
        { kept: 'drift_decisions went_with: takes', n: 1 }, { kept: 'synthesis_evidence went_with: takes', n: 1 }, { kept: 'take_domain_assignments went_with: takes', n: 2 },
        { kept: 'take_horizons went_with: takes', n: 1 }, { kept: 'takes missing_parent', n: 1 }, { kept: 'widget_notes emptied: take_id', n: 1 }, { kept: 'widget_notes went_with: takes', n: 1 }]);
      expect(await rows("SELECT row_data->>'reasoning' AS reasoning FROM gbrain_repair.set_aside WHERE table_name = 'drift_decisions'")).toEqual([{ reasoning: 'The order was cut' }]);
      expect(await rows('SELECT take_id::int AS take FROM take_horizons')).toEqual([{ take: 71 }]);
      expect(await rows('SELECT id, take_id::int AS take FROM widget_notes ORDER BY id')).toEqual([{ id: 2, take: null }, { id: 3, take: 71 }]);
    } finally { await rows('DROP TABLE widget_notes'); }
  }, 60_000);

  /** Every table of every schema that still holds the words. */
  const holding = async (words: string) => {
    const found: string[] = [];
    for (const { name } of await rows<{ name: string }>("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1"))
      if ((await rows(`SELECT 1 FROM ${name} x WHERE strpos(to_jsonb(x)::text, $1) > 0 LIMIT 1`, [words])).length) found.push(name);
    return found;
  };
  const op = async (name: string, params: Record<string, unknown>) => (await loadOperation(name))!.handler(ctxFor(engine), params) as Promise<Record<string, any>>;
  const purgeFact = async (id: number) => {
    const [fact] = await rows<{ fact_hash: string }>('SELECT gbrain_fact_fingerprint(fact) AS fact_hash FROM facts WHERE id = $1', [id]);
    const { expected_revision } = await op('purge_fact', { id: String(id), dry_run: true });
    return op('purge_fact', { id: String(id), confirm: purgeConfirmToken(fact!), expected_revision, request_id: crypto.randomUUID() });
  };
  const purgePage = async (slug: string) => op('delete_page', { slug, purge: true, ...await revisionOf(slug) });

  test('a database role that may not open the rows set aside is told so, and its transaction goes on', async () => {
    expect(await setAsideAccess(engine)).toBe('none');
    await rows('CREATE ROLE set_aside_reader');
    try {
      await engine.transaction(async tx => {
        await openSetAside(tx);
        expect(await setAsideAccess(tx)).toBe('open');
        await tx.executeRaw('SET LOCAL ROLE set_aside_reader');
        expect(await setAsideAccess(tx)).toBe('closed');
        expect([await dropSetAsideOfErased(tx, [1]), await setAsideRows(tx)]).toEqual([0, 0]);
        expect(await tx.executeRaw('SELECT 1 AS still')).toEqual([{ still: 1 }]);
        // Row-level security would answer such a role with no rows, which must not read as "nothing is there".
        await tx.executeRaw('RESET ROLE');
        await tx.executeRaw('GRANT USAGE ON SCHEMA gbrain_repair TO set_aside_reader');
        await tx.executeRaw('GRANT SELECT, UPDATE, DELETE ON gbrain_repair.set_aside TO set_aside_reader');
        await tx.executeRaw('SET LOCAL ROLE set_aside_reader');
        expect(await setAsideAccess(tx)).toBe('closed');
        await tx.executeRaw('RESET ROLE');
        await tx.executeRaw('DROP OWNED BY set_aside_reader');
      });
    } finally { await rows('DROP ROLE set_aside_reader'); }
  }, 60_000);

  test('a table too large to repair while the schema comes up to date waits for the command', async () => {
    await damagedTimeline();
    const all = () => rows('SELECT * FROM timeline_entries ORDER BY summary'), before = await all(), lost = await lostTableRules(engine), said = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await repairTableRulesOnInit(engine, before.length - 1);
      expect(said.mock.calls.join('')).toContain('In a quiet hour run: gbrain repair table-rules --apply');
      expect([await all(), await lostTableRules(engine), await engine.getConfig('table_rules.tried_at')]).toEqual([before, lost, null]);
      await repairTableRulesOnInit(engine, before.length);
    } finally { said.mockRestore(); }
    expect(await lostTableRules(engine)).toEqual([]);
  }, 60_000);

  test('a table whose rows without a number are held back keeps them so, until the hold is lifted', async () => {
    await damagedTimeline();
    await rows("INSERT INTO timeline_entries (id, page_id, date, source, summary, detail) SELECT 0, id, '1970-01-01', 'test', 'Stand-in', '' FROM pages WHERE slug = 'notes/widget'");
    await rows("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', '0', 'default', 'test')");
    const all = () => rows('SELECT * FROM timeline_entries ORDER BY summary'), before = await all(), lost = await lostTableRules(engine);
    await engine.initSchema({ ifNeeded: true });
    const refused = await repairTableRules(engine, 'timeline_entries');
    expect(refused).toEqual({ table: 'timeline_entries', status: 'refused', reason: 'rows_held_back' });
    expect(tableRulesLine(refused)).toContain('lift that hold first');
    expect([await all(), await lostTableRules(engine), await engine.getConfig('table_rules.tried_at')]).toEqual([before, lost, null]);
    await rows("DELETE FROM needs_rederive WHERE derived_id = '0'");
    await rows('DELETE FROM timeline_entries WHERE id = 0');
    await engine.initSchema({ ifNeeded: true });
    expect(await lostTableRules(engine)).toEqual([]);
  }, 60_000);

  test('a removed source takes the rows set aside of its pages along, and only those', async () => {
    for (const id of ['one', 'two']) await rows('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    const page = async (source: string, slug: string) => Number((await engine.putPage(slug, { type: 'note', title: 'Widget', compiled_truth: 'The plan.' }, { sourceId: source })).id);
    const one = await page('one', 'notes/widget'), two = await page('two', 'notes/widget'), moved = await page('one', 'notes/moved'), left = await page('two', 'notes/left');
    // Older copies of the two pages that move, as a page brought back from its copy has one.
    for (const [source, slug, id] of [['one', 'notes/moved', moved], ['two', 'notes/left', left]] as const)
      await rows('INSERT INTO kept_pages (source_id, slug, page_id, deleted_at, restored_at) VALUES ($1, $2, $3, now(), now())', [source, slug, id]);
    await engine.transaction(async tx => openSetAside(tx));
    await rows("INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) SELECT 'links', 'missing_parent', x FROM jsonb_array_elements($1::text::jsonb) x", [JSON.stringify([
      { context: 'link between them', from_page_id: one, to_page_id: two }, { context: 'of one', page_id: one }, { context: 'moved from one to two', page_id: moved }, { context: 'moved from two to one', page_id: left },
      { context: 'link of a page that moved away', from_page_id: moved, to_page_id: one }, { context: 'of two', page_id: two }, { context: 'no page, of one', source_id: 'one', page_id: 999999 }, { context: 'nobody knows', page_id: 999999 }])]);
    await engine.transaction(async tx => { await tx.executeRaw('UPDATE gbrain_repair.set_aside SET set_aside_at = now()'); await nameSetAsidePages(tx); });
    const [at] = await rows<{ one: string; two: string }>("SELECT (SELECT incarnation::text FROM sources WHERE id = 'one') AS one, (SELECT incarnation::text FROM sources WHERE id = 'two') AS two");
    for (const [from, to, slug, page_id] of [['one', 'two', 'notes/moved', moved], ['two', 'one', 'notes/left', left]] as const)
      await engine.transaction(async tx => rehomeRows(tx, { from, to, slug, page_id, from_incarnation: at![from], to_incarnation: at![to], opens: false }));
    expect((await rows<{ of: string }>("SELECT row_data->>'context' || ': ' || array_to_string(source_ids, ', ') AS of FROM gbrain_repair.set_aside ORDER BY id")).map(row => row.of)).toEqual(['link between them: one, two', 'of one: one',
      'moved from one to two: two', 'moved from two to one: one', 'link of a page that moved away: one, two', 'of two: two', 'no page, of one: one', 'nobody knows: ']);
    expect(await deleteSourceRow(engine, 'one')).toBe(true);
    expect((await rows<{ what: string }>("SELECT row_data->>'context' AS what FROM gbrain_repair.set_aside ORDER BY id")).map(row => row.what)).toEqual(['moved from one to two', 'of two', 'nobody knows']);
  }, 60_000);

  test('a row set aside follows its page to the source of the copy that came back, and of the copy that is left', async () => {
    for (const id of ['one', 'two']) await rows('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    // A page that was in `one`, then in `two`, and is now only a copy from each.
    const twice = async (slug: string) => {
      const page = await engine.putPage(slug, { type: 'note', title: 'Widget', compiled_truth: 'The plan.' }, { sourceId: 'one' }), id = Number(page.id), copies: number[] = [];
      for (const source of ['one', 'two']) {
        const [copy] = await rows<{ id: number }>('INSERT INTO kept_pages (source_id, slug, page_id, deleted_at) VALUES ($1, $2, $3, now()) RETURNING id', [source, slug, id]);
        copies.push(Number(copy!.id));
        await rows("INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT $1, 'pages', to_jsonb(p) || jsonb_build_object('source_id', $3::text) FROM pages p WHERE p.id = $2", [copies.at(-1), id, source]);
      }
      await rows('DELETE FROM pages WHERE id = $1', [id]);
      await engine.transaction(async tx => {
        await openSetAside(tx);
        await tx.executeRaw("INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) VALUES ('links', 'missing_parent', jsonb_build_object('context', $1::text, 'page_id', $2::int))", [slug, id]);
        await nameSetAsidePages(tx);
      });
      return { id, copies: copies as [number, number] };
    };
    const at = () => rows("SELECT row_data->>'context' AS of, source_ids FROM gbrain_repair.set_aside ORDER BY id");
    const back = await twice('notes/back'), left = await twice('notes/left');
    expect(await at()).toEqual([{ of: 'notes/back', source_ids: ['two'] }, { of: 'notes/left', source_ids: ['two'] }]);
    expect((await engine.transaction(async tx => putKeptPageBack(tx, back.copies[0], 'notes/back'))).page_id).toBe(back.id);
    expect(await at()).toEqual([{ of: 'notes/back', source_ids: ['one'] }, { of: 'notes/left', source_ids: ['two'] }]);
    await engine.transaction(async tx => dropKeptPages(tx, 'two', { ids: [left.copies[1]] }));
    expect(await at()).toEqual([{ of: 'notes/back', source_ids: ['one'] }, { of: 'notes/left', source_ids: ['one'] }]);
    expect(await deleteSourceRow(engine, 'two')).toBe(true);
    expect(await at()).toHaveLength(2);
    expect(await deleteSourceRow(engine, 'one')).toBe(true);
    expect(await at()).toEqual([]);
  }, 60_000);

  test('a fact purged after the repair is gone from the rows the repair set aside too', async () => {
    const older = await engine.insertFact({ fact: 'Keeps the spare key under the blue pot', kind: 'fact', entity_slug: 'people/bob-example', visibility: 'world', source: 'test' }, { source_id: 'default' });
    await swap(engine, 'facts');
    await rows('UPDATE facts SET superseded_by = 999999 WHERE id = $1', [older.id]);
    expect(await repairTableRules(engine, 'facts')).toMatchObject({ status: 'repaired', links_emptied: 1 });
    expect(await rows('SELECT row_data AS kept, source_ids FROM gbrain_repair.set_aside')).toEqual([{ kept: { id: Number(older.id), superseded_by: 999999 }, source_ids: [] }]);
    for (const [table, why, kept, source] of [
      ['takes', 'missing_parent', { claim: 'Keeps the spare key under the blue pot', page_id: 999999 }, '{}'], ['page_versions', 'missing_parent', { compiled_truth: 'Bob. Keeps the spare key under the blue pot. Likes tea.', page_id: 999999 }, '{default}'],
      ['takes', 'missing_parent', { claim: 'Keeps the spare key under the blue pot', page_id: 999998 }, '{other}'],
    ] as const) await rows('INSERT INTO gbrain_repair.set_aside (table_name, why, row_data, source_ids) VALUES ($1, $2, $3::text::jsonb, $4::text::text[])', [table, why, JSON.stringify(kept), source]);
    await purgeFact(Number(older.id));
    expect(await rows("SELECT table_name, source_ids, row_data->>'compiled_truth' AS text FROM gbrain_repair.set_aside WHERE row_data ? 'page_id' ORDER BY 1")).toEqual([
      { table_name: 'page_versions', source_ids: ['default'], text: 'Bob. [purged]. Likes tea.' }, { table_name: 'takes', source_ids: ['other'], text: null }]);
    await rows("DELETE FROM gbrain_repair.set_aside WHERE source_ids = '{other}'");
    expect(await holding('spare key')).toEqual([]);
  }, 60_000);

  test('a page purged before or after the repair takes along the entry that had been taken out of it', async () => {
    for (const repairFirst of [true, false]) {
      const slug = repairFirst ? 'notes/widget' : 'notes/gadget', first = entry('02', repairFirst ? 'Kickoff' : 'Opening');
      await save(slug, note(first));
      await swap(engine, 'timeline_entries');
      await save(slug, note(first, entry('03', 'Alarm code 4711 agreed')));
      await save(slug, note(first));
      if (repairFirst) {
        expect((await repairTableRules(engine, 'timeline_entries')).set_aside).toEqual({ taken_out_of_page: 1 });
        expect(await rows('SELECT source_ids FROM gbrain_repair.set_aside')).toEqual([{ source_ids: ['default'] }]);
      }
      await purgePage(slug);
      expect(await holding('Alarm code 4711')).toEqual([]);
      await repairTableRules(engine, 'timeline_entries');
    }
  }, 60_000);

  test('a new number never meets one another table still names, and a version without a time does not look old', async () => {
    await save('notes/a', note(entry('02', 'Kickoff')));
    await rows('CREATE TABLE remembered (fact_id bigint, version_id integer)');
    try {
      await rows('INSERT INTO remembered VALUES (7500000, 6500000)');
      await swap(engine, 'facts');
      await swap(engine, 'page_versions');
      await rows("INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter) SELECT id, 'x', '', '{}' FROM pages WHERE slug = 'notes/a'");
      for (const table of ['facts', 'page_versions']) expect((await repairTableRules(engine, table)).status).toBe('repaired');
      const [fact] = await rows<{ id: string }>("SELECT nextval(pg_get_serial_sequence('facts', 'id')) AS id");
      expect(Number(fact!.id)).toBeGreaterThan(7_500_000);
      const [version] = await rows<{ id: number; fresh: boolean }>("SELECT id, snapshot_at > now() - interval '1 hour' AS fresh FROM page_versions ORDER BY id DESC LIMIT 1");
      expect(version).toMatchObject({ fresh: true });
      expect(version!.id).toBeGreaterThan(6_500_000);
    } finally { await rows('DROP TABLE remembered'); }
  }, 60_000);

  test('a write prepared before the repair is prepared again, so the bullet it drops does not come back', async () => {
    await damagedTimeline();
    const prior = (await engine.readPageSnapshot('notes/widget', { sourceId: 'default' }))!;
    const apply = await prepareCanonicalProjections(engine, parseMarkdown(note(entry('02', 'Kickoff')), 'notes/widget'), 'notes/widget', 'default', prior, 'editing');
    await repairTableRules(engine, 'timeline_entries');
    await expect(engine.transaction(tx => apply(tx, prior.page.id))).rejects.toMatchObject({ code: '40001' });
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Price agreed', 'Launch moved']);
  }, 30_000);

  test('a save without a revision that leaves the timeline out keeps its bullets, before and after the repair', async () => {
    await damagedTimeline();
    const overwrite = async (text: string) => outcomeOf(await submitPageMutation(ctxFor(engine), { operation: 'put_page', params: { slug: 'notes/widget', content: `---\ntitle: Widget plan\ntype: note\n---\n\n${text}\n`, force: true } }) as Record<string, any>);
    const bullets = () => Promise.all(['Kickoff', 'Price agreed', 'Launch moved'].map(what => textOf('notes/widget').then(text => text.split(`meeting — ${what}`).length - 1)));
    const first = await overwrite('The plan changed.');
    expect(first.timeline_rows_not_changed).toBeUndefined();
    expect(await textOf('notes/widget')).toContain('The plan changed.');
    expect(await bullets()).toEqual([1, 1, 1]);
    await repairTableRules(engine, 'timeline_entries');
    await overwrite('The plan changed again.');
    expect(await bullets()).toEqual([1, 1, 1]);
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Price agreed', 'Launch moved']);
  }, 30_000);

  test('a bullet carried over keeps the detail the text has, not the older one of its row', async () => {
    const detailed = (...details: string[]) => note(entry('02', 'Kickoff'), entry('03', 'Price agreed') + details.map(line => `\n  ${line}`).join(''));
    const overwrite = (text: string) => submitPageMutation(ctxFor(engine), { operation: 'put_page', params: { slug: 'notes/widget', content: `---\ntitle: Widget plan\ntype: note\n---\n\n${text}\n`, force: true } });
    await save('notes/widget', note(entry('02', 'Kickoff')));
    await swap(engine, 'timeline_entries');
    await save('notes/widget', detailed('Old detail.'));
    const edited = outcomeOf(await save('notes/widget', detailed('New detail.')));
    expect(edited.timeline_rows_not_changed).toMatchObject({ changed: 1 });
    await overwrite('The plan changed.');
    expect(await textOf('notes/widget')).toContain('New detail.');
    expect(await textOf('notes/widget')).not.toContain('Old detail.');
    await save('notes/widget', detailed());
    await repairTableRules(engine, 'timeline_entries');
    await overwrite('The plan changed again.');
    expect(await textOf('notes/widget')).toContain('Price agreed');
    expect(await textOf('notes/widget')).not.toMatch(/(Old|New) detail\./);
    expect(await rows("SELECT detail FROM timeline_entries WHERE summary = 'Price agreed'")).toEqual([{ detail: '' }]);
  }, 30_000);

  test('a text rendered before the repair and published after it still has its bullets', async () => {
    await damagedTimeline();
    const prior = (await engine.readPageSnapshot('notes/widget', { sourceId: 'default' }))!;
    const body = parseMarkdown('---\ntitle: Widget plan\ntype: note\n---\n\nThe plan changed.\n', 'notes/widget');
    const rendered = await materializeTimeline(engine, body, 'notes/widget', prior, 'editing', { section: 'omitted', drop: false, preserveOmitted: true });
    await repairTableRules(engine, 'timeline_entries');
    for (const what of ['Kickoff', 'Price agreed', 'Launch moved']) expect(rendered.timeline).toContain(what);
    const apply = await prepareCanonicalProjections(engine, { ...body, timeline: rendered.timeline }, 'notes/widget', 'default', prior, 'editing');
    await engine.transaction(tx => apply(tx, prior.page.id));
    expect(await stored('notes/widget')).toEqual(['Kickoff', 'Price agreed', 'Launch moved']);
  }, 30_000);

  test('orphan-children leaves the rows of a table without its link to table-rules', async () => {
    await damagedTimeline();
    const scope = await resolveRepairScope(engine), all = () => rows('SELECT id, page_id, summary FROM timeline_entries ORDER BY summary');
    const before = await all();
    expect((await childTableOrphansCheck(engine)).message).toContain('table_rules names the 2 column(s)');
    expect((await runRepair(ctxFor(engine), orphanChildrenRepair, scope, { apply: true, explicit: true })).applied).toBe(0);
    expect(await all()).toEqual(before);
    await repairTableRules(engine, 'timeline_entries');
    expect((await childTableOrphansCheck(engine)).message).toBe('All FK-child tables clean (10 tables checked)');
  }, 30_000);

  test('a table it cannot decide about stays exactly as it is', async () => {
    await damagedTimeline();
    const all = () => rows('SELECT * FROM timeline_entries ORDER BY summary, id');
    await rows("UPDATE timeline_entries SET id = 7 WHERE summary IN ('Price agreed', 'Launch moved')");
    const before = await all();
    expect(await repairTableRules(engine, 'timeline_entries')).toMatchObject({ status: 'refused', reason: 'duplicate_ids' });
    expect(await all()).toEqual(before);
    expect(await setAsideRows(engine)).toBe(0);
    await swap(engine, 'pages');
    await rows('ALTER TABLE pages DISABLE TRIGGER USER');
    await rows("INSERT INTO pages (slug, type, title, source_id, frontmatter, knowledge_revision) VALUES ('notes/lost', 'note', 'Lost', 'no-such-source', '{}', gen_random_uuid())");
    await rows('ALTER TABLE pages ENABLE TRIGGER USER');
    expect(await repairTableRules(engine, 'pages')).toMatchObject({ status: 'refused', reason: 'pages_of_missing_sources', detail: '1' });
    expect(await repairTableRules(engine, 'tags')).toMatchObject({ status: 'refused', reason: 'parent_without_key' });
    expect(await rows("SELECT 1 AS n FROM pages WHERE slug = 'notes/lost'")).toEqual([{ n: 1 }]);
  }, 30_000);
});

describe('a brain an older release made', () => {
  for (const version of ['v0.49.0.0', 'v0.59.20.0', 'v0.60.416.0']) test(`${version}: nothing is called lost after the upgrade`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-table-rules-'));
    try {
      const db = await PGlite.create({ dataDir: join(dir, 'brain.pglite'), extensions: { vector, pg_trgm } });
      try { await db.exec(gunzipSync(readFileSync(join(import.meta.dir, 'fixtures', 'older-brains', `${version}.sql.gz`))).toString('utf8')); } finally { await db.close(); }
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: join(dir, 'brain.pglite') });
      try {
        const before = await lostTableRules(engine);
        await engine.initSchema();
        expect({ before, after: await lostTableRules(engine), tried: await engine.getConfig('table_rules.tried_at') }).toEqual({ before: [], after: [], tried: null });
      } finally { await engine.disconnect(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});
