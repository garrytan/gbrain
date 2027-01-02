/**
 * `gbrain engine move` and `gbrain engine back` for a brain with pages that only certain readers may read, with the real engine.
 *
 * 1. Protects: what is limited to certain readers. On the Rust engine only the owner reads it, nobody reads more than before at any time, and the way back
 *    gives every page its list and every folder its rule again.
 * 2. Fails when: a member finds a page, a fact, a title or a link that was closed to him before, a list or a rule is lost or changed, or a move closes
 *    pages to their readers without having said so.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BringOver } from '../../src/commands/engine-bring-over.ts';
import { runEngineCopy } from '../../src/commands/engine-copy.ts';
import { ask, rustNextConfig } from '../../src/cli/rust-next/client.ts';
import { folderAccessFor } from '../../src/core/access/caller.ts';
import { identityFor } from '../../src/core/access/principals.ts';
import { closeForMove, markClosed, readClosed } from '../../src/core/brain-copy/closed.ts';
import { FATES } from '../../src/core/brain-copy/tables.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { RESTAMP_ALL_SQL } from '../../src/core/engine-sql/access-policy.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { labelledOnlyForSql, readHonorAliases, readPolicyFragment } from '../../src/core/search/private-visibility.ts';
import { emptyDatabase } from './empty-database.ts';
import { test } from './rust-next-part.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const root = mkdtempSync(join(tmpdir(), 'li-'));
const filled = join(root, 'filled');
let homes = 0;
type Row = Record<string, any>;
const MEMBERS = ['bob', 'dana-example', 'erin-example', 'frank-example'];
// One more, 'gina-example', is on the team but isn't let into the source with these pages, so no move takes anything from her.

async function open(home: string): Promise<BrainEngine> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') });
  return engine;
}
async function inOld<T>(home: string, what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = await open(home);
  try { return await withEngineScope(engine, () => what(engine)); } finally { await engine.disconnect(); }
}
const sql = (home: string, text: string, params: unknown[] = []) => inOld(home, e => e.executeRaw<Row>(text, params));
function envOf(home: string) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  return { ...rest, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword' };
}
async function gbrain(home: string, args: string[], stdin = '', killAfter?: number) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: envOf(home), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const kill = killAfter === undefined ? undefined : setTimeout(() => p.kill('SIGKILL'), killAfter);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(kill);
  return { out, err, code };
}
const configOf = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Row;
const folder = (home: string) => join(home, 'r');
const move = (home: string, ...more: string[]) => gbrain(home, ['engine', 'move', '--to', folder(home), ...more]);
const over = async (home: string) => { const { code, out, err } = await move(home, '--limited-as-private'); expect([code, err], out).toEqual([0, expect.any(String)]); return out + err; };
const back = (home: string, killAfter?: number) => gbrain(home, ['engine', 'back'], '', killAfter);
const returns = async (home: string) => { const { code, out, err } = await back(home); expect([code, err], out).toEqual([0, expect.any(String)]); return out + err; };

/** A page for each way of being limited. Alice owns the brain and is among the readers of each, or it wouldn't move. What it says has its slug in it, so that a search for the slug's word finds it. */
const PAGES: Array<[slug: string, type: string, fields: Row]> = [
  ['notes/open', 'note', {}],
  ['notes/for-bob', 'note', { readable_by: ['member:bob', 'member:alice'], score: 1.5 }],
  ['notes/for-dana', 'note', { readable_by: ['member:dana-example', 'member:alice'] }],
  ['notes/for-team', 'note', { readable_by: ['group:team'] }],
  ['notes/for-nobody', 'note', { readable_by: ['member:alice'] }],
  ['notes/goes-to-shelf', 'note', { readable_by: ['group:team'] }],
  ['notes/for-erin', 'note', { readable_by: ['member:erin-example', 'member:dana-example', 'member:alice'] }],
  ['notes/world-for-bob', 'note', { visibility: 'world', readable_by: ['member:bob', 'member:alice'] }],
  ['notes/secret-for-bob', 'note', { visibility: 'private', readable_by: ['member:bob', 'member:alice'] }],
  ['notes/secret', 'note', { visibility: 'private' }],
  ['board/minutes', 'note', {}],
  ['board/for-dana', 'note', { readable_by: ['member:dana-example', 'member:alice'] }],
  ['board/inner/plan', 'note', {}],
  ['board/unchanged', 'note', { readable_by: ['member:bob', 'member:alice'] }],
  ['partners/deal', 'note', {}],
  ['page/ruled', 'note', {}],
  ['atoms/from-board', 'atom', { source_slug: 'board/minutes' }],
  ['notes/retold', 'note', { derived_from: ['notes/for-bob'] }],
  ['notes/goes', 'note', { readable_by: ['member:bob', 'member:alice'] }],
  ['notes/from-goes', 'note', { derived_from: ['notes/goes'] }],
  ['board/idea', 'concept', {}],
];
/** Of its two facts one is for the owner alone: the first says so in the page, the second only in its row. */
const FENCED = `

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | The zeppelin is sold | fact | 0.9 | world | medium | 2026-01-01 |  | test |  |
| 2 | The zeppelin is stolen | fact | 0.9 | private | medium | 2026-01-01 |  | test |  |
| 3 | The zeppelin is burnt | fact | 0.9 | world | medium | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;
const WITH_FACTS = ['notes/for-nobody', 'notes/for-dana', 'board/minutes', 'notes/open'];
const RULES: Array<[id: string, prefix: string, readers: string[]]> = [['board', 'board/', ['member:bob', 'member:dana-example', 'member:alice']], ['inner', 'board/inner/', ['member:dana-example', 'member:alice']], ['partners', 'partners/', ['group:team']], ['one', 'page/ruled', ['member:bob', 'member:erin-example', 'member:alice']]];
const wordOf = (slug: string) => `zz${slug.replace(/[^a-z]/g, '')}`;
const textOf = (slug: string) => `# About ${slug}\n\nIt says ${wordOf(slug)}. See [[notes/open]].\n${WITH_FACTS.includes(slug) ? FENCED : ''}`;

