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
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FATES } from '../../src/core/brain-copy/tables.ts';
import { ask, rustNextConfig } from '../../src/cli/rust-next/client.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { LATEST_VERSION } from '../../src/core/migrate.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { fillBrain } from './brain-with-everything.ts';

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
    const engine = await open(home);
    try {
      await engine.executeRaw('DROP SCHEMA public CASCADE');
      await engine.executeRaw('CREATE SCHEMA public');
    } finally { await engine.disconnect(); }
    await inOld(home, async e => { await e.initSchema(); await fillBrain(e); });
  } else cpSync(filled, join(home, 'old'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') }), rust_next_bin: PROGRAM, search: { mode: 'balanced' } }));
  return home;
}
const move = (home: string, killAfter?: number) => gbrain(home, ['engine', 'move', '--to', folder(home)], '', killAfter);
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
  const edit = async (slug: string, change: (text: string) => string, source_id = 'default') => {
    const page = await read(slug, source_id);
    const text = change(page.content);
    if (text === page.content) throw new Error(`nothing changed in ${slug}`);
    return on('put_page', { slug, source_id, expected_revision: page.revision, content: text });
  };
  const remove = async (slug: string, more: Row = {}, source_id = 'default') => on('delete_page', { slug, source_id, expected_revision: (await read(slug, source_id)).revision, ...more });
  return { on, read, put, edit, remove };
}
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
    expect((await gbrain(old, ['get', 'people/alice-example'])).out).toContain('Alice works at Acme.');
    expect(await everything(home)).toEqual(before);

    await work(home);
    const home2 = await back(home);
    expect([home2.code, home2.out], home2.err).toEqual([0, expect.stringContaining('is in this brain')]);
    expect(configOf(home)).toEqual(config);
    await expectTheWork(home);
    expect((await gbrain(home, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code).toBe(0);
    expect((await back(home)).err).toContain("wasn't moved");
    expect(Bun.spawnSync([PROGRAM, 'back', folder(home)]).stdout.toString()).toContain('"moved_back":true');

    // It can go over again, into another folder.
    expect((await gbrain(home, ['engine', 'move', '--to', join(home, 'r2')])).code).toBe(0);
    Bun.spawnSync([PROGRAM, 'stop', join(home, 'r2')]);
    expect((await back(home)).code).toBe(0);
    await expectTheWork(home);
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
    }
    expect((await gbrain(home, ['put', 'notes/b'], '# B\n\nSaved.\n')).code).toBe(0);
    expect((await everything(home)).facts).toEqual(before.facts);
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
    expect((await back(other, ['--discard'])).code).toBe(0);
    expect(existsSync(folder(other))).toBe(true);
    expect(await sql(other, "SELECT slug FROM pages WHERE slug = 'notes/new'")).toEqual([]);
    expect((await gbrain(other, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code).toBe(0);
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
      expect(refused).not.toContain(home);
      expect(JSON.stringify(await agent.call('get_page', { slug: 'people/alice-example' }))).toContain('Alice works at Acme.');
      expect(JSON.stringify(await agent.call('search', { query: 'lighthouse Acme' }))).not.toContain('brain_moved');
      expect(await everything(home)).toEqual(before);
    } finally { await agent.end(); }
  }, 300_000);

  test('what the old brain doesn\'t take is named, and nobody goes back without saying so', async () => {
    const home = await brain();
    expect((await move(home)).code).toBe(0);
    const { put, edit, remove } = rust(home);
    await put('notes/nul', '# Nul\n\nWindows can\'t have a file of this name.\n');
    await edit('notes/nul', t => `${t}\nNo folder of it either.\n`);
    await put('notes/new', '# New\n\nThe first text.\n');
    const { code, err } = await back(home);
    expect([code, configOf(home).engine], err).toEqual([1, 'rust-next']);
    expect(err).toContain("default/notes/nul: this brain doesn't take it");
    // It's still the brain in use, and what is saved now comes back too.
    await remove('notes/new', { purge: true, force: true });
    await put('notes/newer', '# Newer\n\nSaved after the first try.\n');
    const done = await back(home, ['--keep-beside']);
    expect(done.code, done.err).toBe(0);
    expect(readFileSync(join(home, '.gbrain', 'moved-back', 'default', 'notes', 'nul.md'), 'utf8')).toContain('Windows can\'t have');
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
    await change({ PutSource: { id: 'work', owner_only: true } }, { PutSource: { id: 'desk', owner_only: true, readers: ['bob'], all_private: true } }, { PutSource: { id: 'added' } }, { PutSource: { id: 'diary', owner_only: true } }, { PutMember: { id: 'bob', email: 'bob@example.com', disabled: true } }, { PutMember: { id: 'zoe' } });
    await edit('notes/outside', t => `${t}\nMore of it.\n`);
    await put('notes/plain', '# Plain\n\nMine.\n');
    await put('notes/clip', '---\ntrust_tier: external_untrusted\n---\n# Clip\n\nFrom a site.\n');
    const { code, err } = await back(home);
    expect(code, err).toBe(0);
    for (const name of ['work', 'desk', 'added', 'diary', 'bob', 'zoe']) expect(err).toMatch(new RegExp(`^  ${name}: `, 'm'));
    const sources = new Map((await sql(home, "SELECT id, config, ARRAY(SELECT member_id FROM access_member_sources m WHERE m.source_id = s.id) AS readers FROM sources s")).map(x => [x.id, x]));
    expect(sources.get('work')).toMatchObject({ config: { federated: false }, readers: [] });
    expect(sources.get('desk')).toMatchObject({ config: { owner_only: true } });
    expect(sources.get('added')).toMatchObject({ config: { federated: true }, readers: [] });
    expect(sources.get('diary')).toMatchObject({ config: { federated: false } });
    expect(await sql(home, "SELECT id FROM access_members WHERE disabled_at IS NOT NULL OR id = 'zoe' ORDER BY id")).toEqual([{ id: 'bob' }, { id: 'charlie-example' }]);
    expect(await sql(home, "SELECT slug, trust_tier FROM pages WHERE slug IN ('notes/clip', 'notes/outside') ORDER BY slug")).toEqual([{ slug: 'notes/clip', trust_tier: 'external_untrusted' }, { slug: 'notes/outside', trust_tier: 'external_untrusted' }]);
  }, 300_000);
});
