/**
 * `gbrain engine copy` and `gbrain engine compare` with the real engine: a made-up brain with a row of every kind, copied, held against the original, and then used.
 *
 * 1. Protects: all of a brain is in its copy, a member finds no private word there, a copy that was cut short goes on, and pages can be opened and changed there without losing a row.
 * 2. Fails when: a row or a private mark that differs on either side ends in success, a cut-short copy ends as a whole one, a commit that others get has a private word, or a change to a page takes a fact, take, link or entry with it.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. Seam: the command gets an open brain. The questions to the copy run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BringOver } from '../../src/commands/engine-bring-over.ts';
import { A_COPY, runEngineCopy } from '../../src/commands/engine-copy.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { fillBrain, LONG_NUMBERS_SAID } from './brain-with-everything.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = mkdtempSync(join(tmpdir(), 'cp-'));
const dir = join(home, 'copy');
let engine: BrainEngine;

async function run(command: 'copy' | 'compare', to: string, args: string[] = [], bin = PROGRAM) {
  const [out, err]: [string[], string[]] = [[], []];
  // The command closes the brain it opened, and this one stays open.
  const open = async () => Object.create(engine, { disconnect: { value: async () => undefined } }) as BrainEngine;
  const code = await runEngineCopy(command, ['--to', to, ...args], { open, bin, out: l => out.push(l), err: l => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const env = (of: string) => {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  return { ...rest, GBRAIN_HOME: of, GBRAIN_SEARCH_ARMS: 'keyword' };
};
/** Has gbrain use the copy `to`, from the home `of`. */
function use(of: string, to: string): void {
  mkdirSync(join(of, '.gbrain'), { recursive: true });
  writeFileSync(join(of, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: to, rust_next_bin: PROGRAM }));
}
async function gbrain(of: string, args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: env(of), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
/** All that `who` gets from the copy, by words alone. */
async function answer(words: string, who: string, of = home, ...flags: string[]): Promise<string> {
  const { out, err, code } = await gbrain(of, ['query', words, '--as', who, ...flags]);
  if (code !== 0) throw new Error(err);
  return flags.length ? out : `${out}${err}`;
}
const finds = async (words: string, who: string, of = home): Promise<string[]> => (JSON.parse(await answer(words, who, of, '--json')) as Array<{ slug: string; citation: { source: string } }>).map(r => `${r.citation.source}/${r.slug}`).sort();

/** An agent of `member` with `gbrain serve`, whose key saves to `source`. */
async function agent(of: string, member: string, source: string) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--stdio-member', member, '--save-to', source], { env: env(of), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const lines = p.stdout.getReader();
  let text = '', id = 0;
  const ask = async (method: string, params: object): Promise<any> => {
    p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    while (!text.includes('\n')) {
      const { value, done } = await lines.read();
      if (done) throw new Error('gbrain serve ended');
      text += new TextDecoder().decode(value);
    }
    const line = text.slice(0, text.indexOf('\n'));
    text = text.slice(line.length + 1);
    return JSON.parse(line).result;
  };
  await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  return {
    /** The answer, or the code it was refused with. */
    call: async (name: string, args: object): Promise<any> => {
      const result = await ask('tools/call', { name, arguments: args });
      const said = JSON.parse(result.content[0].text);
      return result.isError ? { refused: said.error, why: said.message } : said;
    },
    end: async () => { p.stdin.end(); await p.exited; },
  };
}
/** The answer once it's as it should be, or the last one. The engine commits by itself. */
async function soon<T>(ask: () => T | Promise<T>, good: (said: T) => boolean): Promise<T> {
  const until = Date.now() + 30_000;
  for (;;) {
    const said = await ask();
    if (good(said) || Date.now() > until) return said;
    await Bun.sleep(200);
  }
}
const git = (to: string, source: string, ...args: string[]) => {
  const p = Bun.spawnSync(['git', ...args], { cwd: join(to, 'files', source) });
  expect(p.stderr.toString()).toBe('');
  return p.stdout.toString();
};
/** Everything that whoever gets this repository gets: each file, name and message of each commit, and what no commit names any more. */
const inGit = (to: string, source: string) => git(to, source, 'cat-file', '--batch-all-objects', '--batch', '--unordered');
const stop = (of: string) => { Bun.spawnSync(['pkill', '-f', of]); };
const revision = (said: { err: string }) => /revision ([0-9a-f]{64}):/.exec(said.err)?.[1] ?? '';

