/**
 * `gbrain engine move` and `gbrain engine back` with the real engine: a made-up brain with a row of every kind goes over, is worked in, and comes back.
 *
 * 1. Protects: nothing that was saved on either side is missing after the way there and back, a purge stays a purge, a private word stays private, only
 *    one of the two brains takes saves, and a command that was killed anywhere is finished by the next one.
 * 2. Fails when: a page, fact, take, version or private mark doesn't come back, the old brain takes a save while the other is in use, or a killed
 *    command leaves a brain that no command opens.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exactNumbers } from '../../src/core/brain-copy/exact-numbers.ts';
import { FATES } from '../../src/core/brain-copy/tables.ts';
import { ask, rustNextConfig } from '../../src/cli/rust-next/client.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { LATEST_VERSION } from '../../src/core/migrate.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { privacyPartSql, readHonorAliases } from '../../src/core/search/private-visibility.ts';
import { fillBrain, LONG_NUMBERS_SAID } from './brain-with-everything.ts';
import { emptyDatabase } from './empty-database.ts';
import { test } from './rust-next-part.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const root = mkdtempSync(join(tmpdir(), 'ob-'));
/** A brain as `fillBrain` makes it, to start each test from. */
const filled = join(root, 'filled');
let homes = 0;

type Row = Record<string, any>;
async function open(home: string): Promise<BrainEngine> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') });
  return engine;
}
async function inOld<T>(home: string, what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = await open(home);
  try { return await what(engine); } finally { await engine.disconnect(); }
}
const sql = (home: string, text: string, params: unknown[] = []) => inOld(home, e => e.executeRaw<Row>(text, params));

async function gbrain(home: string, args: string[], stdin = '', killAfter?: number) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword' }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const kill = killAfter === undefined ? undefined : setTimeout(() => p.kill('SIGKILL'), killAfter);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(kill);
  return { out, err, code };
}
const configOf = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Row;
const folder = (home: string) => join(home, 'r');

