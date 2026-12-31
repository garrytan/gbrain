/**
 * What was made from a private page, once that page has another name, on the way to the rust-next engine and back, with a made-up brain.
 *
 * 1. Protects: an event, an atom, a page with `derived_from` and a timeline entry from a private page are read by its owner alone, whatever that page is
 *    called: renamed before the move or on the engine, with its old name taken by an open page, once it is purged, and in the brain that was brought back.
 * 2. Fails when: a rename, a purge, `engine move` or `engine back` gives a member anything of theirs, or takes one from the owner or an open page from the member,
 *    or when `engine back` can't bring a page back as deleted whose file went from Git with it.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands and the agents' servers run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { emptyDatabase } from './empty-database.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'ro-')));
const repo = join(home, 'desk'), old = join(home, 'old'), dir = join(home, 'r');
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM };
const PERSON = 'people/alice-example';
/** One is renamed before the move, one on the engine. */
const ORIGINS = ['before', 'after'] as const;
const MADE = ['origin', 'event', 'digest', 'atom', 'entry'] as const;
type Row = Record<string, unknown>;

const run = (args: string[], stdin: 'ignore' | 'pipe' = 'ignore') => Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin, stdout: 'pipe', stderr: 'pipe' });
async function ok(...args: string[]) {
  const p = run(args);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `gbrain ${args.join(' ')}\n${out}${err}`).toBe(0);
  return out;
}
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=person', '-c', 'user.email=person@example.com', ...args], { stdio: 'pipe' });
const sync = async () => { await ok('sync', '--source', 'desk', '--no-embed', '--yes'); };
const page = (slug: string, fields: string[], text: string) => {
  mkdirSync(dirname(join(repo, slug)), { recursive: true });
  writeFileSync(join(repo, `${slug}.md`), `---\ntitle: ${slug}\n${fields.join('\n')}\n---\n\n${text}\n`);
};
/** Renames the page and gives its old name to one that anybody may read. */
async function rename(from: string, to: string) {
  mkdirSync(dirname(join(repo, to)), { recursive: true });
  git('mv', `${from}.md`, `${to}.md`);
  git('commit', '-qm', 'rename');
  await sync();
  page(from, ['type: note'], 'A page for everybody.');
  git('add', `${from}.md`);
  git('commit', '-qm', 'the name again');
  await sync();
}
async function inOld<T>(work: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = POSTGRES ? new PostgresEngine() : new PGLiteEngine();
  await engine.connect(POSTGRES ? { engine: 'postgres', database_url: POSTGRES } : { engine: 'pglite', database_path: old });
  try { return await work(engine); } finally { await engine.disconnect(); }
}

