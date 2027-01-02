import { beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { runEngineCopy } from '../../src/commands/engine-copy.ts';
import { countBeside, differencesOf, hashesOf, toSend, type Hashes } from '../../src/core/brain-copy/changes.ts';
import { closeForMove, letThrough, markClosed, openAgain, openIfStill, readAgain, readClosed, type Closed } from '../../src/core/brain-copy/closed.ts';
import { refuseClosedToOwner } from '../../src/core/brain-copy/closed-to-owner.ts';
import { atOneMoment, countAgain, nothingSent, readBrain, survey, type Sent, type Survey } from '../../src/core/brain-copy/read-postgres.ts';
import { COPIED, FATES, KEPT_WITH_PAGE, KEPT_WITH_ROW, LEFT_OUT, NOT_NEEDED, REFUSED } from '../../src/core/brain-copy/tables.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { fillBrain, LONG_NUMBERS_SAID } from './brain-with-everything.ts';
import { changesOfAnyRow } from './change-any-row.ts';

type Line = Record<string, any>;
const column = (model: string, dims: number) => `${model}_${dims}`;

export function brainCopyCases(get: () => BrainEngine): void {
  let ids: Record<string, number>;
  const atOnce = <T>(run: (tx: BrainEngine) => Promise<T>) => get().transaction(tx => withEngineScope(tx, async () => { await atOneMoment(tx); return run(tx); }), { readOnly: true });
  const look = (...leaveOut: string[]) => atOnce(tx => survey(tx, column, leaveOut));
  const read = (limitedAsPrivate = false) => atOnce(async tx => {
    const seen: Survey = await survey(tx, column, [], limitedAsPrivate);
    const sent: Sent = nothingSent();
    const lines: Line[] = [];
    for await (const line of readBrain(tx, seen, 0, sent)) lines.push(JSON.parse(line) as Line);
    return { seen, sent, lines, counted: await countAgain(tx), page: (slug: string) => lines.find(l => l.page && (l.page.id === ids[slug]))!.page as Line };
  });
  beforeAll(async () => { ids = await fillBrain(get()); }, 120_000);

  test('every table is in exactly one list', async () => {
    const tables = (await get().executeRaw<{ t: string }>("SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition")).map(r => r.t);
    const listed = [...COPIED, ...Object.keys(KEPT_WITH_PAGE), ...KEPT_WITH_ROW, ...Object.values(LEFT_OUT).flatMap(l => l.tables), ...Object.keys(REFUSED), ...NOT_NEEDED];
    expect(tables.filter(t => !FATES.has(t))).toEqual([]);
    expect(listed.filter((t, i) => listed.indexOf(t) !== i)).toEqual([]);
  });

  test('no row is lost: each is copied, or kept as it is', async () => {
    const { lines, counted, sent, seen } = await read();
    const found: Record<string, number> = {};
    const add = (table: string, rows: number) => { found[table] = (found[table] ?? 0) + rows; };
    for (const line of lines) {
      const row = line.page?.page ?? line.fact?.fact ?? line.source ?? line.member;
      for (const [table, rows] of Object.entries((row?.kept.rows ?? {}) as Record<string, string[]>)) add(table, rows.length);
      if (line.page) for (const [table, of] of [['pages', [0]], ['page_versions', 'versions'], ['links', 'links'], ['timeline_entries', 'entries'], ['takes', 'takes']] as const) add(table, typeof of === 'string' ? line.page[of].length : 1);
      if (line.fact) add('facts', 1);
      if (line.source) add('sources', 1);
      if (line.member) add('access_members', 1);
    }
    for (const [table, rows] of seen.rows) if (FATES.get(table) === 'kept' || found[table]) expect({ table, rows: found[table] }).toEqual({ table, rows });
    expect(lines.flatMap(l => l.page?.chunks ?? []).length).toBe(counted.chunks!);
    expect(lines.filter(l => l.purged)).toEqual([{ purged: { source: 'default', content_hash: 'aa11' } }]);
    expect(lines.filter(l => l.withdrawn).map(l => l.withdrawn.fingerprint)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), 'bb22', 'cc33']);
    expect(lines.at(-1)).toEqual({ end: {} });
    // Whole, not only the hash.
    expect(JSON.stringify(lines.filter(l => l.source))).toContain('notes/purged');
    expect(sent.zero_embeddings).toBe(1);
    // Each page is as old as it is in Postgres.
    for (const { page } of lines.filter(l => l.page)) {
      const row = JSON.parse(page.page.kept.postgres) as Line;
      expect([page.page.created_at, page.page.updated_at]).toEqual([row.created_at, row.updated_at].map(t => new Date(t).toISOString()));
    }
    // No number is rounded on the way.
    const exact = lines.find(l => l.page?.id === ids['notes/exact'])!.page as Line;
    expect(exact.page.frontmatter).toContain('12345678901234567890');
    expect([exact.page.frontmatter, exact.versions[0][2].frontmatter].map(f => JSON.parse(f) as Line)).toEqual([LONG_NUMBERS_SAID, LONG_NUMBERS_SAID]);
    expect(parseMarkdown(exact.file as string).frontmatter).toMatchObject(LONG_NUMBERS_SAID);
    for (const row of [exact.page, exact.versions[0][2]]) expect(row.kept.postgres).toContain('"id": 1234567890123456789, "of": [{"deep": -9223372036854775807}');
    expect(JSON.stringify(lines)).toContain('\\"big\\": 12345678901234567890');
  });

  test('what a row was made from is found by the row\'s key, and kept beside its source once the row is gone', async () => {
    const page = ids['notes/plan'] ?? Object.values(ids)[0]!;
    const odd = [String(page), `0${page}`, `${page} `, `+${page}`, `${page}.0`, '', 'abc', '-5', '0', '2147483648', '9999999999', '99999999999', '999999999999999999', '9223372036854775807', '9223372036854775808', '1e3', '１２', `${page}\n`];
    await get().executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) SELECT t, i, 'odd', 'x' FROM unnest($1::text[]) t, unnest($2::text[]) i`, [['pages', 'facts', 'no_table'], odd]);
    try {
      const asked: string[] = [];
      const lines = await atOnce(async tx => {
        const seen = await survey(tx, column, []);
        const watched = new Proxy(tx, { get: (of, name) => { const v = Reflect.get(of, name, of) as unknown; return typeof v !== 'function' ? v : name !== 'executeRaw' ? v.bind(of) : (sql: string, args?: unknown[]) => { if (/FROM (derivation_inputs|needs_rederive|owner_only_marks) t\s+WHERE NOT/.test(sql)) asked.push(sql); return of.executeRaw(sql, args); }; } });
        const all: Line[] = [];
        for await (const line of readBrain(watched, seen, 0, nothingSent())) all.push(JSON.parse(line) as Line);
        return all;
      });
      const kept = (l: Line) => (((l.page?.page ?? l.fact?.fact ?? l.source)?.kept.rows?.derivation_inputs ?? []) as string[]).map(r => JSON.parse(r) as Line).filter(r => r.input_table === 'odd');
      const beside = lines.filter(l => l.source).flatMap(kept), with_row = lines.filter(l => l.page || l.fact).flatMap(kept);
      const facts = new Set((await get().executeRaw<{ id: string }>('SELECT id::text AS id FROM facts')).map(f => f.id));
      const has = (r: Line) => (r.derived_table === 'pages' && r.derived_id === String(page)) || (r.derived_table === 'facts' && facts.has(r.derived_id));
      expect(beside.length + with_row.length).toBe(3 * odd.length);
      expect(beside.filter(has)).toEqual([]);
      expect(with_row.filter(r => !has(r))).toEqual([]);
      // Compared as text, no index helps, and Postgres goes through every page of the brain for each of these rows.
      expect(asked.length).toBeGreaterThan(0);
      for (const sql of asked) {
        const plan = (await get().executeRaw<Line>(`EXPLAIN (VERBOSE) ${sql}`)).map(r => String(r['QUERY PLAN'])).join('\n');
        expect(plan).toMatch(/\br(_\d+)?\.id\b/);
        expect(plan).not.toMatch(/\br(_\d+)?\.id\)::text/);
      }
    } finally {
      await get().executeRaw("DELETE FROM derivation_inputs WHERE input_table = 'odd'");
    }
  });

  test('what only the owner may read is marked, and an open page has no private word in it', async () => {
    const { page, lines, sent } = await read();
    for (const slug of ['meetings/secret', 'notes/labelled', 'ledger/notes/plan']) expect({ slug, private: page(slug).private, open: page(slug).open }).toEqual({ slug, private: true, open: false });
    for (const slug of ['hers/notes/plan', 'alone/notes/plan', 'old/notes/plan', 'work/notes/salary', 'till/notes/till', 'notes/deleted']) expect({ slug, open: page(slug).open }).toEqual({ slug, open: false });
    // Whoever a source is shared with reads what is open in it.
    for (const slug of ['work/notes/plan', 'desk/notes/plan', 'shelf/notes/fenced', 'bench/notes/plan']) expect({ slug, open: page(slug).open }).toEqual({ slug, open: true });
    expect(page('shelf/notes/fenced').file).not.toContain('quietly');
    // Search in Postgres shows these passages without that row, or not at all. The owner keeps both as they are.
    for (const [slug, shown] of [['people/held', 'Zed works at Acme'], ['notes/older', undefined]] as const) {
      const [passage] = page(slug).chunks as Line[];
      expect(JSON.stringify([passage!.text, page(slug).body.open])).not.toContain('quietly');
      if (shown) expect(passage!.text).toContain(shown); else expect(passage!.text).toBeUndefined();
      expect(passage!.kept.rows.chunk_text[0]).toContain('quietly');
    }
    expect(page('notes/older').vectors).toEqual({});
    expect(sent.hidden_passages).toBe(4);
    const alice = page('people/alice-example');
    expect(alice.open).toBe(true);
    expect(alice.body.truth).toContain('leave quietly');
    expect(alice.body.open[0]).toContain('Alice works at Acme');
    expect(alice.body.open[0]).not.toContain('leave quietly');
    expect(alice.versions.map((v: Line) => v[1])).toEqual([false, true, false]);
    expect(alice.versions[2][2].open[0]).not.toContain('leave quietly');
    // It says why the text changed into one that is private.
    expect([alice.versions[0][2].reason, JSON.parse(alice.versions[0][2].kept.postgres).change_reason]).toEqual([undefined, 'moved']);
    // Only the owner gets `kept`; everything else here is for whoever reads the page.
    const shown = JSON.stringify([alice.links, alice.entries].map(rows => rows.map(([, r]: [number, Line]) => ({ ...r, kept: null }))));
    expect(shown).not.toContain('quietly');
    expect(shown).not.toContain('lighthouse');
    expect(alice.page.kept.rows.timeline_entries[0]).toContain('lighthouse');
    expect(alice.page.other_names).toEqual([{ slug: 'ally', moved: false }, { slug: 'people/ally', moved: false }, { slug: 'people/a', moved: true }, { slug: 'people/b', moved: true }]);
    const facts = lines.filter(l => l.fact).map(l => l.fact);
    expect(facts.map((f: Line) => [f.fact.text, f.fact.visibility])).toEqual([['Alice works at Acme', 'world'], ['Alice wants to leave quietly', 'private'], ['Acme owns the lighthouse', 'private'], ['The meeting was at noon', 'private'], ['Alice works at Widget', 'world'], ['Zed works at Acme', 'world'], ['Zed wants to leave quietly', 'private'], ['Somebody sails', 'world'], ['Somebody owns a zeppelin', 'private'], ['Somebody owned a kite', 'private'], ['Somebody sank', 'private'], ['Somebody swam', 'world'], ['Somebody mailed a harpoon', 'private'], ['It is cut\u2028in\u2029three', 'world']]);
    expect(facts[0].fact.superseded_by).toBe(facts[4].id);
    expect(facts[0].id).toBeGreaterThan(Math.max(...Object.values(ids)));
    expect([facts[0].fact.valid_from, facts[0].fact.valid_until]).toEqual(['2026-01-01', '2026-05-01T10:30:00.000Z']);
    const source = (id: string) => { const { kept: _, ...rest } = lines.find(l => l.source?.id === id)!.source as Line; return rest; };
    expect(['hers', 'ledger', 'alone', 'work', 'old', 'desk', 'till'].map(source)).toEqual([{ id: 'hers', owner_only: true }, { id: 'ledger', owner_only: true, all_private: true }, { id: 'alone', owner_only: true }, { id: 'work', readers: ['bob'] }, { id: 'old', owner_only: true, archived: true }, { id: 'desk', readers: ['bob'] }, { id: 'till', readers: ['owner'] }]);
  });

  test('what Postgres shows nobody else isn\'t open in the copy: a page to be made again, passages of an older text, somebody\'s own take', async () => {
    const { page, sent } = await read();
    const remade = page('notes/remade');
    expect([remade.private, remade.open]).toEqual([true, false]);
    expect(JSON.parse(remade.page.kept.rows.needs_rederive[0])).toMatchObject({ derived_table: 'pages', reason: 'input_purged' });
    const [older] = page('notes/changed').chunks as Line[];
    expect(older!.text).toBeUndefined();
    expect(older!.kept.rows.chunk_text).toEqual(['There was an orchard here.']);
    const alice = page('people/alice-example');
    expect(alice.takes.map((t: [number, Line]) => t[1].holder)).toEqual(['world']);
    expect(alice.page.kept.rows.takes[0]).toContain('Alice will go');
    expect(sent.hidden_takes).toBe(2);
  });

  test('a page that nobody else reads has each row only the owner would see marked so, and the others not', async () => {
    const id = ids['people/alice-example'];
    const [{ was }] = await get().executeRaw<{ was: string }>('SELECT frontmatter::text AS was FROM pages WHERE id = $1', [id]) as [{ was: string }];
    await get().executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility": "private"}'::jsonb WHERE id = $1`, [id]);
    try {
      const alice = (await read()).page('people/alice-example');
      expect(alice.open).toBe(false);
      const marked = (rows: Array<[number, Line]>, say: (r: Line) => unknown) => rows.map(([, r]) => [say(r), r.kept.private === true]);
      expect(marked(alice.takes, t => t.holder)).toEqual([['world', false], ['bob', true]]);
      expect(marked(alice.entries, t => t.summary)).toEqual([['Met Alice.', false], ['Whispered about the lighthouse.', true]]);
      expect(marked(alice.links, l => l.context)).toEqual([['Alice works at Acme.', false], ['Alice wants to leave quietly', true], ['Nobody may know', false]]);
    } finally {
      await get().executeRaw('UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1', [id, was]);
    }
  });

  test('a link that only a private row states is kept beside its open page, and marked on a page that nobody else reads', async () => {
    const id = ids['people/alice-example'], context = 'Alice works at Acme.';
    const contexts = (page: Line) => page.links.map(([, l]: [number, Line]) => l.context);
    expect(contexts((await read()).page('people/alice-example'))).toContain(context);
    const [{ was }] = await get().executeRaw<{ was: string }>('SELECT frontmatter::text AS was FROM pages WHERE id = $1', [id]) as [{ was: string }];
    await get().executeRaw("UPDATE links SET origin_field = 'private_fact' WHERE from_page_id = $1 AND context = $2", [id, context]);
    try {
      const { page, sent } = await read();
      expect(contexts(page('people/alice-example'))).not.toContain(context);
      expect(page('people/alice-example').page.kept.rows.links.map((row: string) => JSON.parse(row).context)).toEqual([context]);
      expect(sent.hidden_links).toBe(1);
      await get().executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility": "private"}'::jsonb WHERE id = $1`, [id]);
      const alone = (await read()).page('people/alice-example').links.find(([, l]: [number, Line]) => l.context === context);
      expect(alone[1].kept.private).toBe(true);
    } finally {
      await get().executeRaw('UPDATE links SET origin_field = NULL WHERE from_page_id = $1 AND context = $2', [id, context]);
      await get().executeRaw('UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1', [id, was]);
    }
  });

  test('a row that begins with a number too long for a fact stops nothing, and a held facts row stays held beside it', async () => {
    const [id, stock] = [ids['people/held'], '\n| 2147483648 | Pencil |\n| 1234567890128 | Rubber |\n'];
    await get().executeRaw('UPDATE content_chunks SET chunk_text = chunk_text || $2 WHERE page_id = $1', [id, stock]);
    try {
      const [{ text }] = (await read()).page('people/held').chunks as [Line];
      expect(text).toContain(stock.trim());
      expect(text).toContain('Zed works at Acme');
      expect(text).not.toContain('leave quietly');
    } finally {
      await get().executeRaw('UPDATE content_chunks SET chunk_text = replace(chunk_text, $2, $3) WHERE page_id = $1', [id, stock, '']);
    }
  });

  test('what Postgres shows nobody, not even the owner, is kept where no search in the copy finds it', async () => {
    const { page, lines, sent } = await read();
    for (const slug of ['notes/remade', 'notes/outside']) {
      expect({ slug, open: page(slug).open, deleted: Boolean(page(slug).page.deleted_at), really: JSON.parse(page(slug).page.kept.postgres).deleted_at }).toEqual({ slug, open: false, deleted: true, really: null });
    }
    const [passage] = page('notes/diary').chunks as Line[];
    expect([passage!.text, passage!.kept.rows.chunk_text]).toEqual([undefined, ['A word taken out: sextant.']]);
    expect(page('notes/diary').vectors).toEqual({});
    // The copy shows a fact with the one that took its place, so neither names the other.
    const facts = lines.filter(l => /zeppelin|swam/.test(l.fact?.fact.text)).map(l => l.fact.fact as Line);
    expect(facts.map(f => [f.superseded_by, JSON.parse(f.kept.postgres).superseded_by > 0])).toEqual([[undefined, true], [undefined, true]]);
    expect([sent.hidden_pages, sent.hidden_facts]).toEqual([2, 4]);
  });

  test('a version whose timeline was never recorded says so', async () => {
    const versions = (await read()).page('people/alice-example').versions.map((v: [number, boolean, Line]) => JSON.parse(v[2].kept.postgres) as Line);
    expect(versions.map((v: Line) => 'timeline' in v ? v.timeline : 'recorded')).toEqual([null, 'recorded', 'recorded']);
  });

  test('a page stored in pieces comes back whole, and only with its newest pieces', async () => {
    const long = (await read()).page('notes/long');
    expect(long.body).toEqual({ truth: '# Long\n\nThe first half.\nThe second half, with an ü.\n', timeline: '- 2026-02-01 | It was long.\n' });
    expect(long.chunks.map((c: Line) => c.text)).toEqual(['The first half.']);
    expect(long.versions[0][2].truth).toBe(long.body.truth);
  });

  test('refuses what the copy can\'t hold, by name, until its owner leaves it out', async () => {
    await get().executeRaw("INSERT INTO tasks (owner_id, task_id, title) VALUES ('alice', 't1', 'Call Bob')");
    await get().executeRaw("INSERT INTO take_purges (source_id, claim_hash) VALUES ('default', 'dd44')");
    const [was] = await get().executeRaw<{ model: string }>('SELECT model FROM content_chunks LIMIT 1');
    await get().executeRaw("UPDATE content_chunks SET model = 'other:model-9' WHERE id = (SELECT min(id) FROM content_chunks)");
    try {
      await expect(look()).rejects.toThrow(/tasks \(1 rows\)/);
      await expect(look('tasks', 'other-embeddings')).rejects.toThrow(/purged-takes \(1 rows\)/);
      await expect(look('tasks', 'purged-takes')).rejects.toThrow(/other-embeddings \(1 rows\)/);
      await expect(look('everything')).rejects.toThrow(/no kind everything/);
      expect((await look('tasks', 'purged-takes', 'other-embeddings')).leftOut.map(l => l.kind).sort()).toEqual(['other-embeddings', 'purged-takes', 'tasks']);
    } finally {
      await get().executeRaw('DELETE FROM tasks');
      await get().executeRaw('DELETE FROM take_purges');
      await get().executeRaw('UPDATE content_chunks SET model = $1', [was!.model]);
    }
  });

  test('names the search settings that its owner has to set again, with what Postgres makes of them', async () => {
    const given = { 'search.mode': 'tokenmax', 'search.reranker.enabled': 'on', 'search.reranker.model': 'voyage:rerank-2.5' };
    try {
      for (const [key, value] of Object.entries(given)) await get().setConfig(key, value);
      // Postgres reads `on` as no.
      expect((await look()).searchSettings).toEqual({ ...given, 'search.reranker.enabled': 'false' });
    } finally {
      for (const key of Object.keys(given)) await get().unsetConfig(key);
    }
  });

  test('embeddings nobody can say the model of aren\'t left behind without a word', async () => {
    await expect(get().transaction(async tx => {
      await tx.executeRaw("DELETE FROM config WHERE key = 'embedding_model'");
      await tx.executeRaw("UPDATE content_chunks SET model = ''");
      await withEngineScope(tx, () => survey(tx, column, []));
    })).rejects.toThrow(/other-embeddings \([1-9][0-9]* rows\)/);
  });

  test('never copies a brain with pages that only some people may read, or with a table it doesn\'t know', async () => {
    const all = Object.keys(LEFT_OUT);
    await get().executeRaw("UPDATE pages SET frontmatter = '{\"readable_by\": [\"member:bob\"]}' WHERE id = $1", [ids['companies/acme-example']]);
    await expect(look(...all)).rejects.toThrow(/1 pages that name who may read them/);
    await get().executeRaw("UPDATE pages SET frontmatter = '{}' WHERE id = $1", [ids['companies/acme-example']]);
    await get().executeRaw('CREATE TABLE something_new (id int)');
    await get().executeRaw('INSERT INTO something_new VALUES (1)');
    await expect(look(...all)).rejects.toThrow(/something_new \(1 rows\): this version doesn't know/);
    await get().executeRaw('DROP TABLE something_new');
    await look();
  });

  test('leaves tables that gbrain didn\'t make where they are, once somebody says so', async () => {
    for (const table of ['tweets', 'My "own" table']) {
      const name = `"${table.replaceAll('"', '""')}"`;
      await get().executeRaw(`CREATE TABLE ${name} (id int)`);
      await get().executeRaw(`INSERT INTO ${name} VALUES (1), (2)`);
    }
    try {
      const kinds = Object.keys(LEFT_OUT);
      const refusal = await look(...kinds).then(() => '', e => `${e.message} ${e.suggestion}`);
      for (const part of ['tweets (2 rows): this version', 'My "own" table (2 rows): this version', `--leave-out ${kinds.join(',')},other-tables.`]) expect(refusal).toContain(part);
      expect(refusal).not.toContain('other-tables (4 rows)');
      const seen = await look(...kinds, 'other-tables');
      expect(seen.leftOut.find(l => l.kind === 'other-tables')).toEqual({ kind: 'other-tables', what: 'tables that gbrain didn\'t make: My "own" table, tweets', rows: 4 });
      expect(Object.keys(seen.from.rows as object)).not.toContain('tweets');
    } finally {
      await get().executeRaw('DROP TABLE IF EXISTS tweets, "My ""own"" table"');
    }
  });

  test('names another program\'s table that gbrain may not read, and never counts it', async () => {
    const run = (sql: string) => get().executeRaw(sql);
    const role = `copy_case_${crypto.randomUUID().slice(0, 8)}`;
    await run(`CREATE ROLE ${role} BYPASSRLS`);
    try {
      for (const what of ['TABLES', 'SEQUENCES']) await run(`GRANT ALL ON ALL ${what} IN SCHEMA public TO ${role}`);
      await run('CREATE TABLE tweets (id int)');
      const kinds = Object.keys(LEFT_OUT);
      const lookAs = (...leaveOut: string[]) => atOnce(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return survey(tx, column, leaveOut); });
      await expect(lookAs(...kinds)).rejects.toThrow(/tweets: gbrain may not read this table/);
      expect((await lookAs(...kinds, 'other-tables')).leftOut.find(l => l.kind === 'other-tables')).toEqual({ kind: 'other-tables', what: 'tables that gbrain didn\'t make: tweets (not counted, because gbrain may not read it)', rows: 0 });
    } finally {
      await run('DROP TABLE IF EXISTS tweets');
      await run(`DROP OWNED BY ${role}`);
      await run(`DROP ROLE ${role}`);
    }
  });

  test('what the retired shadow mode left counts as gbrain\'s own', async () => {
    const own = ['engine_shadow_capture_gaps', 'engine_shadow_capture_state', 'engine_shadow_row_images'];
    try {
      for (const table of own) await get().executeRaw(`CREATE TABLE ${table} AS SELECT 1 AS id`);
      const seen = await look(...Object.keys(LEFT_OUT));
      expect(own.map(table => seen.notNeeded.find(t => t.table === table)?.rows)).toEqual([1, 1, 1]);
    } finally {
      await get().executeRaw(`DROP TABLE IF EXISTS ${own.join(', ')}`);
    }
  });

  test('what is limited to certain readers is for the owner alone in the copy, and only if he says so', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: number }>(sql, params);
    const page = async (slug: string, type: string, text: string, fields: object) => {
      const [{ id }] = await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, chunker_version) VALUES ('desk', $1, $2, $1, $3, '', $4::text::jsonb, 4) RETURNING id`, [slug, type, text, JSON.stringify(fields)]) as [{ id: number }];
      await run("INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, $2, 'compiled_truth')", [id, text]);
      return Number(id);
    };
    await run("INSERT INTO access_policy_state (source_id) VALUES ('desk')");
    await run("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('desk', 'board', 'board/', ARRAY['member:bob'], 1)");
    await run("UPDATE access_members SET labelled_only = true WHERE id = 'bob'");
    const under = await page('board/minutes', 'note', 'The board sells the zeppelin.', {});
    const named = await page('notes/for-bob', 'note', 'Bob inherits the zeppelin.', { readable_by: ['member:bob'] });
    const limited = [under, named, await page('atoms/a', 'atom', 'An atom of the zeppelin.', { source_slug: 'board/minutes' }),
      await page('notes/told', 'note', 'Retold: the zeppelin.', { derived_from: ['notes/for-bob'] }), await page('events/e', 'event', 'The zeppelin was sold.', { captured_via: 'life-chronicle:1', event: { depth: 'board/minutes' } })];
    const open = await page('notes/open', 'note', 'Anybody at the desk reads this.', {});
    await run("INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id) VALUES ($1, '2026-01-02', 'test', 'Zeppelin meeting.', '', $2)", [open, under]);
    await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id) VALUES ($1, $2, 'met', 'over a zeppelin', 'markdown', $3)", [open, under, named]);
    await run("INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type) VALUES ($1, 'Once about the zeppelin.', '', '{\"readable_by\": [\"member:bob\"]}', 'Open', 'note')", [open]);
    for (const [on, about] of [['board/minutes', 'notes/open'], ['notes/open', 'board/minutes']]) await run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug) VALUES ('desk', $2, 'It has a zeppelin', 'fact', 'world', 'test', $1)", [on, about]);
    try {
      await run("INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ('desk', 'soon/', 'pending')");
      const refusal = await look().then(() => '', e => `${e.message} ${e.suggestion}`);
      for (const part of ['access_rules (1 rows)', '2 pages that name who may read them', '1 members who may read only pages that name them', '--limited-as-private']) expect(refusal).toContain(part);
      await expect(atOnce(tx => survey(tx, column, [], true))).rejects.toThrow(/access_pending_coverage/);
      await run('DELETE FROM access_pending_coverage');

      const { lines, seen } = await read(true);
      expect(seen.from.limited_as_private).toBe(true);
      const sent = (id: number) => lines.find(l => l.page?.id === id)!.page as Line;
      expect(limited.map(id => [sent(id).private, sent(id).open])).toEqual(limited.map(() => [true, false]));
      for (const id of limited) expect(sent(id).file).toContain('visibility: private');
      expect([sent(open).private, sent(open).open]).toEqual([false, true]);
      // On the page that others read nothing says it, but in what only the owner gets, or marked as private.
      const withoutKept = (key: string, value: unknown) => (key === 'kept' ? undefined : value);
      expect(JSON.stringify({ ...sent(open), versions: sent(open).versions.filter((v: [number, boolean]) => !v[1]) }, withoutKept).toLowerCase()).not.toContain('zeppelin');
      expect(sent(open).page.kept.rows.timeline_entries[0]).toContain('Zeppelin');
      expect(lines.filter(l => l.fact?.fact.text === 'It has a zeppelin').map(l => [l.fact.open, l.fact.fact.visibility])).toEqual([[false, 'private'], [false, 'private']]);
      expect(lines.filter(l => l.member).map(l => [l.member.id, l.member.disabled === true])).toEqual([['alice', false], ['bob', true], ['charlie-example', true], ['owner', false]]);
      expect(lines.find(l => l.source?.id === 'desk')!.source.kept.rows.access_rules).toEqual([expect.stringContaining('"prefix": "board/"')]);
    } finally {
      await run('DELETE FROM access_pending_coverage');
      await run("DELETE FROM facts WHERE source_id = 'desk' AND fact = 'It has a zeppelin'");
      await run('DELETE FROM pages WHERE id = ANY($1::int[])', [[...limited, open]]);
      await run("DELETE FROM access_policy_state WHERE source_id = 'desk'");
      await run("UPDATE access_members SET labelled_only = false WHERE id = 'bob'");
    }
  });

  test('stays where it is while its owner isn\'t among the readers of something in it, with or without the flag, and says what he can do', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: number }>(sql, params);
    const page = async (slug: string, fields: object = {}, type = 'note', deleted = false) => Number((await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, chunker_version, deleted_at)
      VALUES ('desk', $1, $2, $1, 'It is about a kite.', '', $3::text::jsonb, 4, CASE WHEN $4 THEN now() END) RETURNING id`, [slug, type, JSON.stringify(fields), deleted]))[0]!.id);
    const fact = (on: string) => run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug) VALUES ('desk', 'kites/open', 'A kite flies', 'fact', 'world', 'test', $1)", [on]);
    const rule = (...readers: string[]) => run("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('desk', 'kites', 'kites/ruled/', $1::text[], 1) ON CONFLICT (source_id, rule_id) DO UPDATE SET readable_by = excluded.readable_by, revision = access_rules.revision + 1", [readers]);
    const closed = () => atOnce(tx => refuseClosedToOwner(tx, ['source-limits'])).then(() => [], e => (e as { closed_to_owner: string[] }).closed_to_owner.map(n => n.replace('desk/', '')));
    const readBy = (id: number, ...readers: string[]) => run("UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('readable_by', $2::text::jsonb) WHERE id = $1", [id, JSON.stringify(readers)]);
    try {
      expect(await closed()).toEqual([]);
      await run("INSERT INTO access_policy_state (source_id) VALUES ('desk')");
      const bobs = await page('kites/bobs', { visibility: 'private', readable_by: ['member:bob'] });
      await page('kites/hers', { readable_by: ['member:alice'] });
      await page('kites/open');
      await page('kites/told', { derived_from: ['kites/bobs'] });
      expect(await closed()).toEqual(['kites/bobs', 'kites/told']);
      for (const command of ['copy', 'compare'] as const) for (const flag of [[], ['--limited-as-private']]) {
        const out: string[] = [], open = async () => Object.create(get(), { disconnect: { value: async () => undefined } }) as BrainEngine;
        expect(await runEngineCopy(command, ['--to', '/nowhere/kites', '--json', ...flag], { open, bin: '/nowhere/gbrain-engine', out: l => out.push(l), err: () => undefined })).toBe(1);
        const { closed_to_owner, error } = JSON.parse(out.join('\n')) as Line;
        expect(closed_to_owner).toEqual(['desk/kites/bobs', 'desk/kites/told']);
        for (const part of ['2 pages: desk/kites/bobs, desk/kites/told', '--readers <its readers>,alice', 'gbrain access rule add', 'gbrain access owner reads-restricted on']) expect(JSON.stringify(error)).toContain(part);
      }
      // What was made from a page follows it, and a group with the owner in it names him too.
      await readBy(bobs, 'member:bob', 'member:alice');
      expect(await closed()).toEqual([]);
      await readBy(bobs, 'group:team');
      expect(await closed()).toEqual(['kites/bobs', 'kites/told']);
      await run("INSERT INTO access_group_members (group_id, member_id) VALUES ('team', 'alice')");
      expect(await closed()).toEqual([]);
      await run("DELETE FROM access_group_members WHERE member_id = 'alice'");
      await readBy(bobs, 'member:alice');

      await rule('member:bob');
      await page('kites/ruled/one');
      await page('kites/atom', { source_slug: 'kites/ruled/one' }, 'atom');
      await fact('kites/ruled/one');
      // The page of this one is gone, and its folder still has its rule.
      await fact('kites/ruled/gone');
      expect(await closed()).toEqual(['kites/ruled/one', 'kites/atom', 'kites/ruled/gone']);
      await run("UPDATE facts SET expired_at = now() WHERE source_markdown_slug = 'kites/ruled/gone'");
      expect(await closed()).toEqual(['kites/ruled/one', 'kites/atom']);
      await rule('member:bob', 'member:alice');
      expect(await closed()).toEqual([]);

      const gone = await page('kites/gone', { readable_by: [] }, 'note', true);
      const own = await page('memory/members/bob', { readable_by: ['member:bob'] });
      await expect(atOnce(tx => refuseClosedToOwner(tx, ['source-limits']))).rejects.toMatchObject({ message: expect.stringContaining('desk/kites/gone (deleted)'), suggestion: expect.stringContaining("another member's own memory") });
      await run("INSERT INTO config (key, value) VALUES ('access.owner_reads_restricted', '1') ON CONFLICT (key) DO UPDATE SET value = '1'");
      expect(await closed()).toEqual(['memory/members/bob']);
      await run("DELETE FROM config WHERE key = 'access.owner_reads_restricted'");
      await run('DELETE FROM pages WHERE id = $1', [own]);
      // Without an owner nobody gets a private page by his name.
      await run("UPDATE config SET value = '' WHERE key = 'access.owner_member'");
      expect(await closed()).toEqual([]);
      await run("UPDATE config SET value = 'alice' WHERE key = 'access.owner_member'");
      expect(await closed()).toEqual(['kites/gone']);
      await run('DELETE FROM pages WHERE id = $1', [gone]);
    } finally {
      await run("UPDATE config SET value = 'alice' WHERE key = 'access.owner_member'");
      await run("DELETE FROM config WHERE key = 'access.owner_reads_restricted'");
      await run("DELETE FROM access_group_members WHERE member_id = 'alice'");
      await run("DELETE FROM facts WHERE fact = 'A kite flies'");
      await run("DELETE FROM pages WHERE source_id = 'desk' AND (slug LIKE 'kites/%' OR slug = 'memory/members/bob')");
      await run("DELETE FROM access_rules WHERE rule_id = 'kites'");
      await run("DELETE FROM access_policy_state WHERE source_id = 'desk'");
    }
  });

  test('stays where it is while no agent of its owner reads a source of somebody else, and asks him about each one that reads only some', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: string }>(sql, params);
    const said = (...leaveOut: string[]) => atOnce(tx => refuseClosedToOwner(tx, leaveOut)).then((): Line => ({}), e => ({ closed: e.sources_closed_to_owner, limits: e.source_limits, suggestion: e.suggestion, message: e.message }) as Line);
    const key = async (name: string, member: string, ...sources: string[]) => {
      const { id } = await mintLegacyToken(get(), { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: sources });
      await run('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [id, member]);
      return id;
    };
    const config = (fields: object) => run("UPDATE sources SET config = $1::text::jsonb WHERE id = 'den'", [JSON.stringify(fields)]);
    const overStdio = { agent: 'any agent over stdio with --stdio-member alice', reads: expect.not.arrayContaining(['alone', 'den', 'hers']) };
    try {
      expect(await said()).toMatchObject({ limits: [overStdio], suggestion: expect.stringContaining('--leave-out source-limits.') });
      expect((await said('tasks')).suggestion).toContain('--leave-out tasks,source-limits.');
      expect(await said('source-limits')).toEqual({});
      await run(`INSERT INTO sources (id, name, config) VALUES ('den', 'den', '{"private_to": "bob"}')`);
      // There is nothing in it yet.
      expect(await said('source-limits')).toEqual({});
      await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, chunker_version) VALUES ('den', 'notes/den', 'note', 'Den', 'It is warm.', '', '{}', 4)");
      expect(await said('source-limits')).toMatchObject({ closed: ['den'], message: expect.stringContaining('sources of somebody else: den'), suggestion: expect.stringContaining('gbrain auth rescope') });
      const out: string[] = [], open = async () => Object.create(get(), { disconnect: { value: async () => undefined } }) as BrainEngine;
      expect(await runEngineCopy('copy', ['--to', '/nowhere/den', '--json', '--leave-out', 'source-limits'], { open, bin: '/nowhere/gbrain-engine', out: l => out.push(l), err: () => undefined })).toBe(1);
      expect(JSON.parse(out.join('\n'))).toMatchObject({ closed_to_owner: [], sources_closed_to_owner: ['den'] });
      // A key of Bob's says nothing about the owner's agents, and one of hers does.
      await key('bobs', 'bob', 'den');
      expect((await said('source-limits')).closed).toEqual(['den']);
      const hers = await key('narrow', 'alice', 'work', 'den');
      expect(await said('source-limits')).toEqual({});
      expect(await said()).toMatchObject({ limits: [overStdio, { agent: 'the key narrow', reads: ['den', 'work'] }] });
      await run('UPDATE access_tokens SET revoked_at = now() WHERE id = $1::uuid', [hers]);
      expect((await said('source-limits')).closed).toEqual(['den']);
      await run("UPDATE sources SET archived = true WHERE id = 'den'");
      expect((await said('source-limits')).suggestion).toMatch(/^Archived, so the commands below don't find it: den\. Run gbrain sources restore <id> first/);
      await run("UPDATE sources SET archived = false WHERE id = 'den'");
      expect((await said('source-limits')).suggestion).not.toContain('rchived');

      for (const fields of [{ private_to: 'owner' }, { private_to: 'alice' }, {}]) { await config(fields); expect(await said('source-limits')).toEqual({}); }
      await run("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob', 'den')");
      expect((await said('source-limits')).closed).toEqual(['den']);
      await config({ federated: true });
      expect(await said('source-limits')).toEqual({});
      await config({});
      await run("INSERT INTO access_member_sources (member_id, source_id) VALUES ('alice', 'den')");
      expect(await said('source-limits')).toEqual({});
      await run("DELETE FROM access_member_sources WHERE source_id = 'den'");
      await config({ qm_scope: true });
      expect((await said('source-limits')).closed).toEqual(['den']);
      // A key without a list reads what an agent over stdio reads.
      const { id } = await mintLegacyToken(get(), { name: 'listless', scopes: ['read'], takesHolders: ['world'] });
      await run("UPDATE access_tokens SET member_id = 'alice' WHERE id = $1::uuid", [id]);
      await config({});
      expect((await said()).limits).toEqual([overStdio, { agent: 'the key listless', reads: overStdio.reads }]);
      // With a key for every source, only the agent that has none is left to ask about.
      await config({});
      await key('wide', 'alice', ...(await run('SELECT id FROM sources')).map(x => x.id));
      expect((await said()).limits).toEqual([overStdio, expect.objectContaining({ agent: 'the key listless' })]);
      // An agent over stdio starts in the brain's default source, and a brain with one folder and nothing beside it has no limit to ask about.
      await run("UPDATE sources SET local_path = '/nowhere/den', config = '{\"federated\": false}' WHERE id = 'den'");
      const alone = (...more: string[]) => get().transaction(async tx => {
        for (const sql of ['DELETE FROM access_tokens', ...more]) await tx.executeRaw(sql);
        throw await withEngineScope(tx, () => refuseClosedToOwner(tx, [])).then(() => new Error('nothing to ask'), e => e);
      }).catch(e => e.source_limits ?? e.message);
      expect(await alone("INSERT INTO config (key, value) VALUES ('sources.default', 'den')")).toEqual([{ agent: overStdio.agent, reads: ['den'] }]);
      expect(await alone("DELETE FROM pages WHERE source_id <> 'den'", "DELETE FROM facts WHERE source_id <> 'den'", "UPDATE sources SET archived = true WHERE id NOT IN ('default', 'den')")).toBe('nothing to ask');
    } finally {
      await run("DELETE FROM access_tokens WHERE name IN ('bobs', 'narrow', 'listless', 'wide')");
      await run("DELETE FROM access_member_sources WHERE source_id = 'den'");
      await run("DELETE FROM sources WHERE id = 'den'");
    }
  });

  test('an older version whose list left the owner out stays beside its page, and a way back still reads it', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: number }>(sql, params);
    const [{ id }] = await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, chunker_version) VALUES ('desk', 'kites/open', 'note', 'Kite', 'It flies.', '', '{}', 4) RETURNING id") as [{ id: number }];
    for (const [text, readers, reason] of [['At first.', ['member:alice'], 'because of a storm'], ['Once about a storm.', ['member:bob'], 'again'], ['Then.', ['member:bob', 'member:alice'], 'late']] as const) {
      await run('INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type, change_reason) VALUES ($1, $2, $3, $4::text::jsonb, $2, $5, $6)', [id, text, '', JSON.stringify({ readable_by: readers }), 'note', reason]);
    }
    const sent = (isCopy: boolean) => atOnce(async tx => {
      const closedVersion = await refuseClosedToOwner(tx, ['source-limits']), seen: Survey = { ...await survey(tx, column, [], true), ...(isCopy ? { closedVersion } : {}) }, sent = nothingSent();
      for await (const line of readBrain(tx, seen, 0, sent)) {
        const { page } = JSON.parse(line) as Line;
        if (page?.id === Number(id)) return { page: page as Line, sent, beside: await countBeside(tx, seen, []) };
      }
      throw new Error('it wasn\'t sent');
    });
    try {
      const { page, sent: counted, beside } = await sent(true);
      const { kept, ...shown } = page.page;
      const versions = page.versions.map(([id, isPrivate, { kept: _whole, ...v }]: [number, boolean, Line]) => [id, isPrivate, v]);
      expect(page.versions.map((v: [number, boolean, Line]) => [v[2].truth, v[1]])).toEqual([['At first.', true], ['Then.', true]]);
      expect(JSON.stringify([shown, versions, page.body, page.file])).not.toContain('storm');
      expect([kept.rows.page_versions.length, JSON.parse(kept.rows.page_version_texts[0]).truth]).toEqual([1, 'Once about a storm.']);
      expect([counted.hidden_versions, beside.versions]).toEqual([1, 1]);
      expect((await sent(false)).page.versions.length).toBe(3);
    } finally {
      await run('DELETE FROM pages WHERE id = $1', [id]);
    }
  });

  test('only the command that closed the brain goes on from there, and another one opens nothing that it didn\'t see', async () => {
    const engine = get(), close = () => closeForMove(engine, '/nowhere/r', { engine: engine.kind });
    const save = () => engine.executeRaw("UPDATE pages SET title = title WHERE slug = 'no/such'").then(() => 'saved', e => String(e.message).split(':')[0]);
    let last: Closed | null = null;
    try {
      const first = last = await close();
      await expect(close()).rejects.toThrow('Another gbrain engine move');
      expect([await readClosed(engine), await save()]).toEqual([first, 'brain_moved']);
      // A second start takes the first one for a move that was stopped.
      await openAgain(engine, first);
      last = null;
      const moved: Closed = { ...first, state: 'moved', of: {} };
      await expect(markClosed(engine, moved, first)).rejects.toThrow('Another gbrain engine move');
      expect([await readClosed(engine), await save()]).toEqual([null, 'saved']);
      await Bun.sleep(5);
      const second = last = await close();
      await expect(markClosed(engine, moved, first)).rejects.toThrow('Another gbrain engine move');
      expect([await openIfStill(engine, first), await openIfStill(engine, null), await readClosed(engine)]).toEqual([false, false, second]);
      for (const was of [first, null]) await expect(readAgain(engine, was)).rejects.toThrow('Another gbrain engine move');
      expect(await readAgain(engine, second)).toEqual(second);

      await markClosed(engine, last = { ...second, state: 'moved', of: {} }, second);
      await expect(openAgain(engine, second)).rejects.toThrow('Another gbrain engine move');
      await expect(letThrough(engine, { ...last, state: 'returning' }, second)).rejects.toThrow('Another gbrain engine move');
      expect([await readClosed(engine), await save()]).toEqual([last, 'brain_moved']);
    } finally {
      await openAgain(engine, last);
    }
    expect([await readClosed(engine), await save()]).toEqual([null, 'saved']);
  });

  test('can\'t write to the brain it reads', async () => {
    await expect(atOnce(tx => tx.executeRaw("UPDATE pages SET title = 'x'"))).rejects.toThrow(/read-only/);
  });

  test('a fact that was forgotten is struck out in the copy, whether its page was saved since or not', async () => {
    const run = (sql: string, params: unknown[]) => get().executeRaw<{ id: number }>(sql, params);
    const fence = (...claims: string[]) => `# Shed\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n${claims.map((c, i) => `| ${i + 1} | ${c} | fact | 1.0 | world | medium |  |  | a talk |  |\n`).join('')}<!--- gbrain:facts:end -->\n`;
    const text = fence('The door is crimson', 'The roof is indigo', 'The lamp is amber');
    const made: number[] = [];
    try {
      for (const slug of ['sheds/one', 'sheds/deleted', 'sheds/pieces']) {
        const [row] = await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, chunker_version, deleted_at) VALUES ('default', $1, 'note', 'Shed', $2, '', 'h', 4, CASE WHEN $1 = 'sheds/deleted' THEN now() END) RETURNING id`, [slug, text]);
        made.push(row!.id);
        await run("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint('the door is Crimson'))", [slug]);
      }
      await run("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint('The lamp is amber'))", []);
      const bytes = Buffer.byteLength(text);
      const sha = createHash('sha256').update(text).digest('hex');
      await run("INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', decode($1, 'hex'), $2, 1, convert_to($3, 'UTF8'))", [sha, bytes, text]);
      await run(`INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
        VALUES ($1, 0, 1, 0, 'truth', 'default', decode($2, 'hex'), 0, $3, 0, 1, 'blank', '{}', 0, 0, ''::bytea)`, [made[2], sha, bytes]);
      await run("UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, truth_lead = 'Shed', body_bytes = $2, truth_bytes = $2, body_generation = 3 WHERE id = $1", [made[2], bytes]);
      const { lines } = await read();
      for (const id of made) {
        const page = lines.find(l => l.page?.id === id)!.page as Line;
        for (const shown of [page.body.truth, ...(page.file ? [page.file] : [])]) {
          for (const claim of ['The door is crimson', 'The lamp is amber']) expect(shown).toMatch(new RegExp(`~~${claim}~~.*forgotten: `));
          expect(shown).toContain('| The roof is indigo |');
        }
      }
    } finally {
      await run("DELETE FROM fact_withdrawals WHERE subject LIKE 'sheds/%' OR fact_hash = gbrain_fact_fingerprint('The lamp is amber')", []);
      await run('DELETE FROM page_body_manifest WHERE page_id = ANY($1::int[])', [made]);
      await run('DELETE FROM pages WHERE id = ANY($1::int[])', [made]);
    }
  });

  /** Each page and fact as it would be sent now, and what a round after `then` sends. */
  const asSent = () => atOnce(async tx => {
    const kinds = [...Object.keys(LEFT_OUT), 'other-tables', 'image-embeddings', 'other-embeddings'];
    const seen: Survey = { ...await survey(tx, column, kinds, true), factsAfter: 1_000_000 };
    const units = new Map<number, string>(), closed: string[] = [];
    for await (const line of readBrain(tx, seen, 0, nothingSent())) {
      const { page, fact, source } = JSON.parse(line) as Line;
      if (page ?? fact) units.set((page ?? fact).id, line);
      if (source?.owner_only) closed.push(source.id);
    }
    return { units, hashes: await hashesOf(tx, seen, closed), send: async (then: Hashes, hashes: Hashes) => { const { changed, gone } = differencesOf(then, hashes); return { gone, only: await atOnce(tx => toSend(tx, seen, changed)) }; } };
  });
  type AsSent = Awaited<ReturnType<typeof asSent>>;
  const missedSince = async (before: AsSent, after: AsSent) => {
    const { gone, only } = await after.send(before.hashes, after.hashes), sent = new Set([...only.pages, ...only.facts.map(f => f + 1_000_000)]);
    const other = [...after.units].filter(([id, line]) => before.units.get(id) !== line).map(([id]) => id);
    return { gone, other, missed: other.filter(id => !sent.has(id)) };
  };

  test('a text that Postgres begins to hold back without a change to its page is sent again', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: number }>(sql, params);
    const page = async (slug: string, text: string) => (await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, chunker_version) VALUES ('default', $1, 'note', 'Shed', $2, '', 'h', 4) RETURNING id", [slug, text]))[0]!.id;
    const row = (claim: string) => `# Shed\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | ${claim} | fact | 1.0 | world | medium |  |  | a talk |  |\n<!--- gbrain:facts:end -->\n`;
    const fact = async (on: string, n: number, text: string, visibility: string, ended: string, until: string) => (await run(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, expired_at, valid_until) VALUES ('default', $1, $3, 'fact', $4, 'talk', $1, $2, ${ended}, ${until}) RETURNING id`, [on, n, text, visibility]))[0]!.id;
    const made: number[] = [];
    try {
      const origin = await page('sheds/talk', 'We talked.');
      const [ended, until, from, to] = [await page('sheds/ended', row('The door is crimson')), await page('sheds/until', row('The roof is indigo')), await page('sheds/from', 'See the amber lamp there.'), await page('sheds/to', 'A lamp.')];
      made.push(origin, ended, until, from, to);
      const f = await fact('sheds/ended', 1, 'The door is crimson', 'private', 'now()', 'NULL');
      await run("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('facts', $1, 'pages', $2)", [String(f), String(origin)]);
      await fact('sheds/until', 1, 'The roof is indigo', 'world', 'NULL', "now() + interval '20 seconds'");
      await fact('sheds/until', 2, 'The roof is indigo', 'private', 'NULL', 'NULL');
      await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'mentions', 'See the amber lamp there.', 'markdown')", [from, to]);
      const shown = (at: AsSent, id: number) => { const p = JSON.parse(at.units.get(id)!).page as Line; return `${p.body.open?.join('') ?? p.body.truth} ${JSON.stringify(p.links.map((l: Line) => l[1].context))}`; };

      const first = await asSent();
      expect([shown(first, ended), shown(first, until)].map(t => /crimson|indigo/.test(t))).toEqual([true, true]);
      await run('DELETE FROM pages WHERE id = $1', [origin]);
      const second = await asSent();
      expect(shown(second, ended)).not.toContain('crimson');
      expect(await missedSince(first, second)).toMatchObject({ gone: [origin], missed: [] });

      await run("INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('pages', $1, 'test')", [String(to)]);
      const third = await asSent();
      expect([second, third].map(at => shown(at, from))).toEqual(['See the amber lamp there. ["See the amber lamp there."]', 'See the amber lamp there. [null]']);
      expect(await missedSince(second, third)).toMatchObject({ gone: [], missed: [] });

      const [left] = await get().executeRaw<{ ms: string }>("SELECT (extract(epoch FROM max(valid_until) - now()) * 1000)::int::text AS ms FROM facts WHERE source_markdown_slug = 'sheds/until'");
      expect(Number(left!.ms)).toBeGreaterThan(0);
      await Bun.sleep(Number(left!.ms) + 50);
      const last = await asSent();
      expect(shown(last, until)).not.toContain('indigo');
      expect(await missedSince(third, last)).toMatchObject({ gone: [], missed: [] });
    } finally {
      await run("DELETE FROM facts WHERE source_markdown_slug LIKE 'sheds/%'");
      await run("DELETE FROM needs_rederive WHERE reason = 'test'");
      await run('DELETE FROM pages WHERE id = ANY($1::int[])', [made]);
      await run("DELETE FROM derivation_inputs WHERE input_table = 'pages' AND input_id = $1", [String(made[0])]);
    }
  }, 60_000);

  test('a link that a changed fact or take closes, or its page read again opens, is sent again', async () => {
    const run = (sql: string, params: unknown[] = []) => get().executeRaw<{ id: number }>(sql, params);
    const page = async (slug: string) => (await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, chunker_version, links_extracted_at) VALUES ('default', $1, 'note', 'Shed', 'Text.', '', 'h', 4, '2020-01-01') RETURNING id", [slug]))[0]!.id;
    const since = await get().getConfig('_internal.links_marked_since');
    const made: number[] = [];
    try {
      await get().setConfig('_internal.links_marked_since', '2021-01-01T00:00:00.000000Z');
      const [beside, held, near, far, to] = [await page('sheds/beside'), await page('sheds/held'), await page('sheds/near'), await page('sheds/far'), await page('sheds/aim')];
      made.push(beside, held, near, far, to);
      await run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) VALUES ('default', 'sheds/beside', 'Lends the amber lamp to the shed', 'fact', 'world', 'test', 'sheds/beside', 1)");
      await run("INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'The amber lamp belongs in the shed', 'take', 'world')", [held]);
      for (const [from, origin, context] of [[near, beside, 'Lends the amber lamp to the shed'], [far, held, 'The amber lamp belongs in the shed']] as const) await run("INSERT INTO links (from_page_id, origin_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, $3, 'mentions', $4, 'markdown')", [from, origin, to, context]);
      const links = (at: AsSent) => [near, far].map(id => (JSON.parse(at.units.get(id)!).page as Line).links.length);

      const first = await asSent();
      expect(links(first)).toEqual([1, 1]);
      await run("UPDATE facts SET visibility = 'private' WHERE source_markdown_slug = 'sheds/beside'");
      const second = await asSent();
      expect(links(second)).toEqual([0, 1]);
      expect(await missedSince(first, second)).toMatchObject({ gone: [], missed: [] });
      await run("UPDATE takes SET holder = 'people/alice-example' WHERE page_id = $1", [held]);
      const third = await asSent();
      expect(links(third)).toEqual([0, 0]);
      expect(await missedSince(second, third)).toMatchObject({ gone: [], missed: [] });

      await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'mentions', 'Shed', 'mentions')", [held, to]);
      const mentioned = (at: AsSent) => (JSON.parse(at.units.get(held)!).page as Line).links.length;
      const unread = await asSent();
      expect(mentioned(unread)).toBe(0);
      await run("INSERT INTO page_mention_state (page_id, source_id, mention_version) VALUES ($1, 'default', 9)", [held]);
      const read = await asSent();
      expect(mentioned(read)).toBe(1);
      expect(await missedSince(unread, read)).toMatchObject({ gone: [], missed: [] });
    } finally {
      await run("DELETE FROM facts WHERE source_markdown_slug LIKE 'sheds/%'");
      await run('DELETE FROM pages WHERE id = ANY($1::int[])', [made]);
      if (since === null) await run("DELETE FROM config WHERE key = '_internal.links_marked_since'"); else await get().setConfig('_internal.links_marked_since', since);
    }
  }, 60_000);

  test('whatever is changed in any row, each page and fact that would be sent otherwise is named', async () => {
    const { change } = await changesOfAnyRow(get(), Number(process.env.GBRAIN_TEST_CHANGES_SEED ?? 1));
    let before = await asSent(), done = 0;
    expect([...before.hashes.ids]).toEqual([...before.units.keys()].sort((a, b) => a - b));
    expect(differencesOf(before.hashes, (await asSent()).hashes)).toEqual({ changed: [], gone: [] });
    const rounds = Number(process.env.GBRAIN_TEST_CHANGES ?? 40);
    for (let round = 0; done < rounds && round < rounds * 20; round++) {
      const { table, what, undo } = await change();
      let after: AsSent;
      try { after = await asSent(); } catch (e) {
        if (!undo) throw e;
        await undo();
        before = await asSent();
        continue;
      }
      done++;
      const { gone, missed } = await missedSince(before, after);
      expect({ round, table, what, missed, gone }).toEqual({ round, table, what, missed: [], gone: [...before.units.keys()].filter(id => !after.units.has(id)).sort((a, b) => a - b) });
      before = after;
    }
    expect(done).toBe(rounds);
  }, 300_000);
}