/** A home whose gbrain uses the old brain. On Postgres the one database is filled again. */
async function brain(): Promise<string> {
  const home = join(root, `h${++homes}`);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  if (url) {
    await emptyDatabase(url);
    await inOld(home, async e => { await e.initSchema(); await fillBrain(e); });
  } else cpSync(filled, join(home, 'old'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') }), rust_next_bin: PROGRAM, search: { mode: 'balanced' } }));
  return home;
}
const move = (home: string, killAfter?: number) => gbrain(home, ['engine', 'move', '--to', folder(home), '--leave-out', 'source-limits'], '', killAfter);
const back = (home: string, args: string[] = [], killAfter?: number) => gbrain(home, ['engine', 'back', ...args], '', killAfter);
const stop = (home: string) => Bun.spawnSync([PROGRAM, 'stop', folder(home)]);

/** Every row that a move copies, keeps or leaves out. */
const everything = (home: string) => inOld(home, async e => {
  const all: Record<string, string[]> = {};
  const there = new Set((await e.executeRaw<Row>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'")).map(t => t.name));
  for (const [table, fate] of FATES) {
    if (fate === 'not_needed' || !there.has(table)) continue;
    const rows = await e.executeRaw<Row>(`SELECT (to_jsonb(t) - 'search_vector')::text AS row FROM "${table}" t ORDER BY 1`);
    if (rows.length) all[table] = rows.map(r => r.row);
  }
  return all;
});

/** The owner's own requests to the brain on the Rust engine. */
function rust(home: string) {
  const config = rustNextConfig(configOf(home) as never);
  let n = 0;
  const on = async (name: string, params: Row): Promise<Row> => {
    const said = await ask(config, { op: 'do', caller: { local: true }, key: { program: 'gbrain' }, name, params: { ...(name === 'get_page' ? {} : { request_id: `q${homes}-${++n}` }), ...params } }) as { answer?: Row };
    if (!said.answer) throw new Error(`${name} ${JSON.stringify(params)}: ${JSON.stringify(said)}`);
    return said.answer;
  };
  const read = (slug: string, source_id = 'default') => on('get_page', { slug, source_id, include_content: true });
  const put = (slug: string, content: string, source_id = 'default') => on('put_page', { slug, source_id, content });
  const edit = async (slug: string, change: (text: string) => string, source_id = 'default', more: Row = {}) => {
    const page = await read(slug, source_id);
    const text = change(page.content);
    if (text === page.content) throw new Error(`nothing changed in ${slug}`);
    return on('put_page', { slug, source_id, expected_revision: page.revision, content: text, ...more });
  };
  const remove = async (slug: string, more: Row = {}, source_id = 'default') => on('delete_page', { slug, source_id, expected_revision: (await read(slug, source_id)).revision, ...more });
  return { on, read, put, edit, remove };
}
/** Facts that no file on the Rust engine has: on no page, and on one whose name no file can have. What becomes of each there: it stays, is forgotten, or is put right. */
const LOOSE = [
  [null, 'The harbour closes at nine', 'world', null], ['charlie-example', 'Charlie rows', 'world', null], [null, 'The harbour master is ill', 'private', null], ['calendar:event-1', 'Lunch is at one', 'world', 'calendar:event-1'],
].flatMap(([about, text, visibility, on]) => ['stays', 'goes', 'wrong'].map(fate => ({ about, text: `${text}: ${fate}`, visibility, on, fate })));
const addLoose = (home: string) => inOld(home, async e => {
  for (const f of LOOSE) await e.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence) VALUES ('default', $1, $2, 'fact', $3, 'chat', $4, 0.9)", [f.about, f.text, f.visibility, f.on]);
  await e.executeRaw("UPDATE facts SET valid_until = NULL WHERE fact = 'Alice wants to leave quietly'");
});
async function workOnLoose(home: string): Promise<void> {
  const { on } = rust(home);
  const facts = JSON.parse((await gbrain(home, ['recall', '--limit', '100', '--json'])).out).facts as Row[];
  for (const f of LOOSE.filter(f => f.fate !== 'stays')) {
    const id = String(facts.find(there => there.fact === f.text)?.id);
    if (f.fate === 'wrong' && f.about === 'charlie-example') {
      const done = await gbrain(home, ['correct', 'Ask Charlie before you write down what he does.', '--fact-id', id, '--corrected-fact', f.text.replace('wrong', 'right')]);
      expect(done.code, done.err).toBe(0);
    } else if (f.fate === 'goes') { const done = await gbrain(home, ['forget', id]); expect(done.code, done.err).toBe(0); }
    else expect(await on('remember', { source_id: 'default', fact: f.text.replace('wrong', 'right'), visibility: f.visibility, provenance: 'chat', replaces: id })).toMatchObject({ status: 'superseded' });
  }
  // This one is in the page's text here, and beside the page's file there.
  const quiet = String(facts.find(f => f.fact === 'Alice wants to leave quietly')?.id);
  expect(await on('remember', { source_id: 'default', entity: 'people/alice-example', fact: 'Alice wants to stay', visibility: 'private', provenance: 'chat', replaces: quiet })).toMatchObject({ status: 'superseded' });
}
const expectLoose = async (home: string) => {
  const facts = await sql(home, "SELECT fact, visibility FROM facts WHERE expired_at IS NULL AND fact ~ ': (stays|goes|wrong|right)$' ORDER BY fact COLLATE \"C\"");
  const quiet = await sql(home, "SELECT fact, visibility FROM facts WHERE expired_at IS NULL AND fact IN ('Alice wants to leave quietly', 'Alice wants to stay')");
  expect(quiet).toEqual([{ fact: 'Alice wants to stay', visibility: 'private' }]);
  expect(facts).toEqual(LOOSE.filter(f => f.fate !== 'goes').map(f => ({ fact: f.text.replace('wrong', 'right'), visibility: f.visibility })).sort((a, b) => (a.fact < b.fact ? -1 : 1)));
};
const makePrivate = (text: string) => text.replace(/^---\n/, '---\nvisibility: private\n');

/** A day of work on the Rust engine: one of everything that can be done to a page or a fact. */
async function work(home: string): Promise<void> {
  const { on, put, edit, remove } = rust(home);
  await edit('people/alice-example', t => t.replace('Alice works at Acme.', 'Alice works at Acme, still.'));
  await edit('companies/acme-example', t => `${t}\nIt also makes [[notes/new]].\n`);
  await edit('people/taker', t => t.replace('He builds', 'He once built'));
  await edit('meetings/secret', t => `${t}\nThe lighthouse is lit.\n`);
  await edit('notes/salary', t => `${t}\nMore payroll.\n`, 'work');
  await edit('notes/long', t => `${t}\nAnd more.\n`);
  await edit('people/held', makePrivate);
  await edit('notes/exact', t => t.replace('It was counted.', 'It was counted again.'));
  await edit('notes/cut', t => t.replace('And more.', 'And\u2028more\u2029again.'));
  await put('notes/new-cut', '---\ntitle: "New\u2028cut"\n---\n\nNew,\u2028and cut.\n');
  await put('notes/new', '# Brand new\n\nThe new page.\n');
  await put('notes/new-secret', '---\nvisibility: private\ntags: [a, b]\n---\n# Quiet\n\nThe new private page.\n\n<!-- timeline -->\n\n- 2026-03-01 | It began.\n');
  await on('remember', { source_id: 'default', entity: 'people/alice-example', fact: 'Alice plays chess', provenance: 'chat' });
  await on('remember', { source_id: 'default', entity: 'people/alice-example', fact: 'Alice hates chess', provenance: 'chat' });
  await on('add_timeline_entry', { slug: 'people/alice-example', source_id: 'default', date: '2026-04-01', summary: 'Went sailing.', source: 'chat' });
  await remove('notes/labelled');
  await remove('people/muller', { purge: true, force: true });
  await put('people/muller', '# Muller\n\nMade after a purge.\n');
  await remove('companies/acme-example');
  await on('restore_page', { slug: 'companies/acme-example', source_id: 'default' });
  await remove('notes/older', { purge: true, force: true });
  const facts = JSON.parse((await gbrain(home, ['recall', '--entity', 'people/alice-example', '--json'])).out).facts as Row[];
  expect((await gbrain(home, ['forget', String(facts.find(f => f.fact === 'Alice hates chess')!.id)])).code).toBe(0);
  for (const [slug, to] of [['notes/linked', 'work'], ['notes/changed', 'desk']] as const) {
    const seen = JSON.parse((await gbrain(home, ['pages', 'move', slug, '--from', 'default', '--to', to, '--json'])).out) as Row;
    expect(seen.blocked ?? []).toEqual([]);
    expect((await gbrain(home, ['pages', 'move', slug, '--from', 'default', '--to', to, '--apply', '--expect', seen.hash ?? seen.expect])).code).toBe(0);
  }
}

/** What a day of work has to leave in the old brain. */
async function expectTheWork(home: string): Promise<void> {
  const pages = await sql(home, `SELECT id, source_id, slug, compiled_truth, timeline, body_storage, frontmatter->>'visibility' AS visibility, deleted_at IS NOT NULL AS deleted FROM pages ORDER BY id`);
  const page = (slug: string, source = 'default') => pages.find(p => p.slug === slug && p.source_id === source)!;
  expect(page('people/alice-example').compiled_truth).toContain('Acme, still.');
  expect(page('people/alice-example').timeline).toContain('Went sailing.');
  expect(page('companies/acme-example')).toMatchObject({ deleted: false, compiled_truth: expect.stringContaining('[[notes/new]]') });
  expect(page('people/taker').compiled_truth).toContain('He once built');
  expect(page('people/taker').compiled_truth).toContain('The bridge will fall quietly');
  expect(page('meetings/secret')).toMatchObject({ visibility: 'private', compiled_truth: expect.stringContaining('is lit') });
  expect(page('notes/salary', 'work').compiled_truth).toContain('More payroll.');
  expect(page('people/held').visibility).toBe('private');
  expect(page('notes/exact').compiled_truth).toContain('counted again');
  const [changed, same, ...was] = (await sql(home, `SELECT frontmatter::text AS f FROM pages WHERE slug IN ('notes/exact', 'notes/numbers') ORDER BY slug`)).concat(
    await sql(home, `SELECT v.frontmatter::text AS f FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = 'notes/exact'`)).map(r => r.f as string);
  expect(JSON.parse(exactNumbers(changed!))).toMatchObject(LONG_NUMBERS_SAID);
  // What nobody changed is as it was, and still a number.
  expect(same).toContain('"id": 1234567890123456789, "of": [{"deep": -9223372036854775807}, 9007199254740991]');
  expect(was.length).toBeGreaterThan(1);
  // gbrain saves these versions itself, and it reads a fraction as JavaScript does.
  for (const f of was) expect(JSON.parse(exactNumbers(f))).toMatchObject({ ...LONG_NUMBERS_SAID, share: expect.anything() });
  expect(page('notes/cut')).toMatchObject({ compiled_truth: 'One half\u2028and the other.\u2029\nAnd\u2028more\u2029again.', timeline: expect.stringContaining('Cut\u2028in two.') });
  expect(page('notes/new-cut').compiled_truth.trim()).toBe('New,\u2028and cut.');
  expect(page('notes/new')).toMatchObject({ visibility: null, compiled_truth: expect.stringContaining('The new page.') });
  expect(page('notes/new-secret')).toMatchObject({ visibility: 'private', timeline: expect.stringContaining('It began.') });
  expect(page('notes/labelled').deleted).toBe(true);
  expect(page('people/muller').compiled_truth).toContain('Made after a purge.');
  expect([page('notes/older'), page('notes/linked'), page('notes/changed')]).toEqual([undefined, undefined, undefined] as never);
  expect([page('notes/linked', 'work'), page('notes/changed', 'desk')].map(p => p.deleted)).toEqual([false, false]);

  const facts = await sql(home, 'SELECT fact, visibility, expired_at IS NOT NULL AS ended FROM facts ORDER BY id');
  const active = (text: string) => facts.filter(f => f.fact === text && !f.ended).map(f => f.visibility);
  expect(active('Alice plays chess')).toEqual(['world']);
  expect(active('Alice hates chess')).toEqual([]);
  // These were beside their pages, because the files on the Rust engine may not show them.
  expect(active('Alice wants to leave quietly')).toEqual(['private']);
  expect(active('Zed wants to leave quietly')).toEqual(['private']);
  expect(await sql(home, "SELECT holder, active FROM takes WHERE claim IN ('The bridge will fall quietly', 'Alice will go') ORDER BY holder")).toEqual([{ holder: 'bob', active: true }, { holder: 'people/bob', active: true }]);
  expect(Number((await sql(home, "SELECT count(*) AS n FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = 'companies/acme-example'"))[0]!.n)).toBeGreaterThan(0);
  expect((await sql(home, 'SELECT count(*) AS n FROM page_purges')).length).toBe(1);
  // What no text says stays with a page that was changed.
  const [alice, acme] = [page('people/alice-example').id, page('companies/acme-example').id];
  expect((await sql(home, 'SELECT summary FROM timeline_entries WHERE page_id = $1 ORDER BY date', [alice])).map(e => e.summary)).toEqual(['Met Alice.', 'Whispered about the lighthouse.', 'Went sailing.']);
  expect((await sql(home, 'SELECT tag FROM tags WHERE page_id = $1 ORDER BY tag', [alice])).map(x => x.tag)).toContain('friend');
  expect(await sql(home, "SELECT link_type FROM links WHERE from_page_id = $1 AND link_source = 'manual'", [acme])).toEqual([{ link_type: 'employs' }]);
  expect([(await sql(home, 'SELECT 1 FROM raw_data WHERE page_id = $1', [alice])).length, (await sql(home, "SELECT 1 FROM slug_aliases WHERE canonical_slug = 'people/alice-example'")).length]).toEqual([1, 1]);
}

/** An agent with `gbrain serve`. Its caller is remote. */
async function served(home: string) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: { ...rest, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword' }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const lines = p.stdout.getReader();
  let text = '', id = 0;
  const ask = async (method: string, params: object): Promise<Row> => {
    const mine = ++id;
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: mine, method, params })}\n`);
    for (;;) {
      while (!text.includes('\n')) {
        const { value, done } = await lines.read();
        if (done) throw new Error('gbrain serve ended');
        text += new TextDecoder().decode(value);
      }
      const line = JSON.parse(text.slice(0, text.indexOf('\n'))) as Row;
      text = text.slice(text.indexOf('\n') + 1);
      if (line.id === mine) return line.result ?? line.error;
    }
  };
  await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  return { call: (name: string, args: object) => ask('tools/call', { name, arguments: args }), end: async () => { p.stdin.end(); await p.exited; } };
}

describe.skipIf(!PROGRAM)('a brain moves to the Rust engine and back', () => {
  beforeAll(async () => {
    if (url) return;
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: filled });
    await engine.initSchema();
    await fillBrain(engine);
    await engine.disconnect();
  }, 120_000);
  afterAll(() => {
    for (let n = 1; n <= homes; n++) stop(join(root, `h${n}`));
    rmSync(root, { recursive: true, force: true });
  });

  test('over, a day of work, and back', async () => {
    const home = await brain();
    const [before, config] = [await everything(home), configOf(home)];
    const over = await move(home);
    expect([over.code, over.out], over.err).toEqual([0, expect.stringContaining('This brain is on the opt-in Rust engine now.')]);
    expect(configOf(home)).toMatchObject({ engine: 'rust-next', database_path: folder(home), search: config.search, moved_from: { engine: config.engine } });
    expect(configOf(home).database_url).toBeUndefined();
    expect(await everything(home)).toEqual(before);
    expect((await move(home)).out).toContain('already');

    // Somebody who still uses the old one gets one sentence, and saves nothing.
    const old = join(root, `old${homes}`);
    mkdirSync(join(old, '.gbrain'), { recursive: true });
    writeFileSync(join(old, '.gbrain', 'config.json'), JSON.stringify(config));
    const refused = await gbrain(old, ['put', 'notes/lost'], '# Lost\n\nNobody would find this.\n');
    expect(refused.code).not.toBe(0);
    expect(`${refused.out}${refused.err}`).toContain('This was not saved.');
    expect(`${refused.out}${refused.err}`).toContain('brain_moved');
    expect(`${refused.out}${refused.err}`).not.toContain('may have partly run');
    expect((await gbrain(old, ['get', 'people/alice-example'])).out).toContain('Alice works at Acme.');
    expect(await everything(home)).toEqual(before);

    await work(home);
    const began = new Date().toISOString();
    const home2 = await back(home);
    expect([home2.code, home2.out], home2.err).toEqual([0, expect.stringContaining('is in this brain')]);
    expect(configOf(home)).toEqual(config);
    await expectTheWork(home);
    // What was made there is as old as it was there.
    expect(await sql(home, `SELECT slug AS name FROM pages WHERE slug = 'notes/new' AND created_at < $1::text::timestamptz AND effective_date < $1::text::timestamptz AND updated_at >= $1::text::timestamptz
      UNION ALL SELECT fact FROM facts WHERE fact = 'Alice plays chess' AND created_at < $1::text::timestamptz`, [began])).toEqual([{ name: 'notes/new' }, { name: 'Alice plays chess' }]);
    expect((await gbrain(home, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code).toBe(0);
    expect((await back(home)).err).toContain("wasn't moved");
    expect(Bun.spawnSync([PROGRAM, 'back', folder(home)]).stdout.toString()).toContain('"moved_back":true');

    // It can go over again, into another folder.
    expect((await gbrain(home, ['engine', 'move', '--to', join(home, 'r2'), '--leave-out', 'source-limits'])).code).toBe(0);
    Bun.spawnSync([PROGRAM, 'stop', join(home, 'r2')]);
    expect((await back(home)).code).toBe(0);
    await expectTheWork(home);
  }, 300_000);

  test('a name in capitals finds what it found before the move, and nobody else\'s private page', async () => {
    const home = await brain();
    // From before names were kept in small letters.
    await inOld(home, async e => {
      for (const [slug, to] of [['Notes/Old-Plan', 'companies/acme-example'], ['notes/old-plan', 'people/alice-example'], ['Notes/Hushed', 'companies/acme-example'], ['notes/hushed', 'people/alice-example']] as const) {
        await e.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, trust_tier, chunker_version) VALUES ('default', $1, 'note', $1, $1, '', $2::text::jsonb, 'agent_written', 4)", [slug, slug === 'Notes/Hushed' ? '{"visibility": "private"}' : '{}']);
        await e.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT a.id, b.id, 'mentions', '', 'manual' FROM pages a, pages b WHERE (a.source_id, a.slug, b.source_id, b.slug) = ('default', $1, 'default', $2)", [slug, to]);
      }
      // The Rust engine leaves out a relationship that is over, whatever the name.
      await e.executeRaw("DELETE FROM links WHERE assertion_tense = 'past'");
      await e.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug ILIKE 'notes/old-plan' OR slug ILIKE 'notes/hushed'");
    });
    const names = ['companies/acme-example', 'Companies/Acme-Example', 'Notes/Old-Plan', 'notes/old-plan', 'NOTES/OLD-PLAN', 'Notes/Hushed', 'Companies/Acme-Exampel'];
    const told = async () => {
      const agent = await served(home), all: Record<string, unknown> = {};
      try {
        for (const [tool, param] of [['get_backlinks', 'slug'], ['traverse_graph', 'slug'], ['entity_timeline', 'slug'], ['list_pages', 'slug_prefix'], ['get_recent_salience', 'slugPrefix']] as const) for (const name of names) {
          const said = JSON.parse((await agent.call(tool, { [param]: name })).content[0].text);
          all[`${tool} ${name}`] = Array.isArray(said) ? said.map((r: Row) => [r.from_slug, r.to_slug, r.slug].filter(Boolean).join(' > ')).sort() : [said.slug, said.found];
        }
      } finally { await agent.end(); }
      return all;
    };
    const before = await told();
    expect(before['get_backlinks Companies/Acme-Example']).toEqual(before['get_backlinks companies/acme-example']);
    expect(before['get_backlinks Companies/Acme-Example']).toContain('Notes/Old-Plan > companies/acme-example');
    expect([before['list_pages Notes/Old-Plan'], before['list_pages Notes/Hushed'], before['get_backlinks Companies/Acme-Exampel']]).toEqual([['Notes/Old-Plan', 'notes/old-plan'], ['notes/hushed'], []]);
    expect((await move(home)).code).toBe(0);
    expect(await told()).toEqual(before);
  }, 180_000);

  test('a fact that no file has can be forgotten or put right, and stays so after the way back', async () => {
    const home = await brain();
    await addLoose(home);
    const over = await move(home);
    expect(over.code, over.err).toBe(0);
    await workOnLoose(home);
    stop(home);
    const there = JSON.parse((await gbrain(home, ['recall', '--limit', '100', '--json'])).out).facts as Row[];
    for (const f of LOOSE) expect(there.some(t => t.fact === f.text), f.text).toBe(f.fate === 'stays');
    const done = await back(home);
    expect(done.code, done.err).toBe(0);
    await expectLoose(home);
    // Nothing that reads the pages again brings it back.
    const changed = await gbrain(home, ['append', 'people/alice-example'], 'She rows too.\n');
    expect(changed.code, changed.err).toBe(0);
    await expectLoose(home);
  }, 300_000);

  test('only the row of a replaced fact is struck out here, and one that can\'t be is told every time', async () => {
    const home = await brain();
    const ok = async (args: string[], stdin = '') => { const { code, out, err } = await gbrain(home, args, stdin); expect(code, `${args.join(' ')}\n${out}\n${err}`).toBe(0); return out; };
    for (const [slug, fact, visibility] of [['notes/twice', 'The kiln is hot', 'world'], ['notes/leaves', 'The kiln is cold', 'private'], ['notes/torn', 'The kiln is new', 'private'], ['notes/shut', 'The flue is open', 'world'], ['notes/shut', 'The flue is old', 'private'], ['notes/split', 'The flue is long', 'private']] as const) {
      if (fact !== 'The flue is old') await ok(['put', slug, '--source', 'default'], `# ${slug}\n\nAbout a kiln.\n`);
      await ok(['remember', fact, '--entity', slug, '--provenance', 'chat', '--visibility', visibility, '--source-id', 'default']);
    }
    // It was made private, and its row still says otherwise.
    await sql(home, "UPDATE facts SET visibility = 'private' WHERE fact = 'The flue is open'");
    // So was this one, in a second table of its page.
    await sql(home, `UPDATE pages SET timeline = $1 WHERE slug = 'notes/split'`, ['<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 2 | The flue is wide | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->']);
    await sql(home, "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, confidence) VALUES ('default', 'notes/split', 'The flue is wide', 'fact', 'private', 'chat', 'notes/split', 2, 1.0)");
    // The same words again, in no row of the page.
    await sql(home, "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence) VALUES ('default', 'notes/twice', 'The kiln is hot', 'fact', 'world', 'mail', 'notes/twice', 0.9)");
    const torn = await sql(home, "UPDATE pages SET compiled_truth = replace(compiled_truth, '<!--- gbrain:facts:end', E'Who wrote this?\\n<!--- gbrain:facts:end') WHERE slug = 'notes/torn' RETURNING compiled_truth AS text");
    expect(torn[0]!.text).toContain('Who wrote this?');
    const over = await move(home);
    expect(over.code, over.err).toBe(0);
    const { on, remove } = rust(home);
    const facts = JSON.parse(await ok(['recall', '--limit', '100', '--json'])).facts as Row[];
    const [inRow, beside] = await sql(home, "SELECT id, row_num FROM facts WHERE fact = 'The kiln is hot' ORDER BY id");
    expect([inRow!.row_num, beside!.row_num]).toEqual([1, null]);
    const loose = facts.filter(f => f.fact === 'The kiln is hot' && f.confidence < 1);
    expect(loose).toHaveLength(1);
    const instead = (fact: string, id: unknown, more: Row) => on('remember', { source_id: 'default', fact, provenance: 'chat', replaces: String(id), ...more });
    expect(await instead('The oven is hot', loose[0]!.id, { entity: 'notes/other', share: true })).toMatchObject({ status: 'superseded' });
    for (const [was, now] of [['The kiln is cold', 'The oven is cold'], ['The kiln is new', 'The oven is new'], ['The flue is old', 'The oven is clean'], ['The flue is long', 'The oven is dark']] as const) expect(await instead(now, facts.find(f => f.fact === was)!.id, { visibility: 'private' })).toMatchObject({ status: 'superseded' });
    await remove('notes/leaves');
    stop(home);
    for (let i = 0; i < 2; i++) {
      const stays = await back(home, ['--only-if-same']);
      expect([stays.code, stays.err]).toEqual([1, expect.stringContaining('default/notes/torn: its facts table still has a fact that was replaced')]);
    }
    const done = await back(home);
    expect(done.code, done.err).toBe(0);
    expect(readFileSync(join(home, '.gbrain', 'moved-back', 'held.md'), 'utf8')).toContain('default/notes/split: its facts table here still has what was replaced on the Rust engine: "The flue is long"');
    // A deleted page stays as it is, and he is told what restoring it does.
    expect(done.err).toContain('default/notes/leaves: its facts table here still has what was replaced on the Rust engine: "The kiln is cold". It is deleted.');
    expect((await sql(home, "SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE slug = 'notes/leaves'"))[0]!.deleted).toBe(true);
    const valid = async () => (await sql(home, "SELECT fact, source FROM facts WHERE expired_at IS NULL AND fact ~ '^The (kiln|oven) is' ORDER BY fact")).map(f => [f.fact, f.source]);
    const all = [['The kiln is hot', 'chat'], ['The oven is clean', 'chat'], ['The oven is cold', 'chat'], ['The oven is dark', 'chat'], ['The oven is hot', 'chat'], ['The oven is new', 'chat']];
    expect(await valid()).toEqual(all);
    for (const slug of ['notes/twice', 'notes/shut']) await ok(['append', slug, '--source', 'default'], 'It cools.\n');
    expect(await valid()).toEqual(all);
    expect(await sql(home, "SELECT DISTINCT visibility FROM facts WHERE fact IN ('The flue is open', 'The flue is wide')")).toEqual([{ visibility: 'private' }]);
  }, 300_000);

  test('killed anywhere, the same command finishes it', async () => {
    const home = await brain();
    const before = await everything(home);
    let tries = 0;
    for (let after = 400; ; after = after * 1.15 + 200, tries++) {
      const { code } = await move(home, after);
      stop(home);
      if (code === 0) break;
      expect(configOf(home).engine === 'rust-next' || after < 60_000).toBe(true);
    }
    expect(tries).toBeGreaterThan(3);
    expect(await everything(home)).toEqual(before);
    await work(home);
    for (let after = 400; ; after = after * 1.15 + 150) {
      const { code } = await back(home, [], after);
      if (code === 0 || configOf(home).engine !== 'rust-next') break;
      if (after > 60_000) throw new Error('it never ends');
    }
    await expectTheWork(home);
    expect((await gbrain(home, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code).toBe(0);
  }, 600_000);

  test('a move that was killed can be undone, and one that fails opens the brain again', async () => {
    const home = await brain();
    const before = await everything(home);
    mkdirSync(folder(home));
    writeFileSync(join(folder(home), 'something'), 'else');
    const failed = await move(home);
    expect([failed.code, configOf(home).engine]).toEqual([1, url ? 'postgres' : 'pglite']);
    expect((await gbrain(home, ['put', 'notes/a'], '# A\n\nSaved.\n')).code).toBe(0);
    rmSync(folder(home), { recursive: true });
    for (let after = 1500; ; after += 100) {
      await move(home, after);
      stop(home);
      if ((await sql(home, "SELECT 1 FROM pg_proc WHERE proname = 'gbrain_closed'")).length) break;
      rmSync(folder(home), { recursive: true, force: true });
    }
    if (configOf(home).engine !== 'rust-next') {
      const undone = await back(home);
      expect([undone.code, undone.out], undone.err).toEqual([0, expect.stringContaining('takes saves again')]);
    } else expect((await back(home)).code).toBe(0); // It was done before the kill.
    expect((await gbrain(home, ['put', 'notes/b'], '# B\n\nSaved.\n')).code).toBe(0);
    expect((await everything(home)).facts).toEqual(before.facts);

    // One that stopped at its last step, and was undone without what the copy has, can still be run again.
    const file = join(home, '.gbrain', 'config.json'), dots = join(home, 'dots'), again = () => gbrain(home, ['engine', 'move', '--to', join(home, 'r2'), '--leave-out', 'source-limits']);
    mkdirSync(dots);
    renameSync(file, join(dots, 'config.json'));
    symlinkSync(join(dots, 'config.json'), file);
    chmodSync(dots, 0o555);
    const stopped = await again();
    chmodSync(dots, 0o755);
    expect([stopped.code, configOf(home).engine, stopped.err]).toEqual([1, url ? 'postgres' : 'pglite', expect.stringContaining('EACCES')]);
    expect((await back(home, ['--discard'])).code).toBe(0);
    expect((await gbrain(home, ['put', 'notes/between'], '# Between\n\nSaved.\n')).code).toBe(0);
    const over = await again();
    expect([over.code, configOf(home).engine], over.err).toEqual([0, 'rust-next']);
    expect((await gbrain(home, ['get', 'notes/between'])).out).toContain('Saved.');
    expect((await gbrain(home, ['put', 'notes/c'], '# C\n\nSaved.\n')).code).toBe(0);
    Bun.spawnSync([PROGRAM, 'stop', join(home, 'r2')]);
    // A folder that can't be closed is named, and nothing is promised.
    chmodSync(join(home, 'r2'), 0o555);
    const open = await back(home, ['--discard', '--json']);
    chmodSync(join(home, 'r2'), 0o755);
    expect([open.code, JSON.parse(open.out)], open.err).toEqual([0, expect.objectContaining({ ok: true, still_open: expect.stringContaining('EACCES') })]);
  }, 300_000);

  // A PGLite brain is open to one process anyway, and a skipped test counts as one that didn't pass.
  if (url) test('only one command at a time moves a brain or brings it back, and another computer can\'t bring it back from a folder that it doesn\'t have', async () => {
    const home = await brain();
    // Whichever moves it goes on only when the other two have ended. A short move is over before the next one stops waiting for its turn.
    const [waits, goes] = [join(home, 'waits'), join(home, 'goes')];
    writeFileSync(waits, `#!/bin/bash\nwhile [ ! -e '${goes}' ]; do sleep 0.1; done\nexec '${PROGRAM}' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...configOf(home), rust_next_bin: waits }));
    let ended = 0;
    const two = await Promise.all([move(home), gbrain(home, ['engine', 'move', '--to', join(home, 'second'), '--leave-out', 'source-limits']), back(home)].map(async said => {
      const is = await said;
      if (++ended === 2) writeFileSync(goes, '');
      return is;
    }));
    expect(two.map(r => r.code).sort(), JSON.stringify(two.map(r => r.err))).toEqual([0, 1, 1]);
    for (const { code, err } of two) if (code) expect(err).toMatch(/is running here|was begun before|wasn't moved, and it takes saves/);
    const dir = configOf(home).database_path as string;
    expect([existsSync(folder(home)), existsSync(join(home, 'second'))].filter(Boolean)).toHaveLength(1);
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(join(elsewhere, '.gbrain'), { recursive: true });
    writeFileSync(join(elsewhere, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: url, rust_next_bin: PROGRAM }));
    renameSync(dir, `${dir}-away`);
    const there = await back(elsewhere);
    expect([there.code, there.err]).toEqual([1, expect.stringContaining('that folder isn\'t on this computer')]);
    renameSync(`${dir}-away`, dir);
    const again = await Promise.all([back(home), back(home)]);
    expect(again.map(r => r.code).sort(), JSON.stringify(again.map(r => r.err))).toEqual([0, 1]);
    expect(configOf(home).engine).toBe('postgres');
    Bun.spawnSync([PROGRAM, 'stop', dir]);
  }, 300_000);

  test('the old brain comes back after gbrain was upgraded, and without the other one only when somebody says so', async () => {
    const home = await brain();
    expect((await move(home)).code).toBe(0);
    await rust(home).put('notes/new', '# New\n\nOnly there.\n');
    stop(home);
    await inOld(home, async e => {
      await e.executeRaw("ALTER TABLE config DISABLE TRIGGER USER");
      await e.executeRaw("UPDATE config SET value = $1 WHERE key = 'version'", [String(LATEST_VERSION - 1)]);
      await e.executeRaw("ALTER TABLE config ENABLE TRIGGER USER");
    });
    cpSync(join(home, '.gbrain', 'config.json'), join(home, 'moved.json'));
    const [there, away] = [folder(home), join(home, 'away')];
    Bun.spawnSync(['mv', there, away]);
    const lost = await back(home);
    expect([lost.code, configOf(home).engine], lost.err).toEqual([1, 'rust-next']);
    expect(lost.err).toContain('--discard');
    Bun.spawnSync(['mv', away, there]);
    const { code, err } = await back(home);
    expect(code, err).toBe(0);
    expect(await sql(home, "SELECT slug FROM pages WHERE slug = 'notes/new'")).toEqual([{ slug: 'notes/new' }]);
    expect((await sql(home, "SELECT value FROM config WHERE key = 'version'"))[0]!.value).toBe(String(LATEST_VERSION));

    const other = await brain();
    expect((await move(other)).code).toBe(0);
    await rust(other).put('notes/new', '# New\n\nOnly there.\n');
    mkdirSync(join(other, 'agent', '.gbrain'), { recursive: true });
    cpSync(join(other, '.gbrain', 'config.json'), join(other, 'agent', '.gbrain', 'config.json'));
    const byAgent = () => gbrain(join(other, 'agent'), ['put', 'notes/late'], '# Late\n\nNobody looks there.\n');
    expect((await byAgent()).code).toBe(0);
    // The engine that it started still runs, and is stopped also when the program is gone.
    const name = (bin: string) => writeFileSync(join(other, '.gbrain', 'config.json'), JSON.stringify({ ...configOf(other), rust_next_bin: bin }));
    name(join(other, 'gone'));
    expect((await back(other, ['--discard'])).out).toContain('Until then they save nothing');
    name(PROGRAM);
    // An agent that wasn't restarted still means that brain.
    const late = await byAgent();
    expect([late.code === 0, late.err]).toEqual([false, expect.stringContaining('nothing is read or saved in it')]);
    expect(existsSync(folder(other))).toBe(true);
    expect(await sql(other, "SELECT slug FROM pages WHERE slug = 'notes/new'")).toEqual([]);
    expect((await gbrain(other, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code).toBe(0);

    // A way back that had begun has changed the old brain. It's left halfway only when the other one is lost.
    expect((await gbrain(other, ['engine', 'move', '--to', join(other, 'r2'), '--leave-out', 'source-limits'])).code).toBe(0);
    const { put } = rust(other);
    await put('notes/nul', '# Nul\n\nThis can\'t go back.\n');
    await put('notes/new', '# New\n\nThis can.\n');
    expect((await back(other, ['--only-if-same'])).code).toBe(1);
    expect((await back(other, ['--discard'])).code).toBe(1);
    stop(other);
    Bun.spawnSync(['mv', join(other, 'r2'), join(other, 'away')]);
    expect((await back(other, ['--discard'])).out).toContain('has some of what was saved');
    expect(await sql(other, "SELECT slug FROM pages WHERE slug = 'notes/new'")).toHaveLength(1);
  }, 300_000);

  test('a brain whose address is only in ~/.gbrain/.env isn\'t moved', async () => {
    const home = join(root, `h${++homes}`);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const file = join(home, '.gbrain', 'config.json');
    writeFileSync(file, JSON.stringify({ engine: 'postgres', rust_next_bin: PROGRAM }));
    writeFileSync(join(home, '.gbrain', '.env'), 'GBRAIN_DATABASE_URL=postgresql://nobody:nothing@localhost:1/none\n');
    const config = readFileSync(file, 'utf8');
    const { code, err } = await move(home);
    expect([code, err]).toEqual([1, expect.stringContaining('~/.gbrain/.env')]);
    expect(readFileSync(file, 'utf8')).toBe(config);
  }, 60_000);

  const goTo = async (home: string, slug: string, from: string, to: string) => {
    const seen = JSON.parse((await gbrain(home, ['pages', 'move', slug, '--from', from, '--to', to, '--json'])).out) as Row;
    expect(seen.blocked ?? []).toEqual([]);
    const { code, out, err } = await gbrain(home, ['pages', 'move', slug, '--from', from, '--to', to, '--apply', '--expect', seen.hash ?? seen.expect]);
    expect(code, out + err).toBe(0);
  };
  /** Whoever reads the old brain meanwhile sees what is committed. */
  const watch = async (e: Parameters<Parameters<typeof inOld>[1]>[0]) => {
    await e.executeRaw('DROP SCHEMA IF EXISTS spy CASCADE');
    await e.executeRaw('CREATE SCHEMA spy');
    await e.executeRaw('CREATE TABLE spy.seen (what text)');
    await e.executeRaw(`CREATE FUNCTION spy.look() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF TG_TABLE_NAME = 'pages' THEN INSERT INTO spy.seen SELECT source_id || '/' || slug FROM public.pages WHERE id = (to_jsonb(NEW)->>'id')::int AND deleted_at IS NULL AND (source_id, slug) IN (('default', 'notes/plan'), ('work', 'notes/origin1'), ('default', 'notes/torn'), ('default', 'notes/long'), ('work', 'notes/vault')) AND frontmatter->>'visibility' IS DISTINCT FROM 'private';
      ELSE INSERT INTO spy.seen SELECT fact FROM public.facts WHERE id = (to_jsonb(NEW)->>'id')::bigint AND ((fact LIKE '%to leave quietly' AND source_markdown_slug <> 'notes/loose') OR (fact = 'Lives in Rome' AND entity_slug = 'people/gil-example' AND source_markdown_slug <> 'memory/unattributed')) AND visibility = 'world' AND expired_at IS NULL; END IF;
      INSERT INTO spy.seen SELECT p.slug || ': ' || v.compiled_truth FROM public.page_versions v JOIN public.pages p ON p.id = v.page_id WHERE v.compiled_truth LIKE '%hushed%' AND NOT (p.slug = 'notes/opened' AND v.compiled_truth LIKE '%draft%') AND v.frontmatter->>'visibility' IS DISTINCT FROM 'private'
        AND p.deleted_at IS NULL AND p.frontmatter->>'visibility' IS DISTINCT FROM 'private' AND NOT p.frontmatter ? 'derived_from';
      RETURN NULL; END $$`);
    for (const table of ['pages', 'facts', 'page_versions']) await e.executeRaw(`CREATE CONSTRAINT TRIGGER spy AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION spy.look()`);
  };

  test('what was deleted, restored, replaced or moved on the Rust engine comes back whole, and nothing private is open for a moment', async () => {
    const home = await brain();
    const facts = (...rows: string[]) => `## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n${rows.map((r, i) => `| ${i + 1} | ${r} |`).join('\n')}\n<!--- gbrain:facts:end -->\n`;
    await inOld(home, async e => {
      const page = (source: string, slug: string, truth: string, fields = {}, isDeleted = false) => e.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, trust_tier, chunker_version, deleted_at)
        VALUES ($1, $2, 'note', $2, $3, '', $4::text::jsonb, 'agent_written', 4, CASE WHEN $5::boolean THEN now() END)`, [source, slug, truth, JSON.stringify(fields), isDeleted]);
      await page('default', 'notes/draft', 'The old draft.', {}, true);
      for (const i of [1, 2, 3, 4, 5, 6]) {
        await page('default', `notes/origin${i}`, `The origin ${i}.`, { visibility: 'private' });
        await page('default', `notes/from${i}`, `Made from the origin ${i}.`, { derived_from: `notes/origin${i}` });
      }
      // It's stored in pieces, and private until both are gone.
      await e.executeRaw(`UPDATE pages SET frontmatter = '{"derived_from": ["notes/origin5", "notes/origin6"]}' WHERE (source_id, slug) = ('default', 'notes/long')`);
      await page('default', 'notes/shift', 'It goes away twice.');
      for (const source of ['default', 'work', 'desk']) await page(source, 'notes/swap', `It began in ${source}.`);
      await page('default', 'notes/onto', 'It goes to the desk.');
      await page('default', 'notes/emptied', 'All of this goes.');
      await page('desk', 'notes/onto', 'A deleted one lies there.', {}, true);
      await e.executeRaw("INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter) SELECT id, 'What it said before.', '', '{}' FROM pages WHERE (source_id, slug) = ('desk', 'notes/onto')");
      const about = [['Works at Acme', 'world', 'dana'], ['Likes tea', 'world', 'dana'], ['Likes tea', 'private', 'finn']] as const;
      await page('default', 'memory/unattributed', facts(...about.map(([claim, visibility, who]) => `${claim} | fact | 0.9 | ${visibility} | medium |  |  | chat |  | people/${who}-example`)));
      for (const [i, [claim, visibility, who]] of about.entries()) await e.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence, row_num) VALUES ('default', $1, $2, 'fact', $3, 'chat', 'memory/unattributed', 0.9, $4)", [`people/${who}-example`, claim, visibility, i + 1]);
      // Somebody added all of these, and says less, or something else, on the Rust engine.
      const club = ['Meets on Monday', 'Meets in Austin', 'Meets in Paris'];
      await page('default', 'notes/club', `The club.\n\n${facts(...club.map(claim => `${claim} | fact | 0.9 | world | medium |  |  | chat | `)).replace(' entity |', '').replace('---|\n', '\n')}`);
      for (const [i, claim] of club.entries()) await e.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence, row_num) VALUES ('default', 'notes/club', $1, 'fact', 'world', 'chat', 'notes/club', 0.9, $2)", [claim, i + 1]);
      // GBrain read this one from the page.
      await page('default', 'notes/depot', 'The depot has 17 trucks.\n\nIt opens early.');
      await e.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_session, source_markdown_slug, confidence, row_num) VALUES ('default', 'notes/depot', 'The depot has 17 trucks', 'fact', 'world', 'mcp:put_page', 'put_page:notes/depot', 'notes/depot', 0.9, 1)");
      await watch(e);
      // Only the coordinator may write here.
      await e.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    });
    const over = await move(home);
    expect(over.code, over.err).toBe(0);
    const { on, put, edit, remove } = rust(home);
    await edit('people/alice-example', t => t.replace('Alice works at Acme.', 'Alice works at Acme, still.'));
    await remove('people/alice-example');
    await on('restore_page', { slug: 'people/alice-example', source_id: 'default' });
    await edit('people/alice-example', t => `${t}\nShe came back.\n`);
    await edit('people/held', t => t.replace('Zed works at Acme.', 'Zed works at Acme, too.'));
    await put('notes/draft', '# Draft\n\nThe new draft.\n');
    await remove('notes/draft');
    await goTo(home, 'notes/origin1', 'default', 'work');
    await remove('notes/origin2', { purge: true, force: true });
    await edit('notes/origin3', t => t.replace(/visibility: .*/, 'visibility: world'));
    await remove('notes/origin4');
    await put('notes/again', '# Again\n\nA draft that was open once.\n');
    await edit('notes/again', makePrivate);
    await edit('notes/again', t => t.replace('open once', 'closed'));
    await edit('notes/again', t => t.replace(/visibility: .*/, 'visibility: world'));
    await remove('notes/again');
    await put('notes/again', '# Agenda\n\nFor everybody.\n');
    await remove('notes/origin5', { purge: true, force: true });
    await goTo(home, 'notes/origin6', 'default', 'work');
    await goTo(home, 'notes/shift', 'default', 'desk');
    await remove('notes/shift', {}, 'desk');
    await put('notes/shift', '# Shift\n\nAnother one.\n', 'desk');
    await goTo(home, 'notes/swap', 'desk', 'bench');
    await goTo(home, 'notes/swap', 'work', 'desk');
    await goTo(home, 'notes/swap', 'default', 'work');
    await goTo(home, 'notes/swap', 'bench', 'default');
    await goTo(home, 'notes/onto', 'default', 'desk');
    await goTo(home, 'notes/plan', 'hers', 'default');
    await edit('notes/emptied', t => t.replace('All of this goes.', ''), 'default', { allow_empty: true });
    await edit('notes/depot', t => t.replace('17 trucks', '19 trucks'));
    await edit('notes/club', t => t.replace(/\| \d+ \| Meets in Austin .*\n/, '').replace('Meets on Monday', 'Meets on Tuesday'));
    await edit('memory/unattributed', t => t.replace('people/dana-example', 'people/erin-example'));
    const inRome = (row: string, i: number, who: string) => row.replace(/\| \d+ \|/, `| ${i} |`).replace('Likes tea', 'Lives in Rome').replace('dana', who);
    const tea = /\| \d+ \| Likes tea .*dana-example \|\n/;
    // One about Gil is private, and stays that. Whoever writes the same into the file for all has a fact of his own.
    await on('remember', { source_id: 'default', entity: 'people/gil-example', fact: 'Lives in Rome', provenance: 'chat', visibility: 'private' });
    await edit('memory/unattributed', t => t.replace(tea, row => row + inRome(row, 8, 'hal') + inRome(row, 9, 'gil')));
    await on('remember', { source_id: 'default', fact: 'Somebody lives in Austin', provenance: 'chat' });

    const { code, err } = await back(home);
    expect(code, err).toBe(0);
    expect(await sql(home, 'SELECT DISTINCT what FROM spy.seen')).toEqual([]);
    expect(await sql(home, 'SELECT enabled FROM persistence_brain')).toEqual([{ enabled: true }]);
    const pages = await sql(home, "SELECT source_id, slug, compiled_truth || timeline AS text, frontmatter->>'visibility' AS visibility, deleted_at IS NOT NULL AS deleted FROM pages");
    const page = (slug: string, source = 'default') => pages.find(p => p.slug === slug && p.source_id === source)!;
    expect(page('people/alice-example')).toMatchObject({ deleted: false, text: expect.stringContaining('She came back.') });
    expect(await sql(home, "SELECT fact, visibility FROM facts WHERE fact LIKE '%to leave quietly' AND expired_at IS NULL AND entity_slug IN ('people/alice-example', 'people/held') ORDER BY fact")).toEqual(['Alice', 'Zed'].map(who => ({ fact: `${who} wants to leave quietly`, visibility: 'private' })));
    expect(await sql(home, "SELECT active FROM takes WHERE claim = 'Alice will go' AND holder = 'bob'")).toEqual([{ active: true }]);
    expect(page('notes/emptied').text.trim()).toBe('');
    expect(page('notes/draft')).toMatchObject({ deleted: true, text: expect.stringContaining('The new draft.') });
    for (const i of [1, 2]) expect(page(`notes/from${i}`), String(i)).toMatchObject({ deleted: false, visibility: 'private' });
    // What these were made from is still here and closes them, so they have no mark of their own, as before.
    for (const i of [3, 4]) expect(page(`notes/from${i}`), String(i)).toMatchObject({ deleted: false, visibility: null });
    expect(await inOld(home, async e => {
      await readHonorAliases(e);
      return e.executeRaw(`SELECT p.slug FROM pages p WHERE p.slug LIKE 'notes/from%' AND ${privacyPartSql('p')}`);
    })).toEqual([]);
    expect([page('notes/origin1', 'work').visibility, page('notes/origin2'), page('notes/origin3').visibility, page('notes/origin4').deleted]).toEqual(['private', undefined, 'private', true] as never);
    expect([page('notes/long').visibility, page('notes/origin5'), page('notes/origin6'), page('notes/origin6', 'work').visibility]).toEqual(['private', undefined, undefined, 'private'] as never);
    expect([page('notes/shift').deleted, page('notes/shift', 'desk')]).toEqual([true, expect.objectContaining({ deleted: false, text: expect.stringContaining('Another one.') })] as never);
    // What the deleted page there said is with the one that has its name now, for the owner.
    expect(await sql(home, "SELECT DISTINCT v.compiled_truth AS text, v.frontmatter->>'visibility' AS visibility FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE (p.source_id, p.slug) = ('desk', 'notes/onto') AND v.compiled_truth NOT LIKE 'It goes%' ORDER BY 1")).toEqual(['A deleted one lies there.', 'What it said before.'].map(text => ({ text, visibility: 'private' })));
    expect(['default', 'work', 'desk'].map(source => page('notes/swap', source).text)).toEqual(['desk', 'default', 'work'].map(was => expect.stringContaining(`It began in ${was}.`)));
    expect([page('notes/onto'), page('notes/onto', 'desk')]).toEqual([undefined, expect.objectContaining({ deleted: false, text: expect.stringContaining('It goes to the desk.') })] as never);
    expect([page('notes/plan', 'hers'), page('notes/plan').visibility]).toEqual([undefined, 'private'] as never);
    expect(await sql(home, "SELECT entity_slug AS who, fact, visibility FROM facts WHERE source_markdown_slug = 'memory/unattributed' AND expired_at IS NULL ORDER BY fact, who")).toEqual([['people/dana-example', 'Likes tea', 'world'], ['people/finn-example', 'Likes tea', 'private'], ['people/gil-example', 'Lives in Rome', 'world'], ['people/hal-example', 'Lives in Rome', 'world'], [null, 'Somebody lives in Austin', 'world'], ['people/erin-example', 'Works at Acme', 'world']].map(([who, fact, visibility]) => ({ who, fact, visibility })) as never);
    expect(await sql(home, "SELECT visibility FROM facts WHERE entity_slug = 'people/gil-example' AND source_markdown_slug <> 'memory/unattributed' AND expired_at IS NULL")).toEqual([{ visibility: 'private' }]);
    expect(await sql(home, "SELECT fact FROM facts WHERE source_markdown_slug = 'notes/club' AND expired_at IS NULL ORDER BY fact")).toEqual(['Meets in Paris', 'Meets on Tuesday'].map(fact => ({ fact })));
    expect(page('notes/club').text).not.toMatch(/Meets (in Austin|on Monday)/);
    expect(err).not.toMatch(/notes\/(club|depot)/);
    expect(await sql(home, "SELECT fact FROM facts WHERE source_markdown_slug = 'notes/depot' AND expired_at IS NULL")).toEqual([{ fact: 'The depot has 17 trucks' }]);
    // Postgres opens no page by a mere save, so it's named.
    expect(err).toContain('default/notes/origin3: it is open there and private here');
    const texts = await sql(home, "SELECT v.compiled_truth AS text, v.frontmatter->>'visibility' AS visibility FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug = 'notes/again'");
    expect(page('notes/again')).toMatchObject({ visibility: null, text: expect.stringContaining('For everybody.') });
    for (const text of ['open once', 'closed']) expect(texts.filter(v => v.text.includes(text)).length, text).toBeGreaterThan(0);
    expect(texts.filter(v => /open once|closed/.test(v.text) && v.visibility !== 'private')).toEqual([]);
    expect(await sql(home, "SELECT id FROM sources WHERE id = 'moved-back-aside'")).toEqual([]);
  }, 300_000);

  test('what was hidden only by its origin or its page stays hidden when it goes elsewhere or another page gets its name', async () => {
    const home = await brain();
    await inOld(home, async e => {
      // As an agent saves them, so a later save may open them again.
      await e.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'agent_written', true)");
        for (const [source, slug, fields, isDeleted] of [['default', 'notes/source', { visibility: 'private' }, false], ['default', 'notes/vault', { derived_from: 'notes/source' }, false], ['default', 'notes/summary', { derived_from: 'notes/source' }, true],
          ['default', 'notes/opened', { visibility: 'private' }, false]] as const) {
          await tx.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, chunker_version, deleted_at) VALUES ($1, $2, 'note', $2, 'A hushed text.', '', $3::text::jsonb, 4, CASE WHEN $4::boolean THEN now() END)`, [source, slug, JSON.stringify(fields), isDeleted]);
          await tx.executeRaw("INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter) SELECT id, 'A hushed draft.', '', frontmatter - 'visibility' FROM pages WHERE (source_id, slug) = ($1, $2)", [source, slug]);
        }
      });
      await watch(e);
    });
    const over = await move(home);
    expect(over.code, over.err).toBe(0);
    const { put, edit } = rust(home);
    await goTo(home, 'notes/vault', 'default', 'work');
    await put('notes/summary', '---\nvisibility: world\n---\n# Summary\n\nFor everybody.\n');
    await edit('notes/opened', t => t.replace(/visibility: .*/, 'visibility: world').replace('A hushed text.', 'For everybody.'));
    const { code, err } = await back(home);
    expect(code, err).toBe(0);
    expect(await sql(home, 'SELECT DISTINCT what FROM spy.seen')).toEqual([]);
    expect(await sql(home, "SELECT source_id, slug, frontmatter->>'visibility' AS visibility FROM pages WHERE slug IN ('notes/vault', 'notes/summary', 'notes/opened') ORDER BY slug")).toEqual([['default', 'notes/opened', 'world'], ['default', 'notes/summary', 'world'], ['work', 'notes/vault', 'private']].map(([source_id, slug, visibility]) => ({ source_id, slug, visibility })) as never);
    // An older text that was open by itself is open again with its page, there and here.
    const drafts = await sql(home, "SELECT DISTINCT p.slug, v.compiled_truth AS text, v.frontmatter->>'visibility' AS visibility FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE v.compiled_truth LIKE '%hushed%' AND p.slug IN ('notes/opened', 'notes/summary') ORDER BY 1, 2");
    expect(drafts).toEqual([['notes/opened', 'A hushed draft.', null], ['notes/opened', 'A hushed text.', 'private'], ['notes/summary', 'A hushed draft.', 'private'], ['notes/summary', 'A hushed text.', 'private']].map(([slug, text, visibility]) => ({ slug, text, visibility })) as never);
  }, 300_000);

  test('a gbrain that was running all along saves nothing in the old brain, and says why', async () => {
    const home = await brain();
    const agent = await served(home);
    try {
      expect(JSON.stringify(await agent.call('get_page', { slug: 'people/alice-example' }))).toContain('Alice works at Acme.');
      const over = await move(home);
      if (!url) {
        // It has the brain's folder for itself, so the move says so and does nothing.
        expect([over.code, configOf(home).engine, existsSync(folder(home))], over.err).toEqual([1, 'pglite', false]);
        return;
      }
      expect(over.code, over.err).toBe(0);
      const before = await everything(home);
      const refused = JSON.stringify([
        await agent.call('put_page', { slug: 'notes/lost', content: '# Lost\n\nNobody would find this.\n', request_id: 'lost-1' }),
        await agent.call('remember', { fact: 'Alice sails', entity: 'people/alice-example', provenance: 'chat', request_id: 'lost-2' }),
      ]);
      expect(refused.match(/This was not saved\./g)?.length ?? 0, refused).toBeGreaterThanOrEqual(2);
      expect(refused).not.toContain('may have partly run');
      expect(refused).not.toContain(home);
      expect(JSON.stringify(await agent.call('get_page', { slug: 'people/alice-example' }))).toContain('Alice works at Acme.');
      expect(JSON.stringify(await agent.call('search', { query: 'lighthouse Acme' }))).not.toContain('brain_moved');
      expect(await everything(home)).toEqual(before);
    } finally { await agent.end(); }
  }, 300_000);

  test('what the old brain doesn\'t take is named, and nobody goes back without saying so', async () => {
    const table = (claim: string, visibility: string, more = '') => `\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${claim} | fact | 0.9 | ${visibility} | medium |  |  | chat |  |\n${more}<!--- gbrain:facts:end -->\n`;
    const home = await brain();
    await inOld(home, async e => {
      await e.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, trust_tier, chunker_version) VALUES ('default', 'notes/twice', 'note', 'Twice', $1, '', '{}', 'agent_written', 4)", [`Nothing in it.\n${table('Zoe plans to leave quietly', 'private')}`]);
      await e.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence, row_num) VALUES ('default', 'notes/twice', 'Zoe plans to leave quietly', 'fact', 'private', 'chat', 'notes/twice', 0.9, 1)");
      await e.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, trust_tier, chunker_version) VALUES ('hers', 'notes/torn', 'note', 'Torn', 'Only hers.', '', '{}', 'agent_written', 4), ('hers', 'notes/shreds', 'note', 'Shreds', 'Only hers.', '', '{}', 'agent_written', 4)");
      await watch(e);
    });
    expect((await move(home)).code).toBe(0);
    const { on, put, edit, remove } = rust(home);
    await put('notes/nul', '# Nul\n\nWindows can\'t have a file of this name.\n');
    await edit('notes/nul', t => `${t}\nNo folder of it either.\n`);
    await on('remember', { source_id: 'default', entity: 'notes/nul', fact: 'Zoe looks for a flat', provenance: 'chat', visibility: 'private' });
    await put('notes/new', '# New\n\nThe first text.\n');
    await goTo(home, 'notes/torn', 'hers', 'default');
    await edit('notes/torn', x => `${x}\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind |\n|---|---|---|\n| 1 | Torn |\n<!--- gbrain:facts:end -->\n`);
    await goTo(home, 'notes/shreds', 'hers', 'default');
    await edit('notes/shreds', x => `${x}\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind |\n|---|---|---|\n| 1 | Torn |\n<!--- gbrain:facts:end -->\n`);
    await remove('notes/shreds');
    await put('notes/loose', '# Loose\n\nNothing in it.\n');
    await on('remember', { source_id: 'default', entity: 'notes/loose', fact: 'Zoe plans to leave quietly', provenance: 'chat', visibility: 'private' });
    // Another one says the same for all. That's his, and the private one stays private.
    await edit('notes/loose', x => x + table('Zoe plans to leave quietly', 'world', 'A line between.\n'));
    // It came with that private fact, and now a second table calls it open.
    await edit('notes/twice', x => `${x}\n<!-- timeline -->\n${table('Zoe plans to leave quietly', 'world')}`);
    const { code, err } = await back(home, ['--only-if-same']);
    expect([code, configOf(home).engine], err).toEqual([1, 'rust-next']);
    expect(err).toContain("default/notes/nul: this brain doesn't take it");
    expect(err).toContain("default/notes/torn: this brain doesn't take it");
    expect(await sql(home, 'SELECT DISTINCT what FROM spy.seen')).toEqual([]);
    expect(await sql(home, "SELECT source_id, frontmatter->>'visibility' AS visibility FROM pages WHERE slug IN ('notes/torn', 'notes/shreds')")).toEqual([1, 2].map(() => ({ source_id: 'default', visibility: 'private' })));
    expect(err).toContain("default/notes/twice: this brain doesn't take it: its facts table can't be read whole, and has a private fact");
    expect(err).toContain('default/notes/loose: its text differs');
    expect((await back(home, ['--discard'])).err).toContain('gbrain engine back had begun before');
    // It's still the brain in use, and what is saved now comes back too.
    await remove('notes/new', { purge: true, force: true });
    await put('notes/newer', '# Newer\n\nSaved after the first try.\n');
    const done = await back(home);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain('except for the');
    const list = readFileSync(join(home, '.gbrain', 'moved-back', 'held.md'), 'utf8');
    // A private fact about an open page stands on a private page of its own, and that one is taken.
    expect(await sql(home, "SELECT entity_slug, visibility FROM facts WHERE fact = 'Zoe looks for a flat' AND expired_at IS NULL")).toEqual([{ entity_slug: 'notes/nul', visibility: 'private' }]);
    expect(await sql(home, "SELECT visibility, source_markdown_slug = 'notes/loose' AS in_file FROM facts WHERE entity_slug = 'notes/loose' AND expired_at IS NULL ORDER BY 1")).toEqual([{ visibility: 'private', in_file: false }, { visibility: 'world', in_file: true }]);
    for (const slug of ['notes/nul', 'notes/torn', 'notes/twice']) expect([list, done.err].every(x => x.includes(`default/${slug}: this brain doesn't take it`)), slug).toBe(true);
    const [nul, older] = ['nul.md', 'nul.before-1.md'].map(name => readFileSync(join(home, '.gbrain', 'moved-back', 'default', 'notes', name), 'utf8'));
    expect(nul).toContain('No folder of it either.');
    expect([older!.includes('Windows can\'t have'), older!.includes('No folder')]).toEqual([true, false]);
    expect((await sql(home, "SELECT slug FROM pages WHERE slug LIKE 'notes/new%' OR slug = 'notes/nul' ORDER BY 1")).map(p => p.slug)).toEqual(['notes/newer']);
  }, 300_000);

  test('whoever reads less on the Rust engine reads no more in the old brain, and outside text stays that', async () => {
    const home = await brain();
    await sql(home, "DELETE FROM config WHERE key = 'trust.read_policy'");
    expect((await move(home)).code).toBe(0);
    const { put, edit } = rust(home);
    const change = async (...changes: Row[]) => {
      writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
      writeFileSync(join(home, 'vectors.jsonl'), '');
      const p = Bun.spawn([PROGRAM, 'load', folder(home), '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore', stderr: 'inherit' });
      expect(await p.exited).toBe(0);
    };
    await change({ PutSource: { id: 'work', owner_only: true } }, { PutSource: { id: 'desk', owner_only: true, readers: ['bob'], all_private: true } }, { PutSource: { id: 'added' } }, { PutSource: { id: 'diary', owner_only: true } }, { PutSource: { id: 'theirs', readers: ['bob'] } }, { PutSource: { id: 'shelf', readers: ['owner'] } }, { PutMember: { id: 'bob', email: 'bob@example.com', disabled: true } }, { PutMember: { id: 'zoe' } });
    await edit('notes/outside', t => `${t}\nMore of it.\n`);
    await put('notes/plain', '# Plain\n\nMine.\n');
    await put('notes/clip', '---\ntrust_tier: external_untrusted\n---\n# Clip\n\nFrom a site.\n');
    const { code, err } = await back(home);
    expect(code, err).toBe(0);
    for (const name of ['work', 'desk', 'added', 'diary', 'theirs', 'shelf', 'bob', 'zoe']) expect(err).toMatch(new RegExp(`^  ${name}: `, 'm'));
    const sources = new Map((await sql(home, "SELECT id, config, ARRAY(SELECT member_id FROM access_member_sources m WHERE m.source_id = s.id) AS readers FROM sources s")).map(x => [x.id, x]));
    // Bob's name is still at some of them, and `owner_only` counts for him too.
    for (const id of ['work', 'desk', 'theirs', 'shelf']) expect(sources.get(id), id).toMatchObject({ config: { owner_only: true } });
    expect(sources.get('added')).toMatchObject({ config: { federated: true }, readers: [] });
    expect(sources.get('diary')).toMatchObject({ config: { federated: false } });
    expect(await sql(home, "SELECT id FROM access_members WHERE disabled_at IS NOT NULL OR id = 'zoe' ORDER BY id")).toEqual([{ id: 'bob' }, { id: 'charlie-example' }]);
    expect(await sql(home, "SELECT slug, trust_tier FROM pages WHERE slug IN ('notes/clip', 'notes/outside') ORDER BY slug")).toEqual([{ slug: 'notes/clip', trust_tier: 'external_untrusted' }, { slug: 'notes/outside', trust_tier: 'external_untrusted' }]);
  }, 300_000);
});