describe.skipIf(!PROGRAM)('copying a brain into the real engine', () => {
  beforeAll(async () => {
    engine = url ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect((url ? { engine: 'postgres', database_url: url } : { engine: 'pglite' }) as never);
    await engine.initSchema();
    await fillBrain(engine, 300);
  }, 300_000);
  afterAll(async () => {
    stop(home);
    await engine?.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('refuses first, and touches nothing', async () => {
    await engine.executeRaw("INSERT INTO tasks (owner_id, task_id, title) VALUES ('alice', 't1', 'Call Bob')");
    const refused = await run('copy', dir);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--leave-out tasks');
    expect(existsSync(dir)).toBe(false);
    await engine.executeRaw('DELETE FROM tasks');
  });

  test('a folder with something else in it needs another folder, and stays as it was', async () => {
    const other = join(home, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'notes.txt'), 'mine');
    const refused = await run('copy', other);
    expect([refused.code, refused.err]).toEqual([1, expect.stringContaining('Run the command again with a new folder.')]);
    expect(refused.err).not.toContain('What is copied so far stays');
    expect(readdirSync(other)).toEqual(['notes.txt']);
  });

  test('a copy that is cut short isn\'t one, and goes on to the end', async () => {
    const cut = join(home, 'cut.sh');
    // The first line goes on at once: the engine answers it before the rest is sent.
    writeFileSync(cut, `#!/bin/sh\nif [ "$1" = copy ]; then { IFS= read -r first; printf '%s\\n' "$first"; head -n 250; } | "${PROGRAM}" copy "$2"; else exec "${PROGRAM}" "$@"; fi\n`);
    chmodSync(cut, 0o755);
    const short = await run('copy', dir, [], cut);
    expect([short.code, short.err]).toEqual([1, expect.stringContaining('the other side stopped before the end')]);
    expect((await run('compare', dir)).err).toContain('was stopped before its end');
    const rest = await run('copy', dir);
    expect(rest.err).toMatch(/Going on after row [1-9]/);
    expect([rest.code, rest.out]).toEqual([0, expect.stringContaining('Everything is there.')]);
    // Nobody may take it for a moved brain.
    expect(rest.out.split('\n').at(-1)).toBe(A_COPY);
    const again = await run('copy', dir, ['--json']);
    expect(JSON.parse(again.out)).toMatchObject({ ok: true, about: A_COPY, private_marks: { count: 0 }, differences: { count: 0 }, hidden_only_here: { count: 0 } });
  }, 120_000);

  test('a member finds what is open in Postgres, and no private word', async () => {
    use(home, dir);
    expect(await finds('lighthouse', 'alice')).toContain('default/meetings/secret');
    expect(await finds('submarine', 'alice')).toEqual(['default/notes/labelled']);
    for (const words of ['lighthouse', 'submarine', 'quietly']) expect({ words, found: await finds(words, 'bob') }).toEqual({ words, found: [] });
    // Postgres shows Bob no private page in his own source either.
    for (const words of ['payroll', 'leave']) expect({ words, found: await finds(words, 'bob') }).toEqual({ words, found: [] });
    // What Postgres shows nobody, the owner doesn't find either: what waits to be made again, passages of an older text, what came from outside.
    for (const who of ['alice', 'bob']) for (const words of ['windmill', 'orchard', 'sextant', 'marzipan']) expect({ who, words, found: await finds(words, who) }).toEqual({ who, words, found: [] });
    const shown = await answer('Alice works', 'alice');
    expect(shown).toContain('Alice works at Widget');
    for (const word of ['zeppelin', 'sank', 'swam', 'harpoon', 'kite']) expect(shown).not.toContain(word);
    expect(await finds('payroll', 'alice')).toEqual(['work/notes/salary']);
    expect(await finds('harbour cranes', 'bob')).toContain('default/companies/acme-example');
  }, 120_000);

  test('a program that isn\'t there is an answer, not a wait', async () => {
    const none = await run('compare', dir, [], join(home, 'nothing-here'));
    expect([none.code, none.err]).toEqual([1, expect.stringContaining('nothing-here')]);
  });

  const changes: Array<[string, string, string]> = [
    ['a page is private now', `UPDATE pages SET frontmatter = '{"visibility": "private"}' WHERE slug = 'companies/acme-example'`, "UPDATE pages SET frontmatter = '{}' WHERE slug = 'companies/acme-example'"],
    ['a fact is private now', "UPDATE facts SET visibility = 'private' WHERE fact = 'Somebody sails'", "UPDATE facts SET visibility = 'world' WHERE fact = 'Somebody sails'"],
    ['a source is private now', `UPDATE sources SET config = '{"private_to": "bob"}' WHERE id = 'desk'`, `UPDATE sources SET config = '{"federated": true}' WHERE id = 'desk'`],
    ['a version is private now', `UPDATE page_versions SET frontmatter = '{"visibility": "private"}' WHERE change_reason = 'moved'`, "UPDATE page_versions SET frontmatter = '{}' WHERE change_reason = 'moved'"],
    ['a page waits to be made again, so it is private now', "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, 'default', 'input_purged' FROM pages WHERE slug = 'companies/acme-example'", "DELETE FROM needs_rederive WHERE derived_id = (SELECT id::text FROM pages WHERE slug = 'companies/acme-example') AND derived_table = 'pages'"],
    ['what came from outside is shown now, and was as good as private', "UPDATE config SET value = 'label' WHERE key = 'trust.read_policy'", "UPDATE config SET value = 'filter' WHERE key = 'trust.read_policy'"],
    ['a version whose timeline is empty now', "UPDATE page_versions SET timeline = '' WHERE change_reason = 'moved'", "UPDATE page_versions SET timeline = NULL WHERE change_reason = 'moved'"],
    ['a word in a page', "UPDATE pages SET compiled_truth = replace(compiled_truth, 'Note 77.', 'Note 78.') WHERE slug = 'many/77'", "UPDATE pages SET compiled_truth = replace(compiled_truth, 'Note 78.', 'Note 77.') WHERE slug = 'many/77'"],
    ['a take', "UPDATE takes SET weight = 0.36 WHERE claim = 'Alice will go'", "UPDATE takes SET weight = 0.35 WHERE claim = 'Alice will go'"],
    ['a new tag', "INSERT INTO tags (page_id, tag) SELECT id, 'new' FROM pages WHERE slug = 'many/5'", "DELETE FROM tags WHERE tag = 'new'"],
    ['a new page', "INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/new', 'note', 'New', 'x')", "DELETE FROM pages WHERE slug = 'notes/new'"],
    ['a link is gone', "UPDATE links SET link_type = 'mentions2' WHERE link_type = 'employs'", "UPDATE links SET link_type = 'employs' WHERE link_type = 'mentions2'"],
    ['a timeline entry', "UPDATE timeline_entries SET summary = 'Met Bob.' WHERE summary = 'Met Alice.'", "UPDATE timeline_entries SET summary = 'Met Alice.' WHERE summary = 'Met Bob.'"],
    ['a new withdrawal', "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'x', 'ee55')", "DELETE FROM fact_withdrawals WHERE fact_hash = 'ee55'"],
  ];
  test('every change on the other side ends in an error, private marks first', async () => {
    await engine.executeRaw("SET session_replication_role = 'replica'");
    for (const [what, change, back] of changes) {
      await engine.executeRaw(change);
      const found = await run('compare', dir, ['--json']);
      const { ok, private_marks, differences } = JSON.parse(found.out) as { ok: boolean; private_marks: { count: number; first: unknown[] }; differences: { count: number } };
      expect({ what, code: found.code, ok }).toEqual({ what, code: 1, ok: false });
      if (what.includes('private') || what.includes('withdrawal')) expect({ what, marks: private_marks.count > 0 }).toEqual({ what, marks: true });
      else expect({ what, marks: private_marks.first }).toEqual({ what, marks: [] });
      expect(private_marks.count + differences.count).toBeGreaterThan(0);
      await engine.executeRaw(back);
    }
    expect((await run('compare', dir)).code).toBe(0);
  }, 300_000);

  test('says at the top of its help that a copy isn\'t a moved brain', async () => {
    const lines: string[] = [];
    expect(await runEngineCopy('copy', ['--help'], { out: l => lines.push(l) })).toBe(0);
    expect(lines.join('\n').startsWith(A_COPY)).toBe(true);
  });

  describe('and using that copy, in another folder', () => {
    const mine = join(home, 'moved');
    const to = join(mine, 'copy');
    const PRIVATE = ['lighthouse', 'submarine', 'quietly', 'payroll', 'windmill', 'marzipan', 'zeppelin', 'harpoon'];
    const SOURCES = ['default', 'alone', 'old', 'desk', 'work', 'hers', 'ledger', 'shelf', 'bench', 'till'];
    const get = (slug: string, ...more: string[]) => gbrain(mine, ['get', slug, ...more]);
    const committed = (source: string, slug: string) => () => git(to, source, 'show', `HEAD:${slug}.md`);
    beforeAll(async () => {
      stop(dir);
      await soon(() => Bun.spawnSync(['pgrep', '-f', `serve ${dir}`]).exitCode, code => code !== 0);
      cpSync(dir, to, { recursive: true, filter: from => !from.endsWith('.sock') });
      use(mine, to);
    }, 60_000);

    test('each open page is a file in Git, and no private word is', async () => {
      expect(existsSync(join(to, 'copying'))).toBe(false);
      for (const source of SOURCES) {
        const all = inGit(to, source);
        for (const word of PRIVATE) expect({ source, word, there: all.includes(word) }).toEqual({ source, word, there: false });
        expect(git(to, source, 'remote')).toBe('');
      }
      expect(git(to, 'default', 'show', 'HEAD:people/taker.md')).toContain('| 1 | The bridge will hold | bet | world |');
      expect(git(to, 'work', 'show', 'HEAD:notes/plan.md')).toContain('The plan in work is about zebras.');
      // Postgres shows nobody else anything of the first, and the only page of the other is private.
      for (const source of ['ledger', 'till']) expect({ source, there: git(to, source, 'ls-tree', '-r', '--name-only', 'HEAD').includes('notes/') }).toEqual({ source, there: false });
      const names = git(to, 'default', 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
      for (const [slug, there] of [['people/alice-example', true], ['many/1', true], ['many/9', false], ['meetings/secret', false], ['notes/labelled', false], ['notes/remade', false], ['notes/deleted', false], ['notes/broken', false]] as const) expect({ slug, there: names.includes(`${slug}.md`) }).toEqual({ slug, there });
    }, 60_000);

    test('its owner opens a page by name, changes it, saves a fact and finds both', async () => {
      const page = await get('people/alice-example');
      expect(page.out).toContain('Alice works at Acme');
      expect(page.out).not.toContain('quietly');
      expect(page.err).toContain('kept_beside');
      const put = (text: string, was: string) => gbrain(mine, ['put', 'people/alice-example', '--expected-revision', was], text);
      const text = `${page.out.trimEnd()}\n\nShe grows saffron.\n`;
      expect((await put(text, revision(page))).code).toBe(0);
      expect((await put(text, revision(page))).err).toContain('revision_conflict');
      expect(await finds('saffron', 'alice', mine)).toEqual(['default/people/alice-example']);
      expect(await finds('saffron', 'bob', mine)).toEqual(['default/people/alice-example']);
      expect(await soon(committed('default', 'people/alice-example'), t => t.includes('saffron'))).toContain('She grows saffron.');
      expect(git(to, 'default', 'log', '-1', '--format=%an <%ae>')).toBe('alice <alice@example.com>\n');

      expect((await gbrain(mine, ['remember', 'Acme sells pelican feed', '--entity', 'companies/acme-example', '--provenance', 'chat', '--source', 'default'])).code).toBe(0);
      expect((await gbrain(mine, ['remember', 'Acme is in debt to a walrus', '--entity', 'companies/acme-example', '--provenance', 'chat', '--visibility', 'private'])).code).toBe(0);
      expect(await soon(committed('default', 'companies/acme-example'), t => t.includes('pelican'))).toContain('Acme sells pelican feed');
      expect(await finds('pelican', 'bob', mine)).toEqual(['default/companies/acme-example']);
      // A private fact is beside the others, on a page that only its owner opens.
      expect([(await get('companies/memory/unattributed')).out, (await get('companies/memory/unattributed', '--as', 'bob')).err]).toEqual([expect.stringContaining('a walrus'), expect.stringContaining('page_not_found')]);
      expect(await answer('Acme walrus', 'bob', mine)).not.toContain('a walrus');
      const facts = JSON.parse((await gbrain(mine, ['recall', '--entity', 'companies/acme-example', '--json'])).out).facts.map((f: { fact: string }) => f.fact);
      expect(facts).toEqual(expect.arrayContaining(['Acme sells pelican feed', 'Acme is in debt to a walrus']));
      expect([(await gbrain(mine, ['search', 'saffron', '--as', 'bob'])).out, (await gbrain(mine, ['search', 'walrus', '--as', 'bob'])).out]).toEqual([expect.stringContaining('people/alice-example'), expect.not.stringContaining('a walrus')]);

      const secret = await get('meetings/secret');
      expect(secret.out).toContain('Nobody may know about the lighthouse.');
      expect(secret.out).toContain('visibility: private');
      const changed = await gbrain(mine, ['put', 'meetings/secret', '--expected-revision', revision(secret), '--json'], secret.out.replace('Nobody may know', 'Nobody ever may know'));
      expect([changed.code, JSON.parse(changed.out)]).toMatchObject([0, { visibility: 'private', persistence: { git_state: 'private' } }]);
      expect((await get('meetings/secret')).out).toContain('Nobody ever may know about the lighthouse.');
    }, 120_000);

    test('so does an agent, and one of somebody else opens and changes nothing private', async () => {
      const [alice, bob] = await Promise.all([agent(mine, 'alice', 'default'), agent(mine, 'bob', 'desk')]);
      const read = async (who: typeof alice, slug: string, source_id = 'default') => who.call('get_page', { slug, source_id, include_content: true });
      const acme = await read(alice, 'companies/acme-example');
      const edited = await alice.call('edit_page', { slug: 'companies/acme-example', source_id: 'default', expected_revision: acme.revision, edits: [{ old_text: 'Acme makes harbour cranes.', new_text: 'Acme makes harbour cranes and trombones.' }] });
      expect(edited.refused).toBeUndefined();
      const found = async (who: typeof alice, query: string) => JSON.stringify(await who.call('query', { query }));
      expect(await found(alice, 'trombones')).toContain('companies/acme-example');
      expect(await found(bob, 'trombones')).toContain('companies/acme-example');
      expect((await soon(committed('default', 'companies/acme-example'), t => t.includes('trombones')))).toContain('trombones');

      const facts = JSON.stringify(await bob.call('recall', { entity: 'companies/acme-example' }));
      expect([facts.includes('Acme sells pelican feed'), facts.includes('walrus')]).toEqual([true, false]);

      const hers = await read(bob, 'people/alice-example');
      expect(hers.content).toContain('She grows saffron.');
      expect(JSON.stringify(hers)).not.toMatch(/quietly|kept_beside/);
      for (const [slug, source] of [['meetings/secret', 'default'], ['notes/labelled', 'default'], ['many/9', 'default'], ['notes/salary', 'work'], ['notes/plan', 'hers'], ['notes/plan', 'ledger']] as const) {
        expect({ slug, source, said: (await read(bob, slug, source)).refused }).toEqual({ slug, source, said: 'page_not_found' });
        expect((await bob.call('put_page', { slug, source_id: source, content: 'mine\n' })).refused).toBeString();
      }
      const plan = await read(bob, 'notes/plan', 'desk');
      const put = await bob.call('put_page', { slug: 'notes/plan', source_id: 'desk', content: plan.content.replace('zebras', 'okapis'), expected_revision: plan.revision });
      expect(put.refused).toBeUndefined();
      expect(await soon(committed('desk', 'notes/plan'), t => t.includes('okapis'))).toContain('okapis');
      const fact = await bob.call('remember', { fact: 'The desk has a hidden drawer', provenance: 'chat' });
      expect(await found(bob, 'okapis')).toContain('notes/plan');
      const kept = () => read(bob, fact.page, 'desk');
      expect(await finds('hidden drawer', 'bob', mine)).toEqual([`desk/${fact.page}`]);
      expect((await kept()).content).toContain('| The desk has a hidden drawer |');
      expect((await bob.call('forget', { fact_id: fact.id })).expired).toBe(true);
      expect((await kept()).content).toContain('~~The desk has a hidden drawer~~');
      await Promise.all([alice.end(), bob.end()]);
    }, 120_000);

    test('what becomes private after the copy is for the brain\'s owner alone, in a source that others read too, and in no commit', async () => {
      const as = (who: string, slug: string, source: string) => get(slug, '--source', source, '--as', who);
      expect((await as('bob', 'notes/plan', 'work')).out).toContain('The plan in work is about zebras.');
      const put = (slug: string, source: string, text: string, ...more: string[]) => gbrain(mine, ['put', slug, '--source', source, '--json', ...more], text);
      const alarm = await put('notes/alarm', 'desk', '---\nvisibility: private\n---\n\nThe alarm is a kazoo.\n');
      expect([alarm.code, JSON.parse(alarm.out)]).toMatchObject([0, { visibility: 'private', persistence: { git_state: 'private' } }]);
      const bench = await get('notes/plan', '--source', 'bench');
      expect((await put('notes/plan', 'bench', '---\nvisibility: private\n---\n\nThe bench is by the kazoo.\n', '--expected-revision', revision(bench))).code).toBe(0);
      // Postgres shows nobody but the owner anything of this source.
      const book = await put('notes/book', 'ledger', 'A kazoo was paid for.\n');
      expect([book.code, JSON.parse(book.out)]).toMatchObject([0, { visibility: 'private', persistence: { git_state: 'private' } }]);
      expect((await put('notes/other', 'ledger', '---\nvisibility: world\n---\n\nA kazoo for all.\n')).err).toContain('visibility_not_applied');
      const fact = ['remember', 'The ledger has a kazoo in it', '--provenance', 'chat', '--source', 'ledger'];
      expect((await gbrain(mine, fact)).code).toBe(0);
      expect((await gbrain(mine, [...fact, '--visibility', 'world'])).err).toContain('visibility_not_applied');
      const bob = await agent(mine, 'bob', 'desk');
      for (const [slug, source] of [['notes/alarm', 'desk'], ['notes/plan', 'bench'], ['notes/book', 'ledger'], ['notes/plan', 'old']] as const) {
        expect({ slug, source, err: (await as('bob', slug, source)).err }).toEqual({ slug, source, err: expect.stringContaining('page_not_found') });
        expect((await bob.call('get_page', { slug, source_id: source })).refused).toBe('page_not_found');
        expect((await as('alice', slug, source)).code).toBe(0);
      }
      expect([await finds('kazoo', 'bob', mine), JSON.stringify(await bob.call('query', { query: 'kazoo' })).includes('notes/')]).toEqual([[], false]);
      expect((await bob.call('put_page', { slug: 'notes/his', source_id: 'desk', content: '---\nvisibility: private\n---\n\nHis.\n' })).refused).toBe('visibility_not_applied');
      await bob.end();
      expect((await finds('kazoo', 'alice', mine)).slice(0, 3)).toEqual(['bench/notes/plan', 'desk/notes/alarm', expect.stringMatching(/^ledger\//)]);
    }, 120_000);

    test('a very long number keeps every digit where the page is read, in its file and when it is changed', async () => {
      const alice = await agent(mine, 'alice', 'default');
      const read = async () => alice.call('get_page', { slug: 'notes/exact', source_id: 'default' });
      expect((await read()).frontmatter).toMatchObject(LONG_NUMBERS_SAID);
      expect(git(to, 'default', 'show', 'HEAD:notes/exact.md')).toContain("id: '1234567890123456789'");
      const page = await get('notes/exact');
      expect((await gbrain(mine, ['put', 'notes/exact', '--expected-revision', revision(page)], page.out.replace('It was counted.', 'It was counted twice.'))).code).toBe(0);
      expect((await read()).frontmatter).toMatchObject(LONG_NUMBERS_SAID);
      await alice.end();
      expect(parseMarkdown(await soon(committed('default', 'notes/exact'), t => t.includes('twice'))).frontmatter).toMatchObject(LONG_NUMBERS_SAID);
    }, 60_000);

    test('a page without a file is read and never written over, and a deleted one\'s name is free', async () => {
      for (const slug of ['notes/broken', 'people/müller', 'calendar:event-1']) {
        const said = [await get(slug), await gbrain(mine, ['put', slug], 'Over it.\n')];
        expect(said.map(s => [s.code === 0, s.err.includes('engine_capability_missing')])).toEqual([[true, false], [false, true]]);
      }
      expect((await get('notes/line\u2028cut')).out).toContain('No file has this name.');
      const about = await gbrain(mine, ['remember', 'Müller rows', '--entity', 'people/müller', '--provenance', 'chat', '--source', 'default']);
      expect([(await gbrain(mine, ['delete', 'people/müller'])).err, about.err]).toEqual([expect.stringContaining('engine_capability_missing'), expect.stringContaining('engine_capability_missing')]);
      expect((await get('people/muller')).out).toContain('This is people/muller, who keeps a gondola.');
      expect((await get('notes/deleted')).code).not.toBe(0);
      expect((await gbrain(mine, ['put', 'notes/deleted'], 'A fjord now.\n')).code).toBe(0);
      expect(await finds('fjord', 'bob', mine)).toEqual(['default/notes/deleted']);
    }, 60_000);

    test('no row went with a change: only the changed pages differ from Postgres', async () => {
      const taker = await get('people/taker');
      expect(taker.err).toContain('kept_beside');
      expect((await gbrain(mine, ['put', 'people/taker', '--expected-revision', revision(taker)], taker.out.replace('He builds', 'He still builds'))).code).toBe(0);
      const linked = await get('notes/linked');
      expect((await gbrain(mine, ['put', 'notes/linked', '--expected-revision', revision(linked)], `${linked.out.trimEnd()}\nShe likes it there.\n`)).code).toBe(0);
      // Comparing looks and commits nothing, so what is still to be committed would be one more difference later.
      await soon(committed('default', 'notes/linked'), t => t.includes('She likes it there.'));
      stop(to);
      const found = JSON.parse((await run('compare', to, ['--json'])).out) as Record<'private_marks' | 'differences', { count: number; first: Array<{ what: string; name: string; how: unknown }> }>;
            const { count, first } = found.differences;
      expect(first.length).toBe(count);
      const changed = /^(default\/(people\/(alice-example|taker)|companies\/acme-example|meetings\/secret|notes\/(linked|deleted|exact))|(desk|bench)\/notes\/plan)(\.md)?( #\d+)?$/;
      expect(first.filter(d => !changed.test(d.name) && d.how !== 'extra')).toEqual([]);
      // The commits have the older text of those pages too, and no other.
      expect(found.private_marks.first.filter(d => !changed.test(d.name) && d.what !== 'repository')).toEqual([]);
      expect(first.filter(d => ['fact', 'take', 'entry', 'link'].includes(d.what) && d.how !== 'extra')).toEqual([]);
      for (const source of SOURCES) for (const word of [...PRIVATE, 'walrus', 'kazoo']) expect({ source, word, there: inGit(to, source).includes(word) }).toEqual({ source, word, there: false });
    }, 120_000);

    test('a page goes to another source with all that came with it, and to somebody\'s own and back without opening any of it', async () => {
      const slug = 'people/alice-example';
      const move = async (from: string, dest: string, ...flags: string[]) => {
        const args = ['pages', 'move', slug, '--from', from, '--to', dest, ...flags, '--json'];
        const seen = JSON.parse((await gbrain(mine, args)).out);
        const done = await gbrain(mine, [...args, '--apply', '--expect', seen.hash]);
        expect([done.code, JSON.parse(done.out)]).toMatchObject([0, { status: 'moved', blocked: [], pages: [{ slug, status: 'moved' }] }]);
      };
      const differ = async () => {
        stop(to);
        const all = JSON.parse((await run('compare', to, ['--json'])).out).differences as { count: number; first: Array<{ what: string; name: string; how: unknown }> };
        expect(all.first.length).toBe(all.count);
        return all.first;
      };
      const before = await differ();
      const text = (await get(slug)).out;
      await move('default', 'desk');
      const there = await get(slug, '--source', 'desk');
      expect([there.out, (await get(slug, '--source', 'default')).code === 0]).toEqual([text, false]);
      expect(there.err).toContain('kept_beside');
      const bob = await agent(mine, 'bob', 'desk');
      const his = async (source_id: string) => JSON.stringify(await bob.call('get_page', { slug, source_id, include_content: true, include_deleted: true }));
      expect(await his('desk')).toContain('She grows saffron.');
      expect(await his('desk')).not.toContain('quietly');
      expect(await finds('saffron', 'bob', mine)).toEqual([`desk/${slug}`]);
      expect(await soon(committed('desk', slug), t => t.includes('saffron'))).toContain('She grows saffron.');
      await bob.end();
      // Each of its rows is there with nothing changed but the source, and links to it keep its name.
      const rows = (await differ()).filter(d => !before.some(b => Bun.deepEquals(b, d)));
      expect(rows.filter(d => d.what === 'fact').length).toBeGreaterThan(5);
      for (const { what, how } of rows) {
        const may = { page: ['content_hash', 'frontmatter', 'other_names', 'revision', 'source', 'updated_at'], fact: ['source'], link: ['to', 'to_slug'] }[what];
        expect({ what, how }).toEqual({ what, how: { other_fields: may } });
      }

      await move('desk', 'hers');
      expect((await get(slug, '--source', 'hers')).out).toBe(text);
      await move('hers', 'default');
      const back = await get(slug);
      expect([back.out, back.err]).toEqual([expect.stringMatching(/visibility: private[^]*She grows saffron\./), expect.stringContaining('kept_beside')]);
      const again = await agent(mine, 'bob', 'desk');
      for (const source_id of ['default', 'desk', 'hers']) expect((await again.call('get_page', { slug, source_id, include_deleted: true })).refused).toBe('page_not_found');
      await again.end();
      expect(await finds('saffron', 'bob', mine)).toEqual([]);
      const gone = (await differ()).filter(d => ['fact', 'take', 'entry', 'link', 'version'].includes(d.what) && (d.how === 'missing' || d.how === 'extra') && !before.some(b => Bun.deepEquals(b, d)));
      expect(gone).toEqual([]);
    }, 120_000);

    test('without its records it is no brain, and says so', async () => {
      stop(to);
      renameSync(join(to, 'records.redb'), join(to, 'elsewhere'));
      const said = await get('people/alice-example');
      expect([said.code === 0, said.err]).toEqual([false, expect.stringContaining('records.redb is missing from this copy')]);
      expect(readFileSync(join(to, 'elsewhere')).length).toBeGreaterThan(0);
      expect(existsSync(join(to, 'records.redb'))).toBe(false);
    }, 60_000);
  });

  test('goes on and comes up to date although somebody saved, until somebody saves in the copy', async () => {
    const at = join(home, 'later', 'copy'), cut = join(home, 'cut.sh');
    const saved = async (words: string) => {
      await engine.executeRaw("UPDATE content_chunks SET chunk_text = $1 WHERE page_id IN (SELECT id FROM pages WHERE slug IN ('many/20', 'many/21', 'many/290'))", [words]);
      await engine.executeRaw("UPDATE pages SET compiled_truth = $1, frontmatter = CASE WHEN slug = 'many/21' THEN '{\"visibility\": \"private\"}'::jsonb ELSE frontmatter END WHERE slug IN ('many/20', 'many/21', 'many/290')", [words]);
      // As the search index of a saved page is made again.
      await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug IN ('many/20', 'many/21', 'many/290')");
    };
    mkdirSync(join(home, 'later'));
    expect((await run('copy', at, [], cut)).code).toBe(1);
    await saved('The ferry leaves at noon.');
    await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'many/22'");
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/later', 'note', 'Later', 'A tram came.')");
    const rest = await run('copy', at);
    expect([rest.code, rest.err]).toEqual([0, expect.stringMatching(/Going on after row [1-9]/)]);
    expect((await run('compare', at)).code).toBe(0);
    use(join(home, 'later'), at);
    expect(await finds('ferry', 'alice', join(home, 'later'))).toEqual(['default/many/20', 'default/many/21', 'default/many/290']);
    expect(await finds('ferry', 'bob', join(home, 'later'))).toEqual(['default/many/20', 'default/many/290']);

    await saved('The barge leaves at noon.');
    await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE fact = 'Somebody sails'");
    expect((await run('compare', at)).code).toBe(1);
    const again = await run('copy', at, ['--json']);
    expect([again.code, JSON.parse(again.out)]).toEqual([0, expect.objectContaining({ ok: true, about: A_COPY })]);
    expect((await run('compare', at)).code).toBe(0);
    expect([await finds('ferry', 'alice', join(home, 'later')), await finds('barge', 'bob', join(home, 'later'))]).toEqual([[], ['default/many/20', 'default/many/290']]);
    expect(() => new BringOver(engine, PROGRAM, at, [], undefined, () => undefined)).toThrow('has a copy from gbrain engine copy');

    const [own] = await engine.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain');
    await engine.executeRaw("UPDATE persistence_brain SET brain_id = gen_random_uuid()");
    await saved('The gondola leaves at noon.');
    const other = await run('copy', at);
    expect([other.code, other.err]).toEqual([1, expect.stringMatching(/is of another brain[^]*new folder/)]);
    expect(await finds('barge', 'bob', join(home, 'later'))).toEqual(['default/many/20', 'default/many/290']);
    await engine.executeRaw('UPDATE persistence_brain SET brain_id = $1', [own!.id]);

    expect((await gbrain(join(home, 'later'), ['put', 'notes/mine'], 'A rickshaw.\n')).code).toBe(0);
    await saved('The canoe leaves at noon.');
    const used = await run('copy', at);
    expect([used.code, used.err]).toEqual([1, expect.stringMatching(/something was saved in this copy[^]*new folder/)]);
    expect([await finds('rickshaw', 'alice', join(home, 'later')), await finds('barge', 'bob', join(home, 'later'))]).toEqual([['default/notes/mine'], ['default/many/20', 'default/many/290']]);
    stop(join(home, 'later'));
  }, 300_000);
});
