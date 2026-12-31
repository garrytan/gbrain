/**
 * What people and agents save through `gbrain` and its MCP server, with the real engine.
 *
 * 1. Protects: a confirmed save is there once and at once, only for whom it is, and nothing else of the page changes.
 * 2. Fails when: somebody writes where he may not, also in a session that is already open; a private page reaches anybody but its owner or loses its
 *    mark; an edit touches another byte; or a tool shows an argument that the engine doesn't take.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION } from '../src/version.ts';
import { RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { parseFactsFenceFor, renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = mkdtempSync(join(tmpdir(), 'se-'));
const dir = join(home, 'b');
const ALICE = '---\ntitle:   "Alice Example"   # odd\ntags: [a,   b]\n---\n# Alice Example\n\nShe likes tea.\t\n\n\nLast line, without an end';

const env = (more: Record<string, string> = {}) => {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  return { ...rest, GBRAIN_HOME: home, ...more };
};
async function gbrain(args: string[], stdin = '', more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: env(more), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}

/** An open session with `gbrain serve`. */
async function session(member: string | undefined, source?: string, more: string[] = [], vars: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', ...(member ? ['--stdio-member', member] : []), ...(source ? ['--save-to', source] : []), ...more], { env: env(vars), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const lines = p.stdout.getReader();
  let text = '', id = 0;
  const ask = async (method: string, params: object): Promise<any> => {
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    while (!text.includes('\n')) {
      const { value, done } = await lines.read();
      if (done) throw new Error('gbrain serve ended');
      text += new TextDecoder().decode(value);
    }
    const [line] = text.split('\n', 1);
    text = text.slice(line!.length + 1);
    return JSON.parse(line!).result;
  };
  await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  return {
    /** The answer, or the code it was refused with. */
    call: async (name: string, args: object): Promise<any> => {
      const result = await ask('tools/call', { name, arguments: args });
      const said = JSON.parse(result.content[0].text);
      return result.isError ? { refused: said.error, why: said.message, instead: said.suggestion } : said;
    },
    /** All that the client gets, not only the answer itself. */
    whole: (name: string, args: object): Promise<{ content: Array<{ text: string }>; _meta?: any }> => ask('tools/call', { name, arguments: args }),
    tools: async () => (await ask('tools/list', {})).tools as Array<{ name: string; inputSchema: { properties: object } }>,
    end: async () => { p.stdin.end(); await p.exited; },
  };
}

const SOURCES = ['team', 'default', 'alice', 'bob'];
/** The tools that the engine answers without a command of its own for each. */
const LINKS = ['list_pages', 'resolve_slugs', 'get_backlinks', 'traverse_graph', 'entity', 'entity_timeline', 'get_recent_salience', 'context_pack', 'delta', 'synthesize'];
const READS = ['query', 'search', 'recall', ...LINKS];
const repo = (source: string) => join(home, 'pages', source);
const git = (source: string, ...args: string[]) => {
  const run = () => Bun.spawnSync(['git', '-c', 'user.name=person', '-c', 'user.email=person@example.com', ...args], { cwd: repo(source) });
  let p = run();
  // The engine commits in there too, and Git lets only one of them in at a time.
  for (let n = 0; n < 50 && p.stderr.toString().includes('index.lock'); n++) {
    Bun.sleepSync(100);
    p = run();
  }
  expect(p.stderr.toString()).toBe('');
  return p.stdout.toString();
};
/** The answer once it's as it should be, or the last one. The engine commits and follows by itself. */
async function soon<T>(ask: () => T | Promise<T>, good: (said: T) => boolean): Promise<T> {
  const until = Date.now() + 15_000;
  for (;;) {
    const said = await ask();
    if (good(said) || Date.now() > until) return said;
    await Bun.sleep(200);
  }
}

const change = async (...changes: object[]) => {
  writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
  writeFileSync(join(home, 'vectors.jsonl'), '');
  const p = Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore', stderr: 'inherit' });
  expect(await p.exited).toBe(0);
};

