/**
 * 1. Protects: a main table that was copied and swapped by hand lost its key, defaults, NOT NULL and links, and nothing failed:
 *    an entry taken out of its page stayed stored, its page got it back later, rows of deleted pages stayed. Doctor names it, a
 *    save says what it could not match and never writes such an entry into the text, and initSchema or `gbrain repair
 *    table-rules` makes the table whole without losing a row.
 * 2. Fails when: a lost rule goes unnamed, a whole brain (fresh or upgraded from an old release) is called damaged, a row is
 *    lost, a taken-out entry returns to its page, or a refused repair changes anything.
 * 3. Real seams: PGLite and Postgres engines, the real save path, initSchema, the repair runner.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite/vector';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { childTableOrphansCheck } from '../src/commands/doctor/checks/core-health.ts';
import { tableRulesFields } from '../src/commands/doctor/checks/schema-health.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { materializeTimeline, prepareCanonicalProjections } from '../src/core/persistence/canonical-projections.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { orphanChildrenRepair } from '../src/core/repair/orphan-children.ts';
import { tableRulesRepair } from '../src/core/repair/table-rules.ts';
import { lostTableRules, MAIN_TABLES, repairTableRules, setAsideRows } from '../src/core/table-rules.ts';
import { testBackends } from './helpers/test-backends.ts';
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
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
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