const slugOf = (name: string, what: string) => what === 'event' ? `life/events/2026-05-01-${name}` : `${what}s/${name}`;
const word = (name: string, what: string) => `quill${name}${what}`;
/** The words that turn up in anything this agent gets, of all that it can ask for them. */
async function hears(...as: string[]): Promise<string[]> {
  const words = ORIGINS.flatMap(name => [...MADE, 'open'].map(what => word(name, what)));
  const slugs = [PERSON, ...ORIGINS.flatMap(name => [`archive/${name}`, ...['origin', 'event', 'digest', 'atom', 'open'].map(what => slugOf(name, what))])];
  const asks: Array<[string, Row]> = [
    ...slugs.flatMap((slug): Array<[string, Row]> => [['get_page', { slug, include_content: true }], ['get_backlinks', { slug }], ['get_timeline', { slug }], ['entity', { name: slug }], ['entity_timeline', { slug }]]),
    ...ORIGINS.flatMap((name): Array<[string, Row]> => [['search', { query: `harbour ${name}`, limit: 50 }], ['query', { query: `harbour ${name}`, limit: 50 }]]),
    ['list_pages', { limit: 100 }], ['delta', { since: '2020-01-01' }], ['context_pack', { entities: [PERSON] }],
  ];
  const p = run(['serve', ...as], 'pipe');
  const reader = p.stdout.getReader(), decoder = new TextDecoder(), got = new Map<number, string>();
  let rest = '';
  const send = (message: Row) => { p.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); p.stdin!.flush(); };
  const answer = async (id: number) => {
    while (!got.has(id)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The server ended: ${await new Response(p.stderr).text()}`);
      const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
      rest = lines.pop()!;
      for (const line of lines.filter(l => l.startsWith('{'))) got.set((JSON.parse(line) as { id: number }).id, line);
    }
    return got.get(id)!;
  };
  try {
    send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } } });
    await answer(0);
    send({ method: 'notifications/initialized' });
    let all = '';
    for (const [i, [name, args]] of asks.entries()) {
      send({ id: i + 1, method: 'tools/call', params: { name, arguments: args } });
      all += await answer(i + 1);
    }
    return words.filter(w => all.includes(w));
  } finally { p.kill(); await p.exited; }
}
const member = () => hears('--stdio-member', 'bob'), owner = () => hears('--stdio-member', 'alice');
const OPEN = ORIGINS.map(name => word(name, 'open'));
const ALL = ORIGINS.flatMap(name => [...MADE, 'open'].map(what => word(name, what)));

describe.skipIf(!PROGRAM)('what was made from a private page that was renamed, over to the Rust engine and back', () => {
  beforeAll(async () => {
    if (POSTGRES) await emptyDatabase(POSTGRES);
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    page(PERSON, ['type: person'], 'Alice is a person.');
    for (const name of ORIGINS) {
      const [origin, says] = [slugOf(name, 'origin'), (what: string) => `The harbour ${name} says ${word(name, what)}. See [[${PERSON}]].`];
      page(origin, ['type: note', 'visibility: private'], says('origin'));
      page(slugOf(name, 'event'), ['type: event', 'captured_via: life-chronicle:gbrain', 'event:', '  when: 2026-05-01', `  what: ${name}`, '  kind: meeting', `  depth: ${origin}`], says('event'));
      page(slugOf(name, 'digest'), ['type: note', `derived_from: [${origin}]`], says('digest'));
      page(slugOf(name, 'atom'), ['type: atom', 'visibility: world', `source_slug: ${origin}`], says('atom'));
      page(slugOf(name, 'open'), ['type: note', `derived_from: [${PERSON}]`], says('open'));
    }
    git('add', '.');
    git('commit', '-qm', 'pages');
    await inOld(async engine => {
      await engine.initSchema();
      await engine.executeRaw("INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
      await engine.executeRaw("INSERT INTO access_members (id) VALUES ('alice'), ('bob')");
    });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(POSTGRES ? { engine: 'postgres', database_url: POSTGRES } : { engine: 'pglite', database_path: old }));
    await ok('sources', 'add', 'desk', '--path', repo, '--federated');
    await sync();
    await inOld(async engine => {
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob', 'desk')");
      for (const name of ORIGINS) await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
        SELECT p.id, '2026-05-01', 'life-chronicle', $3, '', e.id FROM pages p, pages e WHERE p.source_id = 'desk' AND e.source_id = 'desk' AND p.slug = $1 AND e.slug = $2`,
      [PERSON, slugOf(name, 'event'), `It says ${word(name, 'entry')}`]);
    });
  }, 240_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('a member gets nothing of it, before, on the engine and after, and the owner gets it all', async () => {
    expect(await member()).toEqual(OPEN);
    await rename(slugOf('before', 'origin'), 'archive/before');
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(ALL);

    // The engine keeps the entry of a private event beside the page, and says so.
    const kept = ALL.filter(w => !w.endsWith('entry'));
    await ok('engine', 'move', '--to', dir);
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(kept);
    await rename(slugOf('after', 'origin'), 'archive/after');
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(kept);

    // Its file goes from Git with it, in a folder that the old brain on Postgres only reads.
    await ok('delete', 'archive/before', '--source', 'desk', '--purge', '--force');
    await ok('delete', slugOf('before', 'open'), '--source', 'desk', '--force');
    const [open] = OPEN.slice(1), left = (words: string[]) => words.filter(w => w !== word('before', 'origin') && w !== OPEN[0]);
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(kept));

    await ok('engine', 'back');
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(ALL));
    await sync();
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(ALL));
  }, 600_000);
});