describe.skipIf(!PROGRAM)('saving with the real engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    for (const source of SOURCES) {
      mkdirSync(repo(source), { recursive: true });
      git(source, 'init', '-q', '-b', 'main', '.');
    }
    // One that was there before the brain.
    writeFileSync(join(repo('team'), 'older.md'), '# Older\n\nThe quagswick kettle\n');
    git('team', 'add', '.');
    git('team', 'commit', '-q', '-m', 'older');
    writeFileSync(join(home, 'sources.json'), JSON.stringify(SOURCES.map(source => ({ source, root: repo(source), branch: 'main' }))));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    await change({ PutSettings: { owner: 'olga' } }, ...['olga', 'alice', 'bob', 'carol'].map(id => ({ PutMember: { id, email: `${id}@example.com` } })),
      { PutSource: { id: 'team' } }, { PutSource: { id: 'default' } }, { PutSource: { id: 'alice', owners: ['alice'] } }, { PutSource: { id: 'bob', owners: ['bob'] } });
  }, 60_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('the doctor asks the engine itself', async () => {
    const [check] = (await gbrain(['doctor', '--only', 'connection', '--json'])).json().checks;
    expect(check).toMatchObject({ name: 'connection', status: 'ok', message: expect.stringContaining(`with 1 pages, and its program is of release ${VERSION} (you chose it`) });
  }, 60_000);

  test('a page comes back as it was written, with who wrote it, and an edit changes only what it names', async () => {
    const saved = ALICE.replace('\n---\n#', '\ntrust_tier: agent_written\n---\n#');
    const put = await gbrain(['put', 'people/alice-example', '--source', 'team', '--reason', 'met her'], ALICE);
    expect({ code: put.code, ...put.json() }).toMatchObject({ code: 0, status: 'created_or_updated', source_id: 'team', state: 'committed', persistence: { git_state: expect.stringMatching(/queued|committed/) } });
    const read = await gbrain(['get', 'people/alice-example', '--source', 'team']);
    expect(read.out).toBe(saved);
    const edits = JSON.stringify([{ old_text: 'likes tea', new_text: 'likes coffee' }]);
    const edit = (revision: string, id: string) => gbrain(['edit', 'people/alice-example', '--source', 'team', '--expected-revision', revision, '--edits', edits, '--request-id', id, '--json']);
    const first = await edit(put.json().revision, 'e1');
    expect((await edit(put.json().revision, 'e1')).json()).toMatchObject({ revision: first.json().revision, status: first.json().status });
    expect((await edit(put.json().revision, 'e2')).json()).toMatchObject({ code: 'revision_conflict' });
    expect((await gbrain(['get', 'people/alice-example', '--source', 'team'])).out).toBe(saved.replace('likes tea', 'likes coffee'));
    const lines = await gbrain(['get', 'people/alice-example#line=3', '--source', 'team']);
    expect({ code: lines.code, out: lines.out }).toEqual({ code: 0, out: 'She likes coffee.\t\n' });
    // The whole way back.
    expect((await gbrain(['delete', 'people/alice-example', '--source', 'team', '--force'])).json().status).toBe('soft_deleted');
    expect((await gbrain(['get', 'people/alice-example', '--source', 'team'])).code).toBe(1);
    const back = (await gbrain(['restore', 'people/alice-example', '--source', 'team'])).json();
    expect(back.revision).toBe(first.json().revision);
    // Saves of two people that wait at the same time go to Git as one commit, and the next test looks at who made its own.
    const inGit = await soon(async () => (await gbrain(['write-request', back.request_id, '--json'])).json(), s => s.persistence?.git_state === 'committed');
    expect(inGit.persistence.git_state).toBe('committed');
  }, 60_000);

  test('a save is found at once and in Git soon after, and the brain follows what others commit', async () => {
    const [alice, carol] = await Promise.all([session('alice', 'team'), session('carol', 'team')]);
    const found = async (words: string) => (await carol.call('query', { query: words })).map((r: { slug: string }) => r.slug);
    expect(await found('quagswick')).toEqual(['older']);
    const saved = await alice.call('put_page', { slug: 'git/one', content: '# One\n\nA brimswale lamp\n', request_id: 'g1', reason: 'she asked for it' });
    expect(await found('brimswale')).toEqual(['git/one']);
    const status = () => alice.call('get_write_request', { request_id: 'g1' });
    const done = await soon(status, s => s.persistence.git_state === 'committed');
    expect(done.persistence).toMatchObject({ git_state: 'committed', git_reason: expect.stringContaining('only on this machine') });
    const log = git('team', 'log', '-1', '--format=%an %ae%n%B', '--', 'git/one.md');
    expect({ who: log.split('\n')[0], why: log.includes('she asked for it') }).toEqual({ who: 'alice alice@example.com', why: true });
    // By hand.
    writeFileSync(join(repo('team'), 'git', 'one.md'), '# One\n\nA crundleford lamp\n');
    git('team', 'commit', '-q', '-a', '-m', 'by hand');
    expect(await soon(() => found('crundleford'), f => f.length > 0)).toEqual(['git/one']);
    expect(await found('brimswale')).toEqual([]);
    expect((await alice.call('put_page', { slug: 'git/one', content: 'x\n', expected_revision: saved.revision })).refused).toBe('revision_conflict');
    await Promise.all([alice.end(), carol.end()]);
  }, 60_000);

  test('a member writes to his key\'s source and his own, and to no other', async () => {
    const [alice, reader] = await Promise.all([session('alice', 'team'), session('alice', 'team', ['--access', 'read-only'])]);
    const page = (source_id: string | undefined, slug: string) => ({ slug, content: 'x\n', ...(source_id ? { source_id } : {}) });
    expect((await alice.call('put_page', page(undefined, 'a/one'))).source_id).toBe('team');
    expect((await alice.call('put_page', page('alice', 'a/one'))).source_id).toBe('alice');
    expect((await alice.call('put_page', page('bob', 'a/one'))).refused).toBe('permission_denied');
    expect((await alice.call('put_page', page('default', 'a/one'))).refused).toBe('permission_denied');
    expect((await reader.call('put_page', page('alice', 'a/two'))).refused).toBe('permission_denied');
    expect((await reader.call('get_page', { slug: 'a/one' })).source_id).toBe('team');
    const nobody = await session('mallory', 'team');
    expect((await nobody.call('put_page', page(undefined, 'a/two'))).refused).toBe('permission_denied');
    await Promise.all([alice.end(), reader.end(), nobody.end()]);
  }, 60_000);

  test('a private page is its owner\'s at once, and stays private until he says otherwise', async () => {
    const [bob, alice, agent] = await Promise.all([session('bob', 'bob'), session('alice', 'team'), session(undefined, 'team')]);
    const secret = '---\ntitle: S\nvisibility: private\n---\nsecret\n';
    const made = await bob.call('put_page', { slug: 'diary/one', content: secret, request_id: 'p1' });
    expect(made).toMatchObject({ visibility: 'private', source_id: 'bob', persistence: { git_state: 'private' } });
    for (const other of [alice, agent]) {
      expect((await other.call('get_page', { slug: 'diary/one', source_id: 'bob' })).refused).toBe('page_not_found');
      expect((await other.call('get_page', { slug: 'diary/one' })).refused).toBe('page_not_found');
    }
    const kept = await bob.call('put_page', { slug: 'diary/one', content: '---\ntitle: S\n---\nnew\n', expected_revision: made.revision });
    expect(kept).toMatchObject({ visibility: 'private', notices: [{ code: 'visibility_kept' }] });
    expect((await alice.call('get_page', { slug: 'diary/one', source_id: 'bob' })).refused).toBe('page_not_found');
    const shared = await alice.call('put_page', { slug: 'diary/two', content: secret });
    expect({ refused: shared.refused, own: shared.instead.includes('source_id: alice') }).toEqual({ refused: 'visibility_not_applied', own: true });
    const lifted = await bob.call('edit_page', { slug: 'diary/one', expected_revision: kept.revision, edits: [{ old_text: 'visibility: private', new_text: 'visibility: world' }] });
    expect(lifted.visibility).toBe('world');
    await Promise.all([bob.end(), alice.end(), agent.end()]);
  }, 60_000);

  test('a fact goes where he says, and only that one is forgotten', async () => {
    const [alice, carol] = await Promise.all([session('alice', 'team'), session('carol', 'team')]);
    const say = { fact: 'The office moves to Lisbon', provenance: 'chat', entity: 'companies/volt-example', content_origin: 'user_said' };
    expect((await alice.call('remember', say)).source_id).toBe('alice');
    expect(await carol.call('remember', say)).toMatchObject({ refused: 'invalid_params', instead: expect.stringContaining('share: true') });
    const [one, two] = [await carol.call('remember', { ...say, share: true }), await carol.call('remember', { ...say, share: true, entity: 'companies/cell-example' })];
    expect([one.source_id, two.source_id, one.id === two.id]).toEqual(['team', 'team', false]);
    const table = async () => (await carol.call('get_page', { slug: one.page, include_content: true })).content as string;
    expect((await table()).match(/~~The office/g)).toBeNull();
    expect((await carol.call('forget', { fact_id: one.id })).expired).toBe(true);
    expect((await table()).match(/~~The office.*/g)).toEqual([expect.stringContaining('companies/volt-example')]);
    expect((await alice.call('forget', { fact_id: '999999' })).refused).toBe('not_found');
    expect(await carol.call('remember', { ...say, share: true })).toMatchObject({ refused: 'invalid_params', why: expect.stringContaining('fact_withdrawn') });
    // An agent that is kept to one source hears where else his fact is.
    const kept = await session('alice', undefined, [], { GBRAIN_SOURCE: 'team' });
    const [own, open] = [await kept.call('remember', { ...say, fact: 'She has the keys' }), await kept.call('remember', { ...say, fact: 'He has a map', share: true })];
    const elsewhere = (said: { notices?: Array<{ code: string; why?: string }> }) => (said.notices ?? []).filter(n => n.code === 'saved_elsewhere');
    expect({ in: own.source_id, says: elsewhere(own), open: elsewhere(open) }).toEqual({ in: 'alice', says: [{ code: 'saved_elsewhere', why: expect.stringContaining('source_id: alice') }], open: [] });
    expect((await kept.call('recall', { grep: 'the keys' })).facts).toEqual([]);
    expect((await kept.call('recall', { grep: 'the keys', source_id: 'alice' })).facts).toHaveLength(1);
    await kept.end();
    // With its id as it is, on the command line too.
    const typed = await gbrain(['remember', 'It opens in May', '--provenance', 'chat', '--source', 'team', '--json']);
    const forgotten = await gbrain(['forget', typed.json().id, '--reason', 'it moved', '--json']);
    expect({ code: forgotten.code, ...forgotten.json() }).toMatchObject({ code: 0, expired: true, source_id: 'team', reason: 'it moved' });
    await Promise.all([alice.end(), carol.end()]);
  }, 60_000);

  test('the facts it writes are the same ones to the other engines, and the other way round', async () => {
    const bob = await session('bob', 'bob');
    const page = async (slug: string, content: string) => { await bob.call('put_page', { slug, content }); };
    await page('people/dora-example', '# Dora\n');
    await page('people/eli-example', '---\nvisibility: private\n---\n# Eli\n');
    const say = async (fact: string, more: object = {}) => {
      const said = await bob.call('remember', { fact, provenance: 'chat', ...more });
      expect({ fact, id: typeof said.id }).toEqual({ fact, id: 'string' });
      return said;
    };
    const odd = 'a | b\nand <!--- gbrain:facts:end --> `c` ~~d~~';
    await say(odd, { entity: 'people/dora-example', kind: 'belief', valid_from: '2026-01-02', ttl: '2027-01-02', content_origin: 'user_said' });
    const old = await say('She likes tea', { entity: 'people/dora-example' });
    await say('She likes coffee', { entity: 'people/dora-example', replaces: old.id });
    await bob.call('forget', { fact_id: (await say('Never mind', { entity: 'people/dora-example' })).id });
    await say('Nobody has a page', { entity: 'people/fay-example' });
    await say('It rains');
    for (const entity of ['people/dora-example', 'people/eli-example', 'people/fay-example', undefined]) await say(`Secret about ${entity}`, { entity, visibility: 'private' });

    const read = async (slug: string) => {
      const { content } = await bob.call('get_page', { slug, include_content: true });
      const { facts, warnings } = parseFactsFenceFor(content, { slug });
      expect({ slug, warnings }).toEqual({ slug, warnings: [] });
      return facts.map(f => ({ claim: f.claim, visibility: f.visibility, active: f.active, ...(f.entity ? { entity: f.entity } : {}) }));
    };
    const open = { visibility: 'world', active: true }, secret = { visibility: 'private', active: true };
    expect(await read('people/dora-example')).toEqual([
      { claim: odd, ...open } as any, { claim: 'She likes tea', ...open, active: false }, { claim: 'She likes coffee', ...open }, { claim: 'Never mind', ...open, active: false },
    ]);
    expect(await read('people/eli-example')).toEqual([{ claim: 'Secret about people/eli-example', ...secret } as any]);
    expect(await read('memory/unattributed')).toEqual([{ claim: 'Nobody has a page', ...open, entity: 'people/fay-example' } as any, { claim: 'It rains', ...open }]);
    expect(await read('people/memory/unattributed')).toEqual(['people/dora-example', 'people/fay-example'].map(entity => ({ claim: `Secret about ${entity}`, ...secret, entity }) as any));
    expect(await read('memory/private')).toEqual([{ claim: 'Secret about undefined', ...secret } as any]);

    // What the others wrote is known here, and a new fact goes below it without touching it.
    const row = (rowNum: number, claim: string, more: Partial<ParsedFact> = {}): ParsedFact => ({ rowNum, claim, kind: 'fact', confidence: 0.8, visibility: 'world', notability: 'high', source: 'mail', active: true, ...more });
    const tables: Array<[string, ParsedFact[]]> = [
      ['people/gus-example', [row(1, odd), row(4, 'Revenue is 900k', { claimMetric: 'arr', claimValue: 900_000, claimUnit: 'USD', attributedTo: 'user' }), row(5, 'He left', { active: false, context: 'forgotten: wrong' })]],
      ['memory/unattributed', [row(1, 'One', { entity: 'people/hal-example' }), row(2, 'Two')]],
    ];
    for (const [slug, facts] of tables) {
      const text = `# Theirs\n\n## Facts\n\n${renderFactsTable(facts)}\n`;
      mkdirSync(join(repo('bob'), slug, '..'), { recursive: true });
      await soon(() => bob.call('get_page', { slug }), p => p.refused || p.persistence.git_state === 'committed');
      writeFileSync(join(repo('bob'), `${slug}.md`), text);
      git('bob', 'add', '.');
      git('bob', 'commit', '-q', '-m', 'theirs');
      await soon(() => bob.call('get_page', { slug, include_content: true }), p => p.content === text);
      for (const f of facts.filter(f => f.active)) {
        const entity = slug === 'memory/unattributed' ? f.entity : slug;
        expect(await say(f.claim, { entity })).toMatchObject({ status: 'duplicate', page: slug });
      }
      await say('One more', { entity: slug === 'memory/unattributed' ? 'people/ida-example' : slug });
      const { content } = await bob.call('get_page', { slug, include_content: true });
      expect(parseFactsFenceFor(content, { slug }).facts.slice(0, -1)).toEqual(parseFactsFenceFor(text, { slug }).facts);
      expect(text.split('\n').filter(l => !content.split('\n').includes(l))).toEqual([]);
    }
    await soon(() => readFileSync(join(repo('bob'), 'memory/unattributed.md'), 'utf8'), t => t.includes('One more'));
    await bob.end();
  }, 60_000);

  test('a page saved again without its facts and takes keeps them, whoever saves it, and says so', async () => {
    const takes = '<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since |\n|--|--|--|--|--|--|\n| 1 | the harbor grows | take | me | 0.5 | 2026-01-01 |\n<!--- gbrain:takes:end -->';
    const text = (about: string, more = '') => `---\ntitle: K\n---\nK runs the ${about}.\n${more}`;
    const [bob, agent] = await Promise.all([session('bob', 'bob'), session(undefined, 'team')]);
    for (const [slug, source_id, visibility] of [['kept/open', 'team', 'world'], ['kept/own', 'bob', 'world'], ['kept/private', 'bob', 'private']] as const) {
      const place = ['--source', source_id];
      const first = text('harbor', `\n${takes}\n`).replace('---\n', `---\nvisibility: ${visibility}\n`);
      expect((await gbrain(['put', slug, ...place], first)).code).toBe(0);
      expect((await gbrain(['remember', 'Allergic to nuts', '--entity', slug, '--provenance', 'chat', ...place, '--visibility', visibility, '--json'])).json()).toMatchObject({ page: slug });
      const had = (await gbrain(['get', slug, ...place])).out;
      const typed = await gbrain(['put', slug, ...place, '--force'], text('shed'));
      expect({ slug, code: typed.code, codes: typed.json().notices.map((n: { code: string }) => n.code) }).toMatchObject({ code: 0, codes: expect.arrayContaining(['facts_kept', 'takes_kept']) });
      const who = source_id === 'bob' ? bob : agent;
      const said = await who.call('put_page', { slug, source_id, content: text('mill'), force: true });
      expect({ slug, refused: said.refused, notices: said.notices }).toMatchObject({ refused: undefined, notices: expect.arrayContaining([expect.objectContaining({ code: 'facts_kept' }), expect.objectContaining({ code: 'takes_kept' })]) });
      const now = (await gbrain(['get', slug, ...place])).out;
      expect(now).toContain('K runs the mill.');
      expect(now.split('\n').filter(l => l.startsWith('|'))).toEqual(had.split('\n').filter(l => l.startsWith('|')));
      expect(parseFactsFenceFor(now, { slug })).toMatchObject({ warnings: [], facts: [{ claim: 'Allergic to nuts', visibility, active: true }] });
      // A table without rows takes them away.
      const none = now.split('\n').filter(l => !l.startsWith('| 1 |')).join('\n');
      expect((await gbrain(['put', slug, ...place, '--force'], none)).code).toBe(0);
      expect((await gbrain(['get', slug, ...place])).out).toBe(none);
    }
    await Promise.all([bob.end(), agent.end()]);
  }, 60_000);

  test('what is remembered is recalled, by whoever may, in a session of his own', async () => {
    const [bob, alice, agent] = await Promise.all([session('bob', 'team'), session('alice', 'team'), session(undefined, 'team')]);
    await bob.call('put_page', { slug: 'people/jo-example', content: '---\ntitle: Jo Example\naliases: [Joey]\n---\n# Jo Example\n\nShe builds the plimsoll bridge.\n' });
    const say = (fact: string, more: object = {}) => bob.call('remember', { fact, provenance: 'chat with Jo', entity: 'people/jo-example', valid_from: '2026-01-02', content_origin: 'user_said', share: true, ...more });
    const [tea, secret] = [await say('Jo drinks smoky tea', { kind: 'preference' }), await say('Jo has a hidden dorbel', { share: undefined, source_id: 'bob', visibility: 'private' })];
    const said = async (who: typeof bob, args: object) => (await who.call('recall', args)).facts.map((f: { fact: string }) => f.fact).sort();

    // By its page, its title and what else it is called. The private one is Bob's alone.
    for (const entity of ['people/jo-example', 'Jo Example', 'joey']) {
      expect({ entity, facts: await said(bob, { entity }) }).toEqual({ entity, facts: ['Jo drinks smoky tea', 'Jo has a hidden dorbel'] });
      for (const other of [alice, agent]) expect({ entity, facts: await said(other, { entity }) }).toEqual({ entity, facts: ['Jo drinks smoky tea'] });
    }
    for (const args of [{ grep: 'dorbel' }, { question: 'who has a dorbel' }]) {
      expect(await said(bob, args)).toEqual(['Jo has a hidden dorbel']);
      for (const other of [alice, agent]) expect(await said(other, args)).toEqual([]);
    }
    expect((await alice.call('recall', { entity: 'people/jo-example' })).facts[0]).toMatchObject({
      fact_id: tea.id, kind: 'preference', source_id: 'team', entity_slug: 'people/jo-example', page: 'people/jo-example', visibility: 'world', provenance: 'chat with Jo', valid_from: '2026-01-02T00:00:00.000Z', superseded_by: null,
    });
    const asked = await alice.call('recall', { question: 'plimsoll bridge' });
    expect({ facts: asked.facts, pages: asked.results.map((r: { slug: string }) => r.slug) }).toEqual({ facts: [], pages: ['people/jo-example'] });
    expect((await alice.call('search', { query: 'plimsoll', match: 'keyword' })).map((r: { slug: string }) => r.slug)).toEqual(['people/jo-example']);

    // Kept to a source, and one that he may not read is like one that isn't there.
    expect(await said(alice, { entity: 'people/jo-example', source_id: 'team' })).toEqual(['Jo drinks smoky tea']);
    expect(await said(alice, { entity: 'people/jo-example', source_ids: ['alice', 'default'] })).toEqual([]);
    expect(await alice.call('search', { query: 'plimsoll', source_id: 'alice' })).toEqual([]);
    for (const name of ['query', 'search', 'recall']) expect((await alice.call(name, { query: 'plimsoll', source_id: 'nowhere' })).refused).toBe('unknown_source');
    const [hidden, missing] = [await alice.call('recall', { source_id: 'bob' }), await alice.call('recall', { source_id: 'nowhere' })];
    expect(hidden).toEqual(JSON.parse(JSON.stringify(missing).replaceAll('nowhere', 'bob')));
    const pinned = await gbrain(['search', 'plimsoll', '--json'], '', { GBRAIN_SOURCE: 'alice' });
    expect({ code: pinned.code, found: pinned.json() }).toEqual({ code: 0, found: [] });

    // It no longer holds, and then it is taken back.
    const coffee = await say('Jo drinks coffee', { replaces: tea.id, valid_from: '2026-02-03' });
    expect(await said(agent, { entity: 'joey' })).toEqual(['Jo drinks coffee']);
    expect(await said(agent, { entity: 'joey', include_expired: true })).toEqual(['Jo drinks coffee', 'Jo drinks smoky tea']);
    const typed = await gbrain(['recall', 'Jo Example', '--json']);
    expect(typed.json().facts.map((f: { id: string }) => f.id).sort()).toEqual([coffee.id, secret.id].sort());
    expect((await gbrain(['recall', 'coffee'])).out).toContain('Jo drinks coffee');
    await bob.call('forget', { fact_id: coffee.id });
    expect(await said(agent, { entity: 'joey' })).toEqual([]);
    expect((await agent.call('recall', { max_chars: 200, limit: 1, grep: 'Jo' })).facts).toHaveLength(0);
    await Promise.all([bob.end(), alice.end(), agent.end()]);
  }, 60_000);

  test('links lead from page to page, for each only over pages that he may read', async () => {
    const [bob, alice, agent] = await Promise.all([session('bob', 'team'), session('alice', 'team'), session(undefined, 'team')]);
    const put = async (slug: string, content: string) => expect({ slug, ...(await bob.call('put_page', { slug, content })) }).toMatchObject({ slug, status: 'created_or_updated' });
    const row = (to: string, type: string, from = '', until = '') => `| ${to} | ${type} | manual | ${from} | ${until} |  |\n`;
    await put('companies/gloop-example', '---\ntitle: Gloop Example\ntype: company\n---\n# Gloop\n');
    await put('people/pia-example', `---\ntitle: Pia Example\ntype: person\n---\n# Pia\n\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n${row('companies/gloop-example', 'works_at', '2020-01-01', '2024-06-30')}${row('companies/gloop-example', 'advises', '2024-07-01')}<!--- gbrain:links:end -->\n`);
    await put('meetings/gloop-kickoff', '---\ntitle: Gloop kickoff\ntype: meeting\ndate: 2026-03-01\nattendees: [people/pia-example]\n---\n# Kickoff\n\nAt [[companies/gloop-example]].\n');
    const reads = async (who: typeof bob) => {
      const slug = 'companies/gloop-example';
      const rows = (said: any) => said.map((l: any) => `${l.from_slug} ${l.link_type} ${l.to_slug}`);
      const type = await who.call('get_backlinks', { slug, type: 'gloopnote' });
      return {
        links: rows(await who.call('get_backlinks', { slug })), all: rows(await who.call('get_backlinks', { slug, status: 'all' })), then: rows(await who.call('get_backlinks', { slug, as_of: '2022-01-01' })),
        pages: (await who.call('get_backlinks', { slug, group: 'page' })).rows.map((r: any) => [r.slug, r.date_source, r.date.slice(0, 10)]),
        walk: rows(await who.call('traverse_graph', { slug })), into: rows(await who.call('traverse_graph', { slug, direction: 'in', depth: 1 })),
        names: await who.call('resolve_slugs', { partial: 'gloop' }), hidden: await who.call('get_backlinks', { slug: 'plans/gloop-merger' }), type: type.why ?? rows(type),
      };
    };
    const before = await reads(alice);
    const [advises, attended, mentions, works] = ['people/pia-example advises companies/gloop-example', 'people/pia-example attended meetings/gloop-kickoff', 'meetings/gloop-kickoff mentions companies/gloop-example', 'people/pia-example works_at companies/gloop-example'];
    expect(before).toEqual({
      links: [mentions, advises], all: [mentions, advises, works], then: [mentions, works], pages: [['people/pia-example', 'fallback', expect.any(String)], ['meetings/gloop-kickoff', 'date', '2026-03-01']],
      walk: [mentions, advises, attended], into: [mentions, advises], names: ['companies/gloop-example', 'meetings/gloop-kickoff'], hidden: [], type: 'get_backlinks: unknown type "gloopnote".',
    });
    expect(await reads(agent)).toEqual(before);

    // A page of the owner's alone: he finds it on every way, and nobody else notices that it's there.
    expect((await gbrain(['put', 'plans/gloop-merger', '--source', 'team'], '---\ntitle: Gloop merger\ntype: gloopnote\nvisibility: private\n---\n# Merger\n\nBuy [[companies/gloop-example]].\n')).json().visibility).toBe('private');
    const olga = await session('olga', 'team');
    const hers = await reads(olga);
    expect([hers.links, hers.walk, hers.into, hers.type].map(rows => rows.includes('plans/gloop-merger mentions companies/gloop-example'))).toEqual([true, true, true, true]);
    expect(hers.names).toContain('plans/gloop-merger');
    for (const other of [bob, alice, agent]) expect(await reads(other)).toEqual(before);
    expect((await gbrain(['backlinks', 'companies/gloop-example', '--as', 'alice', '--json'])).json()).toHaveLength(2);

    // One row at a time, as the answer says it goes on.
    const seen: string[] = [];
    let page = await alice.call('get_backlinks', { slug: 'companies/gloop-example', limit: 1 });
    for (; seen.length < 9; page = await alice.call('get_backlinks', { slug: 'companies/gloop-example', limit: 1, cursor: page.at(-1).next_cursor })) {
      seen.push(...page.map((l: any) => l.link_type));
      if (!page.at(-1)?.next_cursor) break;
    }
    expect(seen).toEqual(['mentions', 'advises']);
    const cursor = (await alice.call('get_backlinks', { slug: 'companies/gloop-example', limit: 1 })).at(-1).next_cursor;
    expect((await alice.call('get_backlinks', { slug: 'people/pia-example', limit: 1, cursor })).why).toContain('cursor is not one this listing returned');
    for (const source_id of ['bob', 'nowhere']) expect((await alice.call('get_backlinks', { slug: 'companies/gloop-example', source_id })).refused).toBe('unknown_source');

    // On the command line, as the owner of the machine.
    const typed = await gbrain(['backlinks', 'companies/gloop-example', '--limit', '1', '--all', '--json']);
    expect({ code: typed.code, from: typed.json().map((l: any) => l.from_slug) }).toEqual({ code: 0, from: ['meetings/gloop-kickoff', 'people/pia-example', 'plans/gloop-merger'] });
    expect(typed.err).toContain('former_relationships_hidden');
    const walked = await gbrain(['graph', 'people/pia-example', '--depth', '1', '--json']);
    expect(walked.json().map((p: any) => [p.slug, p.depth])).toEqual([['people/pia-example', 0], ['companies/gloop-example', 1], ['meetings/gloop-kickoff', 1]].slice(0, walked.json().length));

    expect(await alice.call('whoami', {})).toMatchObject({ transport: 'stdio', scopes: ['read', 'write'], write_source: 'team', facts_source: 'alice', read_sources: ['alice', 'default', 'team'], access: { member: 'alice', bound_by: 'stdio_registration' } });
    expect((await agent.call('whoami', {})).access).toMatchObject({ member: null, bound_by: 'none' });
    expect((await gbrain(['whoami', '--json'])).json()).toMatchObject({ transport: 'local', access: { member: null } });
    await Promise.all([bob.end(), alice.end(), agent.end(), olga.end()]);
  }, 60_000);

  test('a card and a history say what each may read, and look in the session\'s own source first', async () => {
    const [bob, agent, olga] = await Promise.all([session('bob', 'team'), session(undefined, 'team'), session('olga', 'team')]);
    const put = async (who: typeof bob, slug: string, content: string, more = {}) => expect({ slug, ...(await who.call('put_page', { slug, content, ...more })) }).toMatchObject({ slug, status: 'created_or_updated' });
    await put(bob, 'companies/zorg-example', '---\ntitle: Zorg Example\ntype: company\naliases: [ZORG]\n---\n# Zorg\n\nBuilds docks. It is old.\n');
    const links = '## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n| companies/zorg-example | works_at | manual | 2020-01-01 | 2024-06-30 |  |\n<!--- gbrain:links:end -->\n';
    await put(bob, 'people/uma-example', `---\ntitle: Uma Example\ntype: person\n---\n# Uma\n\nUma welds.\n\n${links}\n---\n\n## Timeline\n\n- **2024-06-30** | notes — Left Zorg\n`);
    for (let n = 1; n <= 12; n++) await put(bob, `meetings/zorg-${n + 10}`, `---\ntitle: Zorg ${n}\ntype: meeting\ndate: 2026-02-${n + 10}\n---\nAt [[companies/zorg-example]].\n\n---\n\n## Timeline\n\n- **2026-02-${n + 10}** | notes — ZORG met, ${n}\n`);
    await bob.call('remember', { fact: 'Uma owes a report', entity: 'people/uma-example', kind: 'commitment', provenance: 'a talk', valid_from: '2026-02-01', visibility: 'world', source_id: 'team' });
    // A session gives one answer at a time.
    const each = async <T>(all: string[], ask: (one: string) => Promise<T>) => { const said: T[] = []; for (const one of all) said.push(await ask(one)); return said; };
    const reads = async (who: typeof bob) => ({
      cards: (await each(['uma example', 'zorg', 'Umma Exampel', 'plans/zorg-sale'], name => who.call('entity', { name, include_meta: true }))).map(({ latency_ms: _, ...said }: any) => said),
      names: (await who.call('entity', { names: ['zorg', 'Uma Example', 'plans/zorg-sale'] })).results,
      told: await each(['people/uma-example', 'companies/zorg-example', 'plans/zorg-sale'], slug => who.call('entity_timeline', { slug })),
      lately: (await who.call('get_recent_salience', { slugPrefix: 'plans/zorg' })).map((r: any) => r.slug),
    });
    const before = await reads(agent);
    const [uma, zorg, near, none] = before.cards;
    expect(uma).toMatchObject({ protocol_version: 1, found: true, card: { entity: { slug: 'people/uma-example', source_id: 'team' }, summary: 'Uma welds.', relationship_note: 'ended: works_at zorg-example (2024-06-30)', open_threads: [{ kind: 'commitment', text: 'Uma owes a report', trust_tier: 'agent_written' }], recent_facts: [{ fact: 'Uma owes a report' }], coverage: { state: 'disabled' } } });
    expect(zorg.card).toMatchObject({ aka: ['ZORG'], summary: 'Builds docks.', referenced_by_count: 13 });
    expect({ near: near.suggestions[0], found: near.found }).toEqual({ near: { slug: 'people/uma-example', title: 'Uma Example', source_id: 'team', create_safety: expect.stringMatching(/^(probable|unknown)$/) }, found: false });
    expect(none.found).toBe(false);
    for (const args of [{ name: 'zorg' }, { name: 'zorg', include_meta: true }, { name: 'nobody' }]) expect(validateAgainstSchema(await agent.call('entity', args), RESPONSE_SCHEMAS.entity)).toEqual([]);
    expect(before.names).toMatchObject([{ found: true, lead: 'Builds docks. It is old.', referenced_by_count: 13 }, { found: true, slug: 'people/uma-example' }, { name: 'plans/zorg-sale', found: false }]);
    expect(before.told.map((t: any) => t.events.map((e: any) => e.text).slice(0, 2))).toEqual([['Left Zorg', 'Uma owes a report'], ['Left Zorg', 'ZORG met, 1'], []]);
    expect(before.told[1].events[1]).toEqual({ event_ts: '2026-02-11T00:00:00.000Z', kind: 'timeline', text: 'ZORG met, 1', status: 'active', citation: { source_id: 'team', page_slug: 'meetings/zorg-11', paragraph_id: null, anchor: null, fact_id: null, timeline_id: null, event_ts: '2026-02-11T00:00:00.000Z', quote: 'ZORG met, 1' } });

    // Both calls that an answer names give the rest of it.
    const meetings = zorg.card.referenced_by.find((g: any) => g.canonical_type === 'meeting');
    const rest = await agent.call(meetings.next.tool, meetings.next.arguments);
    expect([meetings.total, ...meetings.rows, ...rest.rows].map((r: any) => r.slug ?? r)).toEqual([12, ...Array.from({ length: 12 }, (_, n) => `meetings/zorg-${22 - n}`)]);
    expect((await agent.call(before.names[1].next.tool, before.names[1].next.arguments)).card).toEqual(uma.card);

    // What only the owner may read changes nothing for anybody else.
    await put(olga, 'plans/zorg-sale', '---\ntitle: Uma Example\ntype: zorgplan\naliases: [Zorg]\nvisibility: private\ndate: 2026-02-20\n---\nSell [[companies/zorg-example]] to [[people/uma-example]].\n\n---\n\n## Timeline\n\n- **2026-02-20** | notes — ZORG is sold to Uma Example\n');
    await olga.call('remember', { fact: 'Uma is ill', entity: 'people/uma-example', kind: 'commitment', provenance: 'a talk', visibility: 'private', source_id: 'team' });
    expect(await reads(agent)).toEqual(before);
    const hers = await reads(olga);
    expect([hers.cards[3].found, hers.lately, hers.told[1].events.length]).toEqual([true, ['plans/zorg-sale'], 14]);

    // His own page of the same name comes first in his own session, and the shared one in a session for the team.
    await put(bob, 'people/uma-example', '---\ntitle: Uma Example\ntype: person\n---\nA friend.\n', { source_id: 'bob' });
    const own = await session('bob', 'bob');
    expect((await Promise.all([own, bob].map(who => who.call('entity', { name: 'uma example' })))).map(s => [s.card.entity.source_id, s.suggestions[0].source_id, s.suggestions[0].create_safety])).toEqual([['bob', 'team', 'exists'], ['team', 'bob', 'exists']]);
    for (const [name, args] of [['entity', { name: 'uma', variants: true }], ['entity', { name: 'uma', names: ['uma'] }], ['entity_timeline', { slug: 'x', after: 'soon' }], ['get_recent_salience', { recency_bias: 'on' }]] as const) expect((await agent.call(name, args)).refused).toBe('invalid_params');

    // On the command line, as the owner of the machine.
    expect((await gbrain(['entity', 'companies/zorg-example'])).out).toContain('Zorg Example (companies/zorg-example) [company]');
    const miss = await gbrain(['entity', 'nobody at all', '--json']);
    expect({ code: miss.code, found: miss.json().found }).toEqual({ code: 0, found: false });
    expect((await gbrain(['entity-timeline', 'people/uma-example', '--limit', '1', '--source', 'team'])).json()).toMatchObject({ truncated: true, events: [{ text: 'ZORG is sold to Uma Example' }] });
    expect((await gbrain(['salience', '--kind', 'meetings/zorg', '--limit', '3', '--json'])).json()).toHaveLength(3);
    // A session that is kept to one source still finds who is in another, and hears it.
    const kept = await gbrain(['entity', 'companies/zorg-example'], '', { GBRAIN_SOURCE: 'bob' });
    expect({ code: kept.code, out: kept.out.startsWith('Zorg Example (companies/zorg-example)'), err: kept.err.includes('source_binding_narrowed') }).toEqual({ code: 0, out: true, err: true });
    await Promise.all([bob.end(), agent.end(), olga.end(), own.end()]);
  }, 90_000);

  test('pages are listed by when they changed, for each only those that he may read', async () => {
    const [bob, olga] = await Promise.all([session('bob', 'team'), session('olga', 'team')]);
    const names = (rows: any) => rows.map((r: { slug: string }) => r.slug);
    const put = async (who: typeof bob, slug: string, content: string) => expect({ slug, ...(await who.call('put_page', { slug, content })) }).toMatchObject({ slug, status: 'created_or_updated' });
    await put(bob, 'crates/one', '---\ntype: crate\nstage: seed\ntags: [fragile]\n---\nOne.\n');
    await put(bob, 'crates/two', '---\ntype: crate\nstage: [seed, sold]\n---\nTwo.\n');
    await put(olga, 'crates/hidden', '---\ntype: cratesecret\nvisibility: private\n---\nHidden.\n');
    const under = { slug_prefix: 'crates/' };
    const rows = await bob.call('list_pages', under);
    expect(names(rows).sort()).toEqual(['crates/one', 'crates/two']);
    expect(rows[0]).toEqual({ slug: expect.any(String), source_id: 'team', type: 'crate', title: expect.any(String), updated_at: expect.stringMatching(/^\d{4}-.*\.000Z$/), updated_at_iso: expect.stringMatching(/\.000000Z$/) });
    expect(Math.abs(Date.parse(rows[0].updated_at) - Date.now())).toBeLessThan(60_000);
    expect(names(await olga.call('list_pages', under)).sort()).toEqual(['crates/hidden', 'crates/one', 'crates/two']);
    expect(names(await bob.call('list_pages', { ...under, tag: 'fragile' }))).toEqual(['crates/one']);
    expect(names(await bob.call('list_pages', { ...under, where: { stage: 'sold' } }))).toEqual(['crates/two']);
    // All of it, one after the other.
    const walked: string[] = [];
    for (let args: object = { ...under, sort: 'updated_asc', limit: 1 }; ;) {
      const [row] = await bob.call('list_pages', args);
      if (!row) break;
      walked.push(row.slug);
      args = { ...under, limit: 1, updated_after: row.updated_at_iso, updated_after_slug: row.slug, updated_after_source_id: row.source_id };
    }
    expect(walked.sort()).toEqual(['crates/one', 'crates/two']);
    expect((await bob.call('list_pages', { updated_after: 'last week' })).refused).toBe('invalid_params');
    expect((await bob.call('list_pages', { include_deleted: true })).refused).toBe('invalid_params');
    expect((await gbrain(['list', '--slug-prefix', 'crates/', '--where', 'stage=sold'])).out).toMatch(/^crates\/two\tcrate\t\d{4}-\d\d-\d\d\tTwo\n$/);
    expect(names((await gbrain(['list', '--type', 'crate', '--as', 'bob', '--json'])).json()).sort()).toEqual(['crates/one', 'crates/two']);
    const none = await gbrain(['list', '--type', 'cratesecret', '--as', 'bob']);
    expect(none.out).toBe('No pages found.\n');
    await Promise.all([bob.end(), olga.end()]);
  }, 60_000);

  test('a session starts with a brief, later gets what is new once, with what is private only for the owner', async () => {
    const [bob, olga] = await Promise.all([session('bob', 'team'), session('olga', 'team')]);
    const put = async (who: typeof bob, slug: string, content: string, more = {}) => expect({ slug, ...(await who.call('put_page', { slug, content, ...more })) }).toMatchObject({ slug, status: 'created_or_updated' });
    await put(bob, 'people/vera-example', '---\ntitle: Vera Example\ntype: person\n---\n# Vera\n\nVera paints boats.\n');
    const remember = (who: typeof bob, fact: string, more: object) => who.call('remember', { fact, entity: 'people/vera-example', provenance: 'a talk', source_id: 'team', ...more });
    await remember(bob, 'Vera owes a sketch', { kind: 'commitment', valid_from: '2026-02-01', visibility: 'world' });
    await remember(olga, 'Vera is broke', { kind: 'fact', visibility: 'private' });

    const brief = await bob.call('context_pack', { entities: ['Vera Example', 'nobody at all'] });
    expect(validateAgainstSchema(brief, RESPONSE_SCHEMAS.context_pack)).toEqual([]);
    expect(brief).toMatchObject({ entities: ['Vera Example', 'nobody at all'], cards: [{ slug: 'people/vera-example', source_id: 'team', summary: 'Vera paints boats.' }], open_threads: [{ kind: 'commitment', text: 'Vera owes a sketch' }], entity_facts: [{ fact: 'Vera owes a sketch', slug: 'people/vera-example' }] });
    expect(brief.facts.length).toBeLessThanOrEqual(10);
    expect(brief.text).toContain('Vera paints boats.');
    expect(JSON.stringify(brief)).not.toContain('broke');
    // The owner hears of it, at the terminal too, unless she says no or OpenClaw asks. Nobody else can ask for it.
    const facts = async (who: typeof bob, more: object) => (await who.call('context_pack', { entities: ['Vera Example'], ...more })).entity_facts.length;
    expect([await facts(olga, {}), await facts(olga, { include_private: false }), await facts(bob, {}), await facts(bob, { include_private: true })]).toEqual([2, 1, 1, 1]);
    const typed = async (args: string[], env = {}) => { const { out } = await gbrain(['context-pack', '--entities', 'people/vera-example', '--source', 'team', ...args], '', env); expect(out).toContain('Vera owes a sketch'); return out.includes('broke'); };
    const CLAW = { OPENCLAW_CLI: '1' };
    expect([await typed([]), await typed(['--as', 'bob']), await typed([], CLAW), await typed(['--include-private'], CLAW)]).toEqual([true, false, false, true]);
    // A session that runs already keeps to it when she turns it off for all briefs.
    const notes = async (value: string) => { expect((await gbrain(['config', 'set', 'context.private_notes', value])).code).toBe(0); return facts(olga, {}); };
    expect([await notes('false'), await typed([]), await notes('true')]).toEqual([1, false, 2]);
    const small = await bob.call('context_pack', { entities: ['Vera Example'], budget_tokens: 60 });
    expect(small.budget_used).toBeLessThanOrEqual(60);
    expect(small.dropped_count).toBeGreaterThan(0);

    // The first call only says where the session starts.
    const since = (await bob.call('delta', { session_id: 'one' })).since;
    expect(Math.abs(Date.parse(since) - Date.now())).toBeLessThan(10_000);
    await put(bob, 'people/wilma-example', '---\ntitle: Wilma Example\ntype: person\n---\nWilma sails.\n');
    await remember(bob, 'Vera sold a boat', { kind: 'event', visibility: 'world' });
    await put(olga, 'plans/secret-boat', '---\ntitle: Secret boat\nvisibility: private\n---\nBuy it.\n');
    await remember(olga, 'Vera lies', { kind: 'fact', visibility: 'private' });
    const has = (d: any) => [d.pages.some((r: any) => r.slug === 'people/wilma-example'), d.facts.some((r: any) => r.fact === 'Vera sold a boat')];
    for (const who of [bob, olga]) {
      const all = await who.call('delta', { since });
      expect(validateAgainstSchema(all, RESPONSE_SCHEMAS.delta)).toEqual([]);
      expect(has(all)).toEqual([true, true]);
      const open = who === olga ? await who.call('delta', { since, include_private: false }) : all;
      expect(JSON.stringify(open)).not.toMatch(/secret-boat|Vera lies/);
      if (who === olga) expect(JSON.stringify(all)).toMatch(/secret-boat.*Vera lies/);
    }
    // A session with what is private and one without are two, so no cursor of the second one names a private page.
    const placed = async (more: object) => (await olga.call('delta', { session_id: 'two', ...more })).next_cursor?.cursor;
    await placed({ since });
    await placed({ include_private: false, since: new Date().toISOString() });
    expect(Buffer.from((await placed({ include_private: false })) ?? '', 'base64url').toString()).not.toContain('secret-boat');
    // One at a time brings each of them, and none twice.
    let cursor = (await bob.call('delta', { since })).next_cursor.cursor;
    const empty = await soon(async () => { const d = await bob.call('delta', { cursor }); cursor = d.next_cursor.cursor; return d; }, d => d.pages.length + d.facts.length === 0);
    expect([empty.pages, empty.facts, empty.has_more]).toEqual([[], [], false]);
    expect((await bob.call('delta', { cursor })).next_cursor.cursor).toBe(cursor);
    // The session goes on where it was, also after a restart, and nobody else is in it.
    expect(has(await bob.call('delta', { session_id: 'one' }))).toEqual([true, true]);
    const again = await session('bob', 'team');
    expect(has(await again.call('delta', { session_id: 'one' }))).toEqual([false, false]);
    expect((await olga.call('delta', { session_id: 'one' })).pages).toEqual([]);
    expect((await gbrain(['delta', '--since', since, '--source', 'team'])).out).toContain('people/wilma-example');
    for (const args of [{}, { cursor: 'x' }, { since: 'monday' }, { since, counterparty: 'vera' }]) expect((await bob.call('delta', args)).refused).toBe('invalid_params');
    expect((await bob.call('context_pack', { entities: 7 })).refused).toBe('invalid_params');
    await Promise.all([bob.end(), olga.end(), again.end()]);
  }, 90_000);

  test('a broad question is answered from the pages and facts that the caller may read, and never without a model', async () => {
    const asked: string[] = [];
    let says = JSON.stringify({ answer: 'Xaver builds kites [people/xaver-example] and likes wind [people/xaver-example].', citations: [{ page_slug: 'people/xaver-example', row_num: null, citation_index: 1 }], gaps: ['Where he lives'] });
    const model = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async r => {
      asked.push(await r.text());
      return Response.json({ id: 'x', object: 'chat.completion', created: 1, model: 'tiny', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: says } }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } });
    } });
    const none = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', VOYAGE_API_KEY: '', GOOGLE_GENERATIVE_AI_API_KEY: '' };
    const vars = { ...none, GBRAIN_MODEL: 'litellm:tiny', LITELLM_BASE_URL: `http://127.0.0.1:${model.port}/v1`, LITELLM_API_KEY: 'x' };
    const [bob, olga, bare] = [await session('bob', 'team', [], vars), await session('olga', 'team', [], vars), await session('bob', 'team', [], none)];
    await bob.call('put_page', { slug: 'people/xaver-example', content: '---\ntitle: Xaver Example\ntype: person\ndate: 2026-03-04\n---\nXaver builds kites.\n' });
    await bob.call('remember', { fact: 'Xaver likes strong wind for kites', entity: 'people/xaver-example', provenance: 'a talk', visibility: 'world', source_id: 'team' });
    await olga.call('put_page', { slug: 'plans/kites', content: '---\ntitle: Kites\nvisibility: private\n---\nXaver builds kites that nobody wants.\n' });
    const question = 'What do we know about Xaver and kites?';
    const said = await bob.call('synthesize', { question });
    expect(validateAgainstSchema(said, RESPONSE_SCHEMAS.synthesize)).toEqual([]);
    expect(said).toMatchObject({ sources: ['people/xaver-example'], citations: [{ slug: 'people/xaver-example', source_id: 'team' }], gaps: ['Where he lives'], synthesis_status: 'ok', cost: { model: 'litellm:tiny', input_tokens: 7, output_tokens: 5 } });
    expect(said.answer).toContain('Xaver builds kites');
    expect(asked).toHaveLength(1);
    expect([asked[0]!.includes('Xaver builds kites.'), asked[0]!.includes('Xaver likes strong wind'), asked[0]!.includes('date=\\"2026-03-04\\"'), asked[0]!.includes('nobody wants')]).toEqual([true, true, true, false]);
    // Her answer is hers alone, so what only she may read is in it.
    await olga.call('synthesize', { question });
    expect(asked[1]).toContain('nobody wants');
    says = 'no envelope';
    expect(await bob.call('synthesize', { question })).toMatchObject({ synthesis_status: 'extractive_fallback', sources: expect.arrayContaining(['people/xaver-example']) });
    expect((await bob.call('synthesize', { question: ' ' })).refused).toBe('invalid_params');
    expect((await bob.call('synthesize', { question, since: 'spring' })).refused).toBe('invalid_params');
    // A month in the question is a window, and so is one that is passed.
    expect((await bob.call('synthesize', { question: 'What did Xaver build in March 2026?' })).warnings).toContain('WINDOW_FROM_QUESTION');
    expect(asked.pop()).toContain('Xaver builds kites.');
    expect((await bob.call('synthesize', { question, since: '2026-04', until: '2026-05' })).warnings).toContain('WINDOW_EXCLUDED_1_PAGES');
    expect(asked.pop()).not.toContain('Xaver builds kites.');
    expect((await bob.call('synthesize', { question, source_id: 'olga' })).refused).toBe('unknown_source');
    const refused = await bare.call('synthesize', { question });
    expect(refused.refused).toBe('unavailable');
    expect(asked).toHaveLength(3);
    await Promise.all([bob.end(), olga.end(), bare.end()]);
    model.stop(true);
  }, 90_000);

  test('a text is kept once, however often it is sent, and never over another page', async () => {
    const [carol, bob] = await Promise.all([session('carol', 'team'), session('bob', 'team')]);
    const note = { content: 'The snorble pump leaks.\n\nSee [[people/alice-example]].', request_id: 'c1' };
    const kept = await carol.call('capture', note);
    expect(kept.slug).toMatch(/^inbox\/\d{4}-\d\d-\d\d-[0-9a-f]{8}$/);
    expect(kept).toMatchObject({ source_id: 'team', state: 'committed', channel: 'capture', request_id: 'c1' });
    const [page, whole] = [await carol.call('get_page', { slug: kept.slug }), await carol.call('get_page', { slug: kept.slug, include_content: true })];
    expect({ type: page.type, at: page.frontmatter.captured_at, via: page.frontmatter.captured_via, words: whole.content.includes(note.content) }).toEqual({ type: 'note', at: expect.any(String), via: 'capture-mcp', words: true });
    // The time in it is another one by now, and it is the same call.
    expect((await carol.call('capture', note)).revision).toBe(kept.revision);
    expect((await carol.call('capture', { ...note, content: 'Another' })).refused).toBe('idempotency_conflict');
    expect(await bob.call('capture', { content: note.content })).toMatchObject({ slug: kept.slug, revision: kept.revision, noop: true });
    expect((await bob.call('capture', { content: 'Mine', slug: 'older' })).refused).toBe('revision_required');
    // More on its page leaves the text there. Once it's gone from there, nobody is told that it's kept.
    const added = await carol.call('put_page', { slug: kept.slug, content: whole.content.concat('\nFixed on Monday.\n'), expected_revision: kept.revision });
    expect(await bob.call('capture', { content: note.content.replaceAll('\n', '\r\n') })).toMatchObject({ slug: kept.slug, revision: added.revision, noop: true });
    await carol.call('put_page', { slug: kept.slug, content: '# Pumps\n\nNothing to do.\n', expected_revision: added.revision });
    const lost = await bob.call('capture', { content: note.content });
    expect(lost).toMatchObject({ refused: 'revision_required', why: expect.stringContaining(kept.slug) });
    expect((await bob.call('capture', { content: ' \n ' })).refused).toBe('invalid_params');
    const event = await bob.call('capture', { content: 'We met.', slug: 'events/met', type: 'event', who: 'people/alice-example, people/bob-example', where: 'Lisbon' });
    expect((await bob.call('get_page', { slug: event.slug })).type).toBe('event');
    const own = await bob.call('capture', { content: '---\nvisibility: private\n---\nThe grommish letter', source_id: 'bob' });
    expect(own.visibility).toBe('private');
    expect((await carol.call('get_page', { slug: own.slug, source_id: 'bob' })).refused).toBe('page_not_found');
    const typed = await gbrain(['capture', 'The flimwick valve', '--source', 'team', '--quiet']);
    expect({ code: typed.code, out: typed.out }).toEqual({ code: 0, out: expect.stringMatching(/^inbox\/\S+\n$/) });
    expect((await carol.call('query', { query: 'flimwick' }))[0].slug).toBe(typed.out.trim());
    const piped = await gbrain(['capture', '--stdin', '--slug', 'notes/piped', '--source', 'team', '--json'], '# Piped\n');
    expect(piped.json()).toMatchObject({ slug: 'notes/piped', status: 'created_or_updated', source_kind: 'capture-cli', revision: expect.any(String), source_id: 'team' });
    expect((await gbrain(['capture', 'x', '--slug', 'notes/piped', '--source', 'team'])).code).not.toBe(0);
    await Promise.all([carol.end(), bob.end()]);
  }, 60_000);

  test('a part of a long page doesn\'t replace the page, and a page is emptied only by whoever says so', async () => {
    const mcp = await session('bob'), long = `---\ntitle: Long\n---\n\n${'A line of a long page that nobody reads at once.\n'.repeat(12_000)}`;
    const { revision } = await mcp.call('put_page', { slug: 'notes/long', content: long });
    const got = await mcp.call('get_page', { slug: 'notes/long' });
    expect([got.revision, got.truncated, got.window.text.length < long.length / 2]).toEqual([revision, true, true]);
    const content = `${got.window.text}One more line.\n`, ask = (more: object, name = 'put_page') => mcp.call(name, { slug: 'notes/long', content, ...more });
    expect(await ask({ expected_revision: revision })).toMatchObject({ refused: 'page_shrink_refused', instead: expect.stringContaining('allow_shrink') });
    expect(await ask({ expected_revision: revision }, 'capture')).toMatchObject({ refused: 'page_shrink_refused', instead: expect.stringContaining('put_page') });
    expect(await ask({ force: true })).toMatchObject({ refused: 'revision_required' });
    expect(await ask({ expected_revision: revision, content: '' })).toHaveProperty('refused');
    expect((await gbrain(['get', 'notes/long', '--json'])).json().revision).toBe(revision);
    const short = await ask({ expected_revision: revision, allow_shrink: true });
    expect(short.revision).not.toBe(revision);
    expect(await ask({ expected_revision: short.revision, content: '' })).toMatchObject({ refused: 'invalid_params', instead: expect.stringContaining('allow_empty') });

    const fields = '---\ntitle: Long\n---\n', none = await gbrain(['put', 'notes/long', '--source', 'bob', '--force'], fields);
    expect([none.code === 0, none.err]).toEqual([false, expect.stringContaining('allow_empty')]);
    const done = await gbrain(['put', 'notes/long', '--source', 'bob', '--force', '--allow-empty'], fields);
    expect(done.code, done.err).toBe(0);
    await mcp.end();
  });

  test('a line is added to a timeline in its place, once, and the rest of the page stays', async () => {
    const carol = await session('carol', 'team');
    const body = '# Dana\n\nLikes  tea.\n\n## Timeline\n\n- **2026-03-01** | chat — Joined\n';
    await carol.call('put_page', { slug: 'people/dana-example', content: body });
    const entry = { slug: 'people/dana-example', date: '2026-04-02', summary: 'Moved to Porto', source: 'chat with Dana' };
    const added = await carol.call('add_timeline_entry', entry);
    expect(added).toMatchObject({ status: 'ok', state: 'committed', bullet: '- **2026-04-02** | chat with Dana — Moved to Porto' });
    expect(await carol.call('add_timeline_entry', entry)).toMatchObject({ status: 'skipped', reason: 'duplicate' });
    const text = (await carol.call('get_page', { slug: entry.slug, include_content: true })).content as string;
    expect(text.replace(`${added.bullet}\n`, '').endsWith(body)).toBe(true);
    expect(await carol.call('add_timeline_entry', { ...entry, date: '2026-02-30' })).toMatchObject({ refused: 'invalid_params' });
    expect((await carol.call('add_timeline_entry', { ...entry, slug: 'people/nobody-example' })).refused).toBe('page_not_found');
    // --source says from whom it is, and names no source of the brain.
    const typed = await gbrain(['timeline-add', entry.slug, '2026-05-01', 'Bought a boat', '--source', 'a letter'], '', { GBRAIN_SOURCE: 'team' });
    expect({ code: typed.code, err: typed.err }).toMatchObject({ code: 0 });
    expect((await carol.call('get_page', { slug: entry.slug, include_content: true })).content).toContain('- **2026-05-01** | a letter — Bought a boat');
    await carol.end();
  }, 60_000);

  test('a correction puts the fact right and keeps the rule, and only the owner decides for everybody', async () => {
    const [alice, carol, olga] = await Promise.all([session('alice', 'team'), session('carol', 'team'), session('olga', 'team')]);
    const facts = async (who: typeof alice, entity: string) => (await who.call('recall', { entity })).facts.map((f: { fact: string }) => f.fact);
    const about = { provenance: 'chat', content_origin: 'user_said' };
    // Her own.
    const wrong = await alice.call('remember', { ...about, fact: 'Erin is the CTO', entity: 'people/erin-example' });
    const mine = { rule: 'Never call Erin the CTO.', fact_id: String(wrong.id), corrected_fact: 'Erin is VP Engineering', request_id: 'r1' };
    const done = await alice.call('correct', mine);
    expect(done).toMatchObject({ state: 'committed', scope: 'me', source_id: 'alice', effect: { rule: 'active', fact: 'replaced', standing: false }, next: null });
    expect(await facts(alice, 'people/erin-example')).toEqual(['Erin is VP Engineering']);
    const again = await alice.call('correct', mine);
    expect({ ...again, note: done.note }).toEqual(done);
    expect(await alice.call('correct', { receipt_id: done.receipt_id })).toEqual(done);
    // The same request_id with something else changes nothing, also if the first call had no fact.
    const other_fact = await alice.call('remember', { fact: 'Erin lives in Bergen', provenance: 'chat' });
    const plain = { rule: 'Write short mails.', request_id: 'r2' };
    expect((await alice.call('correct', plain)).state).toBe('committed');
    for (const reused of [
      { ...plain, fact_id: String(other_fact.id) }, { ...plain, fact_id: String(other_fact.id), corrected_fact: 'Erin lives in Oslo' },
      { ...plain, rule: 'Write long mails.', fact_id: String(other_fact.id) }, { rule: mine.rule, request_id: 'r1' }, { ...mine, rule: 'Call Erin the VP.' },
    ]) expect((await alice.call('correct', reused)).refused).toBe('idempotency_conflict');
    expect((await alice.call('remember', { fact: 'Erin moved to Oslo', provenance: 'chat', replaces: String(other_fact.id) })).refused).toBeUndefined();
    expect((await alice.call('correct', plain)).state).toBe('committed');
    expect((await alice.call('correct', { rule: mine.rule })).refused).toBe('rule_exists');
    const rule = await alice.call('get_page', { slug: `rules/${done.rule_id}`, source_id: 'alice' });
    expect(rule).toMatchObject({ type: 'rule', visibility: 'private', frontmatter: { status: 'active', rule: mine.rule, receipt: done.receipt_id } });
    for (const other of [carol, olga]) {
      expect((await other.call('get_page', { slug: `rules/${done.rule_id}`, source_id: 'alice' })).refused).toBe('page_not_found');
      expect((await other.call('correct', { receipt_id: done.receipt_id })).refused).toBe('correct_receipt_not_found');
    }
    // A fact that is taken back and not replaced.
    const open = await alice.call('remember', { ...about, fact: 'Grace has a boat', entity: 'people/grace-example', share: true });
    expect(await alice.call('correct', { rule: 'Never mention the boat to Grace.', fact_id: String(open.id) })).toMatchObject({ state: 'committed', source_id: 'alice', effect: { fact: 'withdrawn' } });
    const left = await carol.call('get_page', { slug: 'memory/unattributed', source_id: 'team', include_content: true });
    expect(left.content).toContain('corrected');
    expect(left.content).not.toContain('Never mention');
    // For everybody: a member proposes it.
    const shared = await carol.call('remember', { ...about, fact: 'Frank left', entity: 'people/frank-example', share: true });
    const ours = { rule: 'Never say that Frank left.', fact_id: String(shared.id), scope: 'team' };
    const asked = await carol.call('correct', ours);
    expect(asked).toMatchObject({ state: 'proposed', effect: { rule: 'proposed', fact: 'unchanged' }, next: { who: 'owner', mcp: { tool: 'correct', arguments: { ...ours, source_id: 'team' } } } });
    expect(await facts(carol, 'people/frank-example')).toEqual(['Frank left']);
    const slug = `rules/${asked.rule_id}`;
    const proposed = await carol.call('get_page', { slug, include_content: true });
    expect(await carol.call('put_page', { slug, content: proposed.content.replace('status: proposed', 'status: active'), expected_revision: proposed.revision })).toMatchObject({ refused: 'rule_owner_only' });
    expect((await carol.call('delete_page', { slug, expected_revision: proposed.revision })).refused).toBe('rule_owner_only');
    expect((await carol.call('correct', { rule: 'Only for me' })).refused).toBe('rule_owner_only');
    const agreed = await olga.call(asked.next.mcp.tool, asked.next.mcp.arguments);
    expect(agreed).toMatchObject({ state: 'committed', effect: { rule: 'active', fact: 'withdrawn' } });
    expect(await facts(carol, 'people/frank-example')).toEqual([]);
    // Sent again, the fact is gone already, and the answer is the same.
    expect(await olga.call(asked.next.mcp.tool, asked.next.mcp.arguments)).toEqual({ ...agreed, note: expect.any(String) });
    expect((await carol.call('get_page', { slug })).frontmatter).toMatchObject({ status: 'active', attribution: expect.stringMatching(/carol|codex.*approved/) });
    // At the terminal it is the owner.
    const typed = await gbrain(['correct', 'Write dates as 2026-03-01.', '--scope', 'team', '--source', 'team', '--json']);
    expect(typed.json()).toMatchObject({ state: 'committed', effect: { rule: 'active', fact: 'unchanged' } });
    expect((await gbrain(['correct', 'status', typed.json().receipt_id])).out).toContain('is active');
    expect((await gbrain(['correct', '--scoped', 'Drafts only', '--json'])).json().code).toBe('engine_capability_missing');
    await Promise.all([alice.end(), carol.end(), olga.end()]);
  }, 60_000);

  test('at the terminal every source of the brain is the user\'s own, also one that nothing was set for', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'sb-'));
    const [notes, at] = [join(bare, 'notes'), join(bare, 'b')];
    const here = (...args: string[]) => gbrain(args, '', { GBRAIN_HOME: bare, GBRAIN_SOURCE: 'notes' });
    try {
      mkdirSync(join(bare, '.gbrain'));
      writeFileSync(join(bare, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: at, rust_next_bin: PROGRAM }));
      writeFileSync(join(bare, 'sources.json'), JSON.stringify([{ source: 'notes', root: notes, branch: 'main' }]));
      expect(Bun.spawnSync(['git', 'init', '-q', '-b', 'main', notes]).exitCode).toBe(0);
      expect(await Bun.spawn([PROGRAM, 'create', at, '--columns', '{"tiny_4":4}', '--sources', join(bare, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
      for (const [scope, rule] of [['me', 'Ben never had a boat.'], ['team', 'Nobody here has a boat.']] as const) {
        const { id } = (await here('remember', `Ben has a ${scope} boat`, '--entity', 'people/ben-example', '--provenance', 'a talk', '--json')).json();
        const say = async () => (await here('correct', rule, '--fact-id', id, '--scope', scope, '--json')).json();
        const done = await say();
        expect(done).toMatchObject({ state: 'committed', source_id: 'notes', effect: { rule: 'active', fact: 'withdrawn' } });
        expect(await say()).toEqual(done);
      }
    } finally {
      await Bun.spawn([PROGRAM, 'stop', at], { stdout: 'ignore' }).exited;
      rmSync(bare, { recursive: true, force: true });
    }
  }, 60_000);

  test('a long answer comes in parts that together are the whole one, and no part names a page that somebody may not read', async () => {
    const [bob, olga] = [await session('bob', 'team'), await session('olga', 'team')];
    const since = new Date(Date.now() - 1000).toISOString();
    const text = (i: number) => `Zorbel ${i} meets [[people/zorbel-example]]. ${`The zorbel ${i} has größer wheels than the last one. `.repeat(45)}`;
    const names = Array.from({ length: 30 }, (_, i) => `zorbels/z-${String(i).padStart(2, '0')}`);
    await bob.call('put_page', { slug: 'people/zorbel-example', content: '---\ntitle: Zed Example\ntype: person\n---\nHe is here.\n' });
    for (const [i, slug] of names.entries()) await bob.call('put_page', { slug, content: `---\ntitle: Number ${i}\ntype: zorbel\n---\n${text(i)}\n` });
    for (const i of [1, 2, 3]) await olga.call('put_page', { slug: `zorbels/secret-${i}`, content: `---\ntitle: Secret ${i}\ntype: zorbel\nvisibility: private\n---\n${text(i)}\n` });
    /** Every part, each asked for as the one before it says. */
    const parts = async (who: typeof bob, name: string, args: object) => {
      const all = [];
      for (let next: any = args; next;) {
        const part = await who.whole(name, next);
        all.push(part);
        expect(part.content.reduce((n, c) => n + Buffer.byteLength(c.text), 0)).toBeLessThanOrEqual(48_000);
        expect(all.length).toBeLessThan(30);
        const said = part.content.slice(1).map(c => c.text).join('\n');
        next = [`Next part: ${name} `, `fix: ${name} `].flatMap(call => (said.includes(call) ? [JSON.parse(said.split(call)[1]!.split('\n')[0]!)] : []))[0];
      }
      return all;
    };
    const slugs = (all: Awaited<ReturnType<typeof parts>>) => all.flatMap(part => { const said = JSON.parse(part.content[0]!.text); return said.results ?? said; }).map((r: any) => r.slug ?? r.from_slug);
    for (const [name, args] of [['search', { query: 'zorbel wheels', limit: 40 }], ['query', { query: 'zorbel wheels' }], ['query', { types: ['zorbel'], limit: 40 }], ['recall', { query: 'zorbel wheels' }], ['get_backlinks', { slug: 'people/zorbel-example', limit: 200 }]] as Array<[string, any]>) {
      const all = await parts(bob, name, args);
      if (name !== 'get_backlinks') expect(all.length).toBeGreaterThan(1);
      expect(JSON.stringify(all)).not.toContain('secret-');
      if (name === 'search' || name === 'query') {
        const typed = await gbrain(['--as', 'bob', name, ...(args.query ? [args.query] : ['--types', 'zorbel']), '--limit', String(args.limit ?? 10), '--json']);
        const whole = typed.json();
        expect(slugs(all)).toEqual((whole.results ?? whole).map((r: any) => r.slug));
      } else expect(slugs(all).toSorted()).toEqual(names);
      if (name !== 'recall') expect(slugs(await parts(olga, name, { ...args, limit: 60 }))).toContain('zorbels/secret-1');
    }
    const news = [await bob.whole('delta', { since, session_id: 'zorbels' })];
    while (JSON.parse(news.at(-1)!.content[0]!.text).has_more) news.push(await bob.whole('delta', { session_id: 'zorbels' }));
    expect(JSON.stringify(news)).not.toContain('secret-');
    expect(new Set(news.flatMap(d => JSON.parse(d.content[0]!.text).pages.map((r: any) => r.slug)))).toEqual(new Set(['people/zorbel-example', ...names]));
    const edit = await bob.call('get_page', { slug: names[0]!, include_content: true });
    expect([edit.content.includes(text(0)), 'compiled_truth' in edit]).toEqual([true, false]);
    await Promise.all([bob.end(), olga.end()]);
  }, 120_000);

  test('how much is remembered in a conversation is said, and nothing is saved', async () => {
    const [alice, reader] = await Promise.all([session('alice', 'team'), session('alice', 'team', ['--access', 'read-only'])]);
    const said = [];
    for (const mode of ['off', 'salient', 'all', 'brain']) said.push(await alice.call('memory_conversation_mode', { mode }));
    expect(said.map(r => [r.mode, r.effective_mode, r.persisted])).toEqual([['off', 'off', false], ['salient', 'salient', false], ['all', 'all', false], ['brain', 'off', false]]);
    expect(new Set(said.map(r => r.rule_text)).size).toBe(3);
    expect((await alice.call('memory_conversation_mode', { mode: 'loud' })).refused).toBe('invalid_params');
    expect((await reader.call('memory_conversation_mode', { mode: 'all' })).refused).toBe('permission_denied');
    await Promise.all([alice.end(), reader.end()]);
  }, 60_000);

  test('the engine takes every argument that a tool shows', async () => {
    const agent = await session(undefined, 'team');
    for (const { name, inputSchema } of (await agent.tools()).filter(t => !READS.includes(t.name))) {
      for (const argument of Object.keys(inputSchema.properties)) {
        const { why = '' } = await agent.call(name, { [argument]: 'x' });
        expect({ name, argument, taken: !why.includes("doesn't take") }).toEqual({ name, argument, taken: true });
      }
      expect((await agent.call(name, { other: 'x' })).why).toContain("doesn't take other");
    }
    for (const name of READS) expect((await agent.call(name, { ...(LINKS.includes(name) ? {} : { query: 'x' }), other: 'x' })).why).toContain("doesn't support other");
    await agent.end();
  }, 60_000);

  test('a member who is disabled saves nothing more, also in an open session', async () => {
    const carol = await session('carol', 'team');
    const page = (slug: string) => ({ slug, content: 'x\n' });
    expect((await carol.call('put_page', page('c/one'))).status).toBe('created_or_updated');
    await change({ PutMember: { id: 'carol', email: 'carol@example.com', disabled: true } });
    expect((await carol.call('put_page', page('c/two'))).refused).toBe('permission_denied');
    expect((await carol.call('get_page', { slug: 'c/one' })).refused).toBe('permission_denied');
    await carol.end();
  }, 60_000);
});