async function fill(e: BrainEngine): Promise<void> {
  const run = (text: string, params: unknown[] = []) => e.executeRaw<Row>(text, params);
  await run("INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  await run("INSERT INTO access_members (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob'), ('dana-example', NULL), ('erin-example', NULL), ('frank-example', NULL), ('gina-example', NULL)");
  await run("UPDATE access_members SET labelled_only = true WHERE id = 'erin-example'");
  await run("INSERT INTO access_groups (id) VALUES ('team')");
  await run("INSERT INTO access_group_members (group_id, member_id) VALUES ('team', 'alice'), ('team', 'bob'), ('team', 'frank-example'), ('team', 'gina-example')");
  await run("INSERT INTO sources (id, name, config) VALUES ('desk', 'desk', '{\"federated\": true}'), ('shelf', 'shelf', '{\"federated\": true}')");
  await run("INSERT INTO access_member_sources (member_id, source_id) SELECT m, s FROM unnest(ARRAY['bob', 'dana-example', 'erin-example', 'frank-example']) m, unnest(ARRAY['desk', 'shelf']) s UNION ALL SELECT 'gina-example', 'shelf'");
  await run("INSERT INTO access_policy_state (source_id) VALUES ('desk')");
  for (const [id, prefix, readers] of RULES) await run("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('desk', $1, $2, $3::text[], 1)", [id, prefix, readers]);
  for (const [slug, type, fields] of PAGES) {
    const [row] = await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, trust_tier, chunker_version) VALUES ('desk', $1, $2, $3, $4, '', $5::text::jsonb, md5($4), 'agent_written', 4) RETURNING id`, [slug, type, `About ${slug}`, textOf(slug), JSON.stringify(fields)]);
    await run("INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, $2, 'compiled_truth')", [row!.id, textOf(slug)]);
    await run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence) VALUES ('desk', $1, $2, 'fact', 'world', 'chat', $1, 0.9)", [slug, `A fact with ${wordOf(slug)}`]);
  }
  for (const slug of WITH_FACTS) for (const [i, [claim, visibility]] of [['sold', 'world'], ['stolen', 'private'], ['burnt', 'private']].entries()) {
    await run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, confidence, valid_from) VALUES ('desk', $1, $2, 'fact', $3, 'test', $1, $4, 0.9, '2026-01-01Z')", [slug, `The zeppelin is ${claim}`, visibility, i + 1]);
  }
  await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT f.id, t.id, 'mentions', '', 'markdown' FROM pages f, pages t WHERE f.source_id = 'desk' AND t.slug = 'notes/open' AND f.slug <> t.slug");
}
async function brain(more?: (e: BrainEngine) => Promise<void>): Promise<string> {
  const home = join(root, `h${++homes}`);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  if (url) {
    await emptyDatabase(url);
    await inOld(home, async e => { await e.initSchema(); await fill(e); });
  } else cpSync(filled, join(home, 'old'), { recursive: true });
  if (more) await inOld(home, more);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, 'old') }), rust_next_bin: PROGRAM, search: { mode: 'balanced' } }));
  return home;
}

type Reads = Record<string, string[]>;
/** Which pages each member reads in the old brain, by its own rule for reading. */
const readsInOld = (home: string) => inOld(home, async e => {
  await readHonorAliases(e);
  const all: Reads = {};
  for (const member of MEMBERS) {
    const groups = (await e.executeRaw<Row>('SELECT group_id FROM access_group_members WHERE member_id = $1', [member])).map(g => g.group_id as string);
    const identity = identityFor(member, groups), { satisfiedRuleIds } = await folderAccessFor(e, identity);
    const [{ labelled }] = await e.executeRaw<Row>('SELECT labelled_only AS labelled FROM access_members WHERE id = $1', [member]) as [Row];
    all[member] = (await e.executeRaw<Row>(`SELECT p.slug FROM pages p WHERE p.source_id = 'desk' AND p.deleted_at IS NULL AND ${readPolicyFragment('p', identity, true, satisfiedRuleIds)} ${labelled ? `AND ${labelledOnlyForSql('p', [identity], satisfiedRuleIds)}` : ''} ORDER BY p.slug COLLATE "C"`)).map(p => p.slug);
  }
  return all;
});
const limits = (home: string) => sql(home, `SELECT slug, frontmatter->'readable_by' AS list, frontmatter->>'visibility' AS visibility, page_readers AS readers, folder_rule_ids AS rules, compiled_truth AS text FROM pages WHERE source_id = 'desk' ORDER BY slug COLLATE "C"`);
const factsOf = async (home: string) => (await sql(home, 'SELECT source_markdown_slug AS slug, fact, visibility FROM facts WHERE expired_at IS NULL')).map(f => [f.slug, f.fact, f.visibility]).sort();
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

function rust(home: string) {
  const config = rustNextConfig(configOf(home) as never);
  let n = 0;
  const as = (caller: Row, name: string, params: Row) => ask(config, { op: 'do', caller, key: { program: 'gbrain' }, name, params: { ...(name === 'get_page' ? {} : { request_id: `l${homes}-${++n}` }), ...params } }) as Promise<{ answer?: Row }>;
  const on = async (name: string, params: Row): Promise<Row> => {
    const said = await as({ local: true }, name, params);
    if (!said.answer) throw new Error(`${name} ${JSON.stringify(params)}: ${JSON.stringify(said)}`);
    return said.answer;
  };
  const read = (slug: string) => on('get_page', { slug, source_id: 'desk', include_content: true });
  const put = (slug: string, content: string) => on('put_page', { slug, source_id: 'desk', content });
  const edit = async (slug: string, change: (text: string) => string) => {
    const page = await read(slug), text = change(page.content);
    if (text === page.content) throw new Error(`nothing changed in ${slug}`);
    return on('put_page', { slug, source_id: 'desk', expected_revision: page.revision, content: text });
  };
  const remove = async (slug: string, more: Row = {}) => on('delete_page', { slug, source_id: 'desk', expected_revision: (await read(slug)).revision, ...more });
  return { as, on, read, put, edit, remove };
}
/** What each member gets on the Rust engine: by asking for each page, and by searching, listing and recalling. */
async function readsOnRust(home: string, slugs: string[]): Promise<Reads> {
  const { as } = rust(home);
  const all: Reads = {};
  for (const member of MEMBERS) {
    all[member] = [];
    for (const slug of slugs) if ((await as({ member }, 'get_page', { slug, source_id: 'desk', include_content: true })).answer) all[member].push(slug);
    all[member].sort();
  }
  return all;
}
/** Whatever somebody gets told on the Rust engine without naming a page: by searching, recalling and listing, and by looking who links to an open page. */
async function toldOnRust(home: string, member: string | null, slugs: string[]): Promise<string> {
  const config = rustNextConfig(configOf(home) as never), caller = member === null ? { local: true } : { member };
  const all: unknown[] = [await ask(config, { op: 'recall', caller, ask: { limit: 100 } })];
  for (const slug of slugs) {
    const { query: _q, ...found } = await ask(config, { op: 'query', caller, ask: { text: wordOf(slug), mode: 'keyword', limit: 50, offset: 0, kinds: [], column: '' } }) as Row;
    all.push(found);
  }
  for (const args of [['list', '--limit', '100'], ['backlinks', 'notes/open', '--source', 'desk']]) all.push((await gbrain(home, [...args, ...(member === null ? [] : ['--as', member])])).out);
  return JSON.stringify(all);
}
/** The pages that somebody was told something of. */
const heardOf = async (home: string, member: string | null, slugs: string[]) => {
  const said = await toldOnRust(home, member, slugs);
  return slugs.filter(s => new RegExp(`${s}(?![\\w/-])|${wordOf(s)}\\b`).test(said)).sort();
};
const OPEN = ['notes/open'];

describe.skipIf(!PROGRAM)('a brain with pages for certain readers', () => {
  beforeAll(async () => {
    if (url) return;
    mkdirSync(filled, { recursive: true });
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(filled) });
    await engine.initSchema();
    await fill(engine);
    await engine.disconnect();
  }, 300_000);
  afterAll(() => {
    for (let i = 1; i <= homes; i++) Bun.spawnSync([PROGRAM, 'stop', folder(join(root, `h${i}`))]);
    rmSync(root, { recursive: true, force: true });
  });

  test('says who loses what and moves nothing, until the owner says so. Then it goes over and back, and every row is as it was', async () => {
    const home = await brain(), before = await everything(home), reads = await readsInOld(home);
    const asked = await move(home);
    expect(asked.code).toBe(1);
    expect(asked.err).toContain('--limited-as-private');
    expect(asked.err).toContain('erin-example may read only pages that name them');
    for (const member of MEMBERS) {
      const lost = reads[member]!.filter(s => !OPEN.includes(s)).length;
      expect(asked.err).toContain(`${member === 'bob' ? 'Bob (bob)' : member}: ${lost} page${lost === 1 ? '' : 's'}`);
    }
    expect(existsSync(folder(home))).toBe(false);
    expect(configOf(home).moved_from).toBeUndefined();
    expect(JSON.parse((await move(home, '--json')).out).limited.readers.map((r: Row) => [r.member, r.pages])).toEqual(MEMBERS.map(m => [m, reads[m]!.filter(s => !OPEN.includes(s)).length]));

    expect(await over(home)).toContain('these pages are private');
    const slugs = PAGES.map(p => p[0]);
    expect(await readsOnRust(home, slugs)).toEqual({ bob: OPEN, 'dana-example': OPEN, 'erin-example': [], 'frank-example': OPEN });
    expect(await heardOf(home, null, slugs)).toEqual([...slugs].sort());
    for (const member of MEMBERS) expect([member, await heardOf(home, member, slugs)]).toEqual([member, member === 'erin-example' ? [] : OPEN]);
    await returns(home);
    expect(await everything(home)).toEqual(before);
    expect(await readsInOld(home)).toEqual(reads);
  }, 600_000);

  test('doesn\'t go over while its owner isn\'t among the readers of a page, whatever the flag says', async () => {
    const home = await brain(async e => {
      await e.executeRaw("UPDATE pages SET frontmatter = '{\"readable_by\": [\"member:bob\"]}' WHERE slug = 'notes/for-bob'");
      await e.executeRaw("UPDATE access_rules SET readable_by = ARRAY['member:dana-example'] WHERE rule_id = 'inner'");
      await e.executeRaw(RESTAMP_ALL_SQL, ['desk']);
    });
    const closed = ['desk/board/inner/plan', 'desk/notes/for-bob', 'desk/notes/retold'], before = await everything(home);
    for (const flag of [[], ['--limited-as-private']]) {
      // As one that an earlier move closed for saves before it was stopped. What is refused now takes saves again.
      await inOld(home, e => closeForMove(e, folder(home), configOf(home) as never));
      const { code, err } = await move(home, ...flag);
      expect([code, err]).toEqual([1, expect.stringContaining('3 pages: ')]);
      expect(await inOld(home, readClosed)).toBeNull();
      for (const part of [...closed, 'gbrain access owner reads-restricted on']) expect(err).toContain(part);
      expect((JSON.parse((await move(home, ...flag, '--json')).out).closed_to_owner as string[]).sort()).toEqual(closed);
    }
    expect([existsSync(folder(home)), configOf(home).moved_from, await everything(home)]).toEqual([false, undefined, before]);
    // The way that the message names first.
    const repair = ['repair', 'visibility', '--source', 'desk', '--slug', 'notes/for-bob', '--readers', 'bob,alice'];
    const preview_hash = /--expect (\S+)/.exec((await gbrain(home, repair)).out)?.[1];
    expect(await gbrain(home, [...repair, '--apply', '--expect', String(preview_hash)])).toMatchObject({ code: 0 });
    expect(JSON.parse((await move(home, '--limited-as-private', '--json')).out).closed_to_owner).toEqual(['desk/board/inner/plan']);
    expect((await gbrain(home, ['access', 'owner', 'reads-restricted', 'on'])).code).toBe(0);
    await over(home);
  }, 600_000);

  /** A move as a process of its own, held once every table is closed and none is in use. Until then it goes on in steps so short that such a moment is found. */
  async function heldMove(home: string) {
    const it = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'engine', 'move', '--to', folder(home), '--limited-as-private'], { env: envOf(home), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const said = Promise.all([new Response(it.stdout).text(), new Response(it.stderr).text()]);
    await inOld(home, async e => {
      const until = Date.now() + 120_000, is = async () => (await readClosed(e))?.state;
      const goesOn = () => expect([it.exitCode, Date.now() < until]).toEqual([null, true]);
      while (!await is()) { goesOn(); await Bun.sleep(5); }
      for (;; await Bun.sleep(1)) {
        goesOn();
        it.kill('SIGSTOP');
        const [{ ready }] = await e.executeRaw<Row>(`SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'pages'::regclass AND tgname = 'gbrain_closed')
          AND NOT EXISTS (SELECT 1 FROM pg_locks WHERE relation = 'pages'::regclass AND pid <> pg_backend_pid()) AS ready`) as [Row];
        if (ready && await is() === 'closing') return;
        it.kill('SIGCONT');
      }
    });
    return async () => { it.kill('SIGCONT'); const [out, err] = await said; return { code: await it.exited, out, err }; };
  }

  // A PGLite brain is open in one process at a time.
  if (url) test('a second start that is refused while the first one has the brain closed leaves no brain that takes saves and is given up', async () => {
    const home = await brain();
    const goOn = await heldMove(home);
    for (const args of [['move', '--to', folder(home)], ['back'], ['back', '--discard']]) expect(await gbrain(home, ['engine', ...args])).toMatchObject({ code: 1, err: expect.stringContaining('is running here') });
    // One with a config.json of its own takes the first one for a move that was stopped.
    const other = join(root, `h${++homes}`);
    cpSync(join(home, '.gbrain', 'config.json'), join(other, '.gbrain', 'config.json'));
    const second = await gbrain(other, ['engine', 'move', '--to', folder(home)]), { code, out, err } = await goOn();
    expect([second.code, second.err]).toEqual([1, expect.stringContaining('--limited-as-private')]);
    expect([code, err], out).toEqual([1, expect.stringContaining('Another gbrain engine move')]);
    expect([await inOld(home, readClosed), configOf(home).moved_from]).toEqual([null, undefined]);
    expect((await gbrain(home, ['put', 'notes/late', '--source', 'desk'], '# Late\n\nSaved afterwards.\n')).code).toBe(0);
    await over(home);
    await returns(home);
    expect(await sql(home, "SELECT compiled_truth AS text FROM pages WHERE slug = 'notes/late'")).toEqual([{ text: expect.stringContaining('Saved afterwards.') }]);
  }, 600_000);

  if (url) test('whoever waited for another command sees what it did, also where a database keeps each transaction at one moment', async () => {
    const home = await brain(), name = new URL(url!).pathname.slice(1);
    await sql(home, `ALTER DATABASE "${name}" SET default_transaction_isolation = 'repeatable read'`);
    try {
      await inOld(home, e => inOld(home, async other => {
        expect(await e.executeRaw("SELECT current_setting('default_transaction_isolation') AS is")).toEqual([{ is: 'repeatable read' }]);
        const was = await closeForMove(e, folder(home), configOf(home) as never);
        let marks: Promise<unknown>;
        await other.transaction(async tx => {
          await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('gbrain:closed'))");
          marks = markClosed(e, { ...was, state: 'moved', of: {} }, was).then(() => 'moved', error => String(error.message));
          for (let waiting = 0; !waiting; await Bun.sleep(20)) waiting = (await tx.executeRaw("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).length;
          await tx.executeRaw('DROP FUNCTION gbrain_closed() CASCADE');
        });
        expect([await marks!, await readClosed(e)]).toEqual([expect.stringContaining('Another gbrain engine move'), null]);
      }));
    } finally {
      await sql(home, `ALTER DATABASE "${name}" RESET default_transaction_isolation`);
    }
  }, 300_000);

  test('what is saved there comes back with its readers, and nobody reads more than before', async () => {
    const home = await brain(), reads = await readsInOld(home), was = await limits(home), facts = await factsOf(home);
    await over(home);
    const { edit, put, on } = rust(home), changed = PAGES.map(p => p[0]).filter(s => s !== 'board/unchanged');
    for (const slug of changed) await edit(slug, t => t.replace('It says', 'Now it says'));
    await put('board/new', '# About board/new\n\nIt says zzboardnew.\n');
    await put('board/inner/new', '# About board/inner/new\n\nIt says zzboardinnernew.\n');
    await put('notes/new', '# About notes/new\n\nIt says zznotesnew.\n');
    await on('remember', { source_id: 'desk', entity: 'notes/for-bob', fact: 'A later fact zzlater', provenance: 'chat' });
    const slugs = [...PAGES.map(p => p[0]), 'board/new', 'board/inner/new', 'notes/new'];
    const there = ['notes/new', 'notes/open'];
    expect(await readsOnRust(home, slugs)).toEqual({ bob: there, 'dana-example': there, 'erin-example': [], 'frank-example': there });
    expect(await heardOf(home, 'bob', slugs)).toEqual(there);
    const out = await returns(home);
    expect(out).toContain('Those who read them before read the new text now');
    for (const slug of ['notes/retold', 'notes/from-goes']) expect(out).toContain(`desk/${slug}: it was made from other pages`);
    const now = await limits(home);
    const [olds, made] = [new Set(was.map(p => p.slug)), now.filter(p => !was.some(o => o.slug === p.slug))];
    // What was made from another page is hidden with it, so it doesn't open by itself.
    const derived = ['atoms/from-board', 'notes/retold', 'notes/from-goes', 'notes/secret-for-bob'];
    for (const p of now.filter(p => olds.has(p.slug))) {
      const old = was.find(o => o.slug === p.slug)!;
      expect(p.text).toContain(p.slug === 'board/unchanged' ? 'It says' : 'Now it says');
      expect([p.slug, p.list, p.readers, p.rules]).toEqual([old.slug, old.list, old.readers, old.rules]);
      if (!derived.includes(p.slug)) expect([p.slug, p.visibility]).toEqual([old.slug, old.visibility]);
    }
    expect(made.map(p => [p.slug, p.visibility, p.rules])).toEqual([['board/inner/new', 'private', expect.any(Array)], ['board/new', 'private', expect.any(Array)], ['notes/new', null, null]]);
    const after = await readsInOld(home);
    for (const member of MEMBERS) expect([member, after[member]!.filter(s => s !== 'notes/new')]).toEqual([member, reads[member]!.filter(s => !derived.includes(s))]);
    expect(await factsOf(home)).toEqual([...facts, ['notes/for-bob', 'A later fact zzlater', 'world']].sort());
    expect(await sql(home, "SELECT count(*)::int AS n FROM access_rules")).toEqual([{ n: RULES.length }]);
  }, 600_000);

  test('whatever becomes of a page there, no reader gets more than he had', async () => {
    const home = await brain(), reads = await readsInOld(home), was = await limits(home);
    await over(home);
    const { as, edit, put, on, remove } = rust(home);
    const plain = (slug: string, fields = '') => `---\ntitle: About ${slug}\n${fields}---\n\nWritten there.\n`;
    const change = async (slug: string, fields: string) => edit(slug, () => plain(slug, fields));
    await change('notes/for-bob', 'visibility: world\n');
    await change('notes/for-team', 'visibility: private\nreadable_by: ["member:dana-example"]\n');
    await change('notes/for-erin', 'visibility: private\nreadable_by: ["member:erin-example", "member:alice"]\n');
    await change('notes/world-for-bob', '');
    await change('board/idea', 'readable_by: []\n');
    await change('board/for-dana', 'visibility: private\n');
    expect((await as({ local: true }, 'put_page', { slug: 'board/minutes', source_id: 'desk', content: plain('board/minutes', 'visibility: world\n'), force: true })).answer).toBeUndefined();
    await remove('notes/for-dana', { purge: true, force: true });
    await put('notes/for-dana', plain('notes/for-dana', 'visibility: private\n'));
    await remove('notes/goes', { purge: true, force: true });
    await remove('page/ruled', { purge: true, force: true });
    await put('page/ruled', plain('page/ruled'));
    await remove('board/inner/plan');
    await remove('board/unchanged');
    await on('restore_page', { slug: 'board/unchanged', source_id: 'desk' });
    await put('notes/named-there', plain('notes/named-there', 'readable_by: ["member:bob"]\n'));
    for (const slug of ['partners/deal', 'notes/secret-for-bob', 'notes/goes-to-shelf']) {
      const seen = JSON.parse((await gbrain(home, ['pages', 'move', slug, '--from', 'desk', '--to', 'shelf', '--json'])).out) as Row;
      expect(seen.blocked ?? []).toEqual([]);
      expect((await gbrain(home, ['pages', 'move', slug, '--from', 'desk', '--to', 'shelf', '--apply', '--expect', seen.hash ?? seen.expect])).code).toBe(0);
    }
    const slugs = [...PAGES.map(p => p[0]), 'notes/named-there'], open = ['notes/for-bob', 'notes/open'];
    expect(await readsOnRust(home, slugs)).toEqual({ bob: open, 'dana-example': open, 'erin-example': [], 'frank-example': open });
    const said = await returns(home), after = await readsInOld(home);
    expect(said).toContain('desk/notes/for-bob: it is open there, and here only its former readers read it');
    expect(said).toContain('shelf/notes/goes-to-shelf: only certain readers read it before. It has another place');
    expect(said).toContain('desk/page/ruled: this page is new in a folder with a rule, and is private too');
    const now = new Map((await sql(home, "SELECT source_id || '/' || slug AS name, frontmatter->'readable_by' AS list, frontmatter->>'visibility' AS visibility, deleted_at IS NOT NULL AS deleted FROM pages")).map(p => [p.name as string, [p.list, p.visibility, p.deleted]]));
    const [bobs, danas, teams] = [['member:bob', 'member:alice'], ['member:dana-example', 'member:alice'], ['group:team']];
    expect(Object.fromEntries(['desk/notes/for-bob', 'desk/notes/for-team', 'desk/notes/for-erin', 'desk/notes/world-for-bob', 'desk/board/for-dana', 'desk/board/minutes', 'desk/board/idea', 'desk/notes/for-dana', 'desk/page/ruled', 'desk/board/inner/plan', 'desk/board/unchanged', 'desk/notes/named-there', 'shelf/partners/deal', 'shelf/notes/secret-for-bob', 'shelf/notes/goes-to-shelf'].map(n => [n, now.get(n)]))).toEqual({
      'desk/notes/for-bob': [bobs, null, false],
      // Somebody else was let in there. This brain doesn't take that from a save, and the readers from before were taken off.
      'desk/notes/for-team': [teams, 'private', false],
      'desk/notes/for-erin': [['member:erin-example', 'member:alice'], null, false],
      'desk/notes/world-for-bob': [bobs, 'world', false],
      'desk/board/for-dana': [danas, null, false],
      'desk/board/minutes': [null, null, false],
      // This brain never locks its owner out of a page.
      'desk/board/idea': [['alice'], 'private', false],
      'desk/notes/for-dana': [null, 'private', false],
      'desk/page/ruled': [null, 'private', false],
      'desk/board/inner/plan': [null, null, true],
      'desk/board/unchanged': [bobs, null, false],
      'desk/notes/named-there': [['member:bob'], 'private', false],
      'shelf/partners/deal': [null, 'private', false],
      'shelf/notes/secret-for-bob': [bobs, 'private', false],
      // Gina is on the team and reads the shelf, but could never read the desk.
      'shelf/notes/goes-to-shelf': [teams, 'private', false],
    });
    expect(was.length).toBe(PAGES.length);
    expect(Object.values(after).flat()).not.toContain('board/idea');
    for (const member of MEMBERS) expect([member, after[member]!.filter(s => !reads[member]!.includes(s))]).toEqual([member, []]);
  }, 600_000);

  test('wherever the way back is stopped, nobody reads more than before, and the next one finishes it', async () => {
    const home = await brain(), reads = await readsInOld(home), was = await limits(home), facts = await factsOf(home);
    await over(home);
    const { edit } = rust(home);
    const limited = PAGES.map(p => p[0]).filter(s => !['notes/open', 'notes/secret', 'atoms/from-board', 'notes/retold', 'notes/from-goes'].includes(s));
    for (const slug of limited) await edit(slug, t => t.replace('It says', 'Now it says'));
    let tries = 0;
    for (let after = 1500; ; after = after * 1.05 + 150, tries++) {
      const { code, out, err } = await back(home, after);
      const now = await readsInOld(home);
      for (const member of MEMBERS) expect([after, member, now[member]!.filter(s => !reads[member]!.includes(s))]).toEqual([after, member, []]);
      if (configOf(home).engine !== 'rust-next') break;
      if (after > 60_000) throw new Error(`it never ends: ${code} ${out} ${err}`);
    }
    expect(tries).toBeGreaterThan(3);
    if ((await gbrain(home, ['put', 'notes/after'], '# After\n\nIt takes saves again.\n')).code !== 0) await returns(home);
    expect(await readsInOld(home)).toEqual(reads);
    expect(await limits(home)).toEqual(was.map(p => ({ ...p, text: limited.includes(p.slug) ? expect.stringContaining('Now it says') : p.text })));
    expect(await factsOf(home)).toEqual(facts);
  }, 900_000);

  test('a limit that is set, changed or lifted while the brain is copied arrives, also after a start without the flag', async () => {
    const home = await brain(async e => {
      await e.executeRaw("DELETE FROM pages WHERE frontmatter ? 'readable_by' OR frontmatter ? 'derived_from'");
      await e.executeRaw('DELETE FROM access_rules');
      await e.executeRaw(RESTAMP_ALL_SQL, ['desk']);
      await e.executeRaw("UPDATE access_members SET labelled_only = false");
    });
    const at = join(home, 'rounds');
    await inOld(home, async engine => {
      const run = (text: string, params: unknown[] = []) => engine.executeRaw<Row>(text, params);
      const round = (limited: boolean) => new BringOver(engine, PROGRAM, at, [], undefined, () => undefined, limited).open();
      const compared = async (): Promise<Row> => {
        const out: string[] = [], open = async () => Object.create(engine, { disconnect: { value: async () => undefined } }) as BrainEngine;
        await runEngineCopy('compare', ['--to', at, '--limited-as-private', '--json'], { open, bin: PROGRAM, out: l => out.push(l), err: () => undefined });
        const { ok, private_marks, differences, error } = JSON.parse(out.join('\n')) as Row;
        return { ok, private_marks: private_marks?.count, differences: differences?.count, error };
      };
      const openThere = () => String(Bun.spawnSync(['git', '-C', join(at, 'files', 'desk'), 'ls-files']).stdout).trim().split('\n').filter(f => f.endsWith('.md')).sort();
      expect(await round(false)).toBeNull();
      expect(openThere()).toContain('partners/deal.md');
      await run("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('desk', 'partners', 'partners/', ARRAY['group:team'], 1)");
      await run(RESTAMP_ALL_SQL, ['desk']);
      await expect(round(false)).rejects.toMatchObject({ suggestion: expect.stringContaining('--limited-as-private') });
      for (const [change, open] of [
        [null, ['board/idea', 'board/inner/plan', 'board/minutes', 'notes/open', 'page/ruled']],
        ["UPDATE access_rules SET readable_by = ARRAY['member:bob', 'member:alice'], revision = 2", ['board/idea', 'board/inner/plan', 'board/minutes', 'notes/open', 'page/ruled']],
        ["UPDATE pages SET frontmatter = '{\"readable_by\": [\"member:bob\", \"member:alice\"]}' WHERE slug = 'page/ruled'", ['board/idea', 'board/inner/plan', 'board/minutes', 'notes/open']],
        ["INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('desk', 'board', 'board/', ARRAY['member:bob', 'member:alice'], 1)", ['notes/open']],
        ["UPDATE access_members SET labelled_only = true WHERE id = 'erin-example'", ['notes/open']],
        ["DELETE FROM access_rules WHERE rule_id = 'partners'", ['notes/open', 'partners/deal']],
        ["UPDATE pages SET frontmatter = '{}' WHERE slug = 'page/ruled'", ['notes/open', 'page/ruled', 'partners/deal']],
      ] as const) {
        if (change) { await run(change); await run(RESTAMP_ALL_SQL, ['desk']); }
        const said = await round(true);
        expect([change, said?.found.private_marks, said?.found.differences]).toEqual([change, undefined, undefined]);
        Bun.spawnSync([PROGRAM, 'tidy-copy', at]);
        expect([change, await compared()]).toEqual([change, { ok: true, private_marks: 0, differences: 0, error: undefined }]);
        expect([change, openThere()]).toEqual([change, open.map(s => `${s}.md`)]);
      }
      await run("UPDATE pages SET frontmatter = '{\"readable_by\": [\"member:bob\"]}' WHERE slug = 'page/ruled'");
      await run(RESTAMP_ALL_SQL, ['desk']);
      await expect(round(true)).rejects.toMatchObject({ closed_to_owner: ['desk/page/ruled'] });
    });
  }, 600_000);
});
