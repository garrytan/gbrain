/**
 * What `gbrain query` shows of pages the caller may not read, and of purged pages, with the real engine: plain search, other names,
 * types and dates, lists and reranking.
 *
 * 1. Protects: a page that is private to somebody else, or purged, leaves the answer exactly as if it had never been saved, and so do the facts and
 *    links it states. A private fact on a page that everybody reads does, too.
 * 2. Fails when: such a page or fact shows up, moves another result, changes a count or a notice, or reaches the reranker.
 *    Or somebody is shown anything from a source he wasn't given, or anything at all if he isn't known or was disabled, also in a session that is
 *    already open.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it,
 *    and GBRAIN_TEST_REQUIRE_RUST_NEXT=1, so that a missing program is an error there.
 * 4. No production seam: the commands run as their own processes. The embedding and reranking servers are stand-ins on this machine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The workflow that builds the engine runs the files it names. This brings along what both engines find for the same days.
import './helpers/rust-next-days-engine.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const BATTERY = [1, 0, 0, 0];
const CLOSE = [0.9, 0.4, 0, 0];
const FAR = [0, 0.2, 1, 0];
const FOUNDED = 'What did Lix Example found?';
/** What is asked: the words, if any, and the arguments. */
const QUESTIONS: string[][] = [
  ['battery scooters'], ['Lix Example'], [FOUNDED], ['Lisbon dinner', '--since', '2025-01-01', '--until', '2025-12-31'], ['battery', '--types', '["note","meeting"]'],
  ['--types', '["meeting"]', '--since', '2025-01-01', '--until', '2025-12-31'], ['--types', '["meeting"]'],
];
const ARMS = ['hybrid', 'keyword', 'vector'];
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** `worksAt`: the page links there as a person who works there. `price`: what it states about Volt Example's price, instead of an earlier price. */
interface Note { source?: string; slug: string; kind: string; title: string; text: string; vector: number[]; fields?: object; madeFrom?: string; worksAt?: string; price?: { is: number; since: string; label?: string; insteadOf?: string } }
const lunch: Note = { slug: 'notes/lunch', kind: 'meeting', title: 'Lunch', text: 'In Lisbon I met Lix Example over lunch about batteries.', vector: CLOSE, fields: { date: '2025-03-04' }, worksAt: 'companies/volt-example', price: { is: 25, since: '2025-03-04' } };
const open: Note[] = [
  { slug: 'companies/volt-example', kind: 'company', title: 'Volt Example', text: 'Volt Example makes a solid battery for scooters.', vector: BATTERY },
  { slug: 'companies/cell-example', kind: 'company', title: 'Cell Example', text: 'Cell Example packs safer power cells for bikes.', vector: CLOSE },
  { slug: 'people/alice-example', kind: 'person', title: 'Alice Example', text: 'Alice Example founded [Cell Example](../companies/cell-example.md).', vector: FAR, fields: { aliases: ['Lix Example'] } },
  { slug: 'notes/deal', kind: 'note', title: 'Deal', text: 'On 2026-12-01 we funded [Volt Example](../companies/volt-example.md), a battery company.', vector: FAR, fields: { date: '2026-12-01' }, price: { is: 10, since: '2025-01-01', label: 'old' } },
  { slug: 'people/dana-example', kind: 'person', title: 'Dana Example', text: 'Dana Example is a person.', vector: FAR, worksAt: 'companies/volt-example', price: { is: 20, since: '2026-02-01', insteadOf: 'old' } },
  { slug: 'notes/dinner', kind: 'meeting', title: 'Dinner', text: 'In Porto I met Bob Example over dinner.', vector: FAR, fields: { date: '2025-05-06' } },
  ...Array.from({ length: 30 }, (_, i): Note => ({ slug: `notes/more-${i}`, kind: 'note', title: `More ${i}`, text: `A battery for a scooter, number ${i}${', and cables'.repeat(8 + i % 7)}.`, vector: [0.5, i / 30, 0, 0.3] })),
];
/** Better matches than anything the member may read, for every question, and more of them than a search takes. */
const secret: Note[] = [
  { slug: 'private/supper', kind: 'meeting', title: 'Supper', text: 'Secret. In Lisbon I met founder Carol Example, who builds a battery for scooters.', vector: BATTERY, fields: { date: '2025-06-01' } },
  { slug: 'private/lix-example', kind: 'person', title: 'Lix Example', text: 'Secret. Lix Example is someone else.', vector: BATTERY, worksAt: 'companies/volt-example', price: { is: 7, since: '2026-03-01' } },
  { slug: 'private/no', kind: 'note', title: 'No', text: 'Secret. My meeting with Lix Example in Lisbon was cancelled.', vector: BATTERY, fields: { date: '2025-06-01' } },
  ...Array.from({ length: 230 }, (_, i): Note => ({ slug: `private/more-${i}`, kind: i % 2 ? 'meeting' : 'note', title: 'Battery scooters', text: `Secret ${i}. In Lisbon we met, in Lisbon, about battery scooters${', batteries'.repeat(8)}.`, vector: BATTERY, fields: { date: '2025-06-01' }, worksAt: 'companies/volt-example', price: { is: 100 + i, since: '2026-03-01' } })),
];
/** Written from a private page, and private itself. It stays when that page is purged. */
const summary: Note = { slug: 'notes/summary', kind: 'concept', title: 'Battery scooters', text: 'Secret summary. In Lisbon I met Lix Example about battery scooters.', vector: BATTERY, fields: { date: '2025-06-02', synthesized_by: 'test', visibility: 'private' }, madeFrom: 'private/supper', price: { is: 9, since: '2026-03-02' } };

/** In a source that only some members get. */
const team: Note = { source: 'team', slug: 'plans/battery', kind: 'note', title: 'Battery scooters', text: 'Team plan. In Lisbon we buy a battery for scooters.', vector: BATTERY };

const root = mkdtempSync(join(tmpdir(), 'rq-'));
const homes: string[] = [];
let models: { port: number; stop(force?: boolean): void };
/** Every passage the reranker was given. */
let reranked: string[] = [];
/** What happens while the reranker reads. */
let meanwhile: (() => Promise<void>) | undefined;
/** How often an embedding model was asked. */
let embedded = 0;

async function tried(args: string[], env: Record<string, string> = {}) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_EMBEDDING_MODEL: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(args, { env: { ...rest, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

async function run(args: string[], env: Record<string, string> = {}) {
  const { out, err, code } = await tried(args, env);
  if (code !== 0) throw new Error(`${args.join(' ')}: ${code}\n${err}\n${out}`);
  return { out, err };
}

const page = (n: Note) => ({ change: { PutPage: {
  page: { source: n.source ?? 'default', slug: n.slug, kind: n.kind, title: n.title, content_hash: sha256(n.text), revision: sha256(n.text), frontmatter: { ...(n.slug.startsWith('private/') ? { visibility: 'private' } : {}), ...n.fields } },
  body: { truth: n.text, timeline: '' }, chunks: [{ text: n.text }], links: [
    ...(n.madeFrom ? [[n.madeFrom, { source: 'concept-provenance', kind: 'synthesized_from' }]] : []),
    ...(n.worksAt ? [[n.worksAt, { kind: 'works_at', context: `${n.title} works at Volt Example` }]] : []),
  ], entries: [], expected_revision: null, at: '2026-01-01T00:00:00Z',
} }, embedded: [sha256(n.slug)] });
const fact = ({ slug, price }: Note) => price && { change: { ReplaceFact: {
  fact: { source: 'default', text: `Volt Example charges a price of ${price.is} dollars`, visibility: 'world', valid_from: price.since },
  page: slug, about: 'companies/volt-example', replaces: [], at: '2026-02-01T00:00:00Z',
} }, label: price.label, replaces: price.insteadOf ? [price.insteadOf] : [] };
/** On a page that everybody reads. */
const privateFact = { change: { PutFact: { fact: { source: 'default', text: 'Secret: Volt Example charges a price of 1 dollar', visibility: 'private', valid_from: '2026-04-01' }, page: 'notes/deal', about: 'companies/volt-example' } } };
const makePrivate = (slug: string) => ({ change: { SetFields: { source: 'default', slug, fields: { visibility: 'private' } } } });
const member = (id: string, more: object = {}) => ({ change: { PutMember: { id, ...more } } });

async function load(home: string, lines: object[], more: Note[] = []) {
  const [changes, vectors] = [join(home, 'changes.jsonl'), join(home, 'vectors.jsonl')];
  writeFileSync(changes, lines.map(l => `${JSON.stringify(l)}\n`).join(''));
  writeFileSync(vectors, [...open, ...secret, summary, lunch, team, ...more].map(n => `${JSON.stringify({ sha256: sha256(n.slug), vector: n.vector })}\n`).join(''));
  await run([PROGRAM, 'load', join(home, 'b'), '--changes', changes, '--vectors', vectors]);
}

/** What is private is bob's, because the brain is. */
const PEOPLE = [{ change: { PutSettings: { owner: 'bob' } } }, ...['default', 'team'].map(id => ({ change: { PutSource: { id } } })), member('alice', { sources: ['default'] }), member('bob')];

async function brain(notes: Note[]): Promise<string> {
  const home = join(root, String(homes.length));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: join(home, 'b'), rust_next_bin: PROGRAM, embedding_model: 'llama-server:tiny', embedding_dimensions: 4 }));
  await run([PROGRAM, 'create', join(home, 'b'), '--columns', '{"llama_server_tiny_4":4}']);
  await load(home, [...PEOPLE, ...[...notes].sort((a, b) => a.kind === 'company' ? -1 : b.kind === 'company' ? 1 : 0).map(page), ...notes.map(fact).filter(f => !!f)]);
  return home;
}

/** Everything a caller can see, for each question, each kind of search, with and without reranking: the reply and what is said beside it. */
async function everything(home: string, who?: string): Promise<Record<string, string>> {
  const shown: Record<string, string> = {};
  const jobs = QUESTIONS.flatMap(args => ARMS.flatMap(arms => [false, true].map(rerank => ({ args, arms, rerank }))));
  const url = `http://127.0.0.1:${models.port}/v1`;
  const work = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { out, err } = await run(['bun', '--no-env-file', 'src/cli.ts', 'query', ...job.args, ...(who ? ['--as', who] : []), '--fields', 'full', '--explain', '--include-meta', '--limit', '10', '--json', '--timings'], {
        GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: job.arms, LLAMA_SERVER_BASE_URL: url,
        ...(job.rerank ? { GBRAIN_SEARCH_RERANK: 'llama-server-reranker:tiny', LLAMA_SERVER_RERANKER_BASE_URL: url } : {}),
      });
      const { timings_ms: _, ...reply } = JSON.parse(out);
      const { mode, rerank } = reply._meta.retrieval;
      const lists = job.args[0]!.startsWith('--');
      expect(mode).toBe(lists ? 'none' : job.arms);
      expect(rerank.state).toBe(!job.rerank || lists ? 'off' : rerank.why === 'too_few' ? 'kept' : 'done');
      expect(reply.results.length).toBeGreaterThan(0);
      shown[`${job.args.join(' ')} / ${job.arms}${job.rerank ? ' / reranked' : ''}`] = JSON.stringify({ reply, err }, null, 1);
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return shown;
}

describe.skipIf(!PROGRAM)('gbrain query with the real engine', () => {
  beforeAll(() => {
    models = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const body = await request.json() as { input?: string | string[]; documents?: string[] };
      if (body.documents) {
        reranked.push(...body.documents);
        const happens = meanwhile;
        meanwhile = undefined;
        await happens?.();
        return Response.json({ results: body.documents.map((text, index) => ({ index, relevance_score: parseInt(sha256(text).slice(0, 6), 16) / 2 ** 24 })) });
      }
      embedded++;
      return Response.json({ object: 'list', model: 'tiny', data: [body.input!].flat().map((_, index) => ({ object: 'embedding', index, embedding: BATTERY })), usage: { prompt_tokens: 0, total_tokens: 0 } });
    } }) as unknown as typeof models;
  });
  afterAll(async () => {
    for (const home of homes) await run([PROGRAM, 'stop', join(home, 'b')]);
    models.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('a page that is private to somebody else, or purged, leaves every answer as if it had never been there', async () => {
    const [without, before, among] = [await brain(open), await brain([...open, lunch]), await brain([...secret, summary, ...open, lunch])];
    const [never, withLunch] = [await everything(without, 'alice'), await everything(before, 'alice')];
    // The questions need the pages: bob is shown the private ones, and the lunch is a meeting.
    const bob = await everything(among, 'bob');
    for (const [name, shown] of Object.entries(bob)) expect({ name, secret: shown.includes('private/') }).toEqual({ name, secret: true });
    expect(never[`${FOUNDED} / hybrid`]).toContain('"said": "Lix Example"');
    const replaced = '"Volt Example charges a price of 10 dollars" (since 2025-01-01) was replaced by "Volt Example charges a price of 20 dollars" (since 2026-02-01)';
    expect(JSON.parse(never['battery scooters / hybrid']!).err).toContain(replaced);
    expect(never['--types ["meeting"] / hybrid']).toContain('Count of readable pages of type meeting: 1. All of them are here.');
    expect(withLunch['--types ["meeting"] / hybrid']).toContain('Count of readable pages of type meeting: 2. All of them are here.');
    for (const name of Object.keys(never)) if (name.includes('meeting') || name.includes('Lisbon')) expect(withLunch[name]).not.toBe(never[name]);

    await load(among, [privateFact]);
    reranked = [];
    expect(await everything(among, 'alice')).toEqual(withLunch);
    expect(reranked.length).toBeGreaterThan(0);
    expect(reranked.filter(t => t.includes('Secret'))).toEqual([]);

    await load(among, [makePrivate('notes/lunch')]);
    reranked = [];
    expect(await everything(among, 'alice')).toEqual(never);
    expect(reranked.filter(t => t.includes('Secret') || t.includes('lunch'))).toEqual([]);

    // Purged, a page is gone for the owner of the machine too, and stays gone when the engine starts again.
    const purge = (notes: Note[]) => load(among, notes.map(n => ({ purge: { source: 'default', slug: n.slug } })));
    await purge([...secret, lunch]);
    expect(await everything(among, 'alice')).toEqual(never);
    expect((await everything(among))['battery scooters / hybrid']).toContain('Secret summary');
    await purge([summary]);
    await load(without, [privateFact]);
    const owner = await everything(without);
    reranked = [];
    expect(await everything(among)).toEqual(owner);
    await run([PROGRAM, 'stop', join(among, 'b')]);
    expect(await everything(among)).toEqual(owner);
    expect(reranked.filter(t => t.includes('Secret') || t.includes('lunch'))).toEqual([]);
  }, 600_000);

  test('a page that is closed, or changed, while the reranker reads it isn\'t shown for that', async () => {
    const home = await brain([...open, lunch]);
    const url = `http://127.0.0.1:${models.port}/v1`;
    const ask = async (who: string) => {
      reranked = [];
      const { out } = await run(['bun', '--no-env-file', 'src/cli.ts', 'query', 'batteries over lunch in Lisbon', '--as', who, '--limit', '50', '--json', '--timings'], { GBRAIN_HOME: home, LLAMA_SERVER_BASE_URL: url, GBRAIN_SEARCH_RERANK: 'llama-server-reranker:tiny', LLAMA_SERVER_RERANKER_BASE_URL: url });
      const reply = JSON.parse(out);
      expect(reply._meta.retrieval.rerank).toMatchObject({ state: 'done' });
      return { slugs: reply.results.map((r: { slug: string }) => r.slug) as string[], text: out };
    };
    const before = await ask('alice');
    expect(before.slugs).toContain('notes/lunch');
    const changed = { ...lunch, slug: 'notes/dinner', title: 'Dinner', text: 'In Lisbon we had batteries for lunch, again.' };
    meanwhile = () => load(home, [makePrivate('notes/lunch'), page(changed)], [changed]);
    const during = await ask('alice');
    expect(meanwhile).toBeUndefined();
    expect(reranked.some(t => t.includes('Lix Example over lunch'))).toBe(true);
    expect(during.text).not.toContain('over lunch');
    expect(during.text).not.toContain('over dinner');
    expect([...during.slugs, 'notes/lunch'].sort()).toEqual([...before.slugs].sort());
    const after = await ask('alice');
    expect(after.slugs).not.toContain('notes/lunch');
    expect(reranked.filter(t => t.includes('over lunch'))).toEqual([]);
    expect((await ask('bob')).slugs).toContain('notes/lunch');
  }, 120_000);

  test('everybody reads what they were given and what is private to them, from the next question on in every session', async () => {
    const home = await brain([...secret.slice(0, 3), ...open, lunch, team]);
    await load(home, [privateFact]);
    const file = join(home, '.gbrain', 'config.json');
    const token = (member: string) => ({ sha256: sha256(`token-${member}`), member });
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), http_tokens: ['alice', 'bob', 'carol'].map(token) }));
    const env = { ...process.env, GBRAIN_HOME: home, LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${models.port}/v1` };
    const cli = ['bun', '--no-env-file', 'src/cli.ts'];
    const read = (said: string) => [['notes/', 'open'], ['Team plan', 'team'], ['Secret', 'private']].filter(([text]) => said.includes(text!)).map(([, name]) => name).join(' ') || 'nothing';
    const question = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'query', arguments: { query: 'battery scooters in Lisbon' } } };

    const session = (args: string[]) => {
      const agent = Bun.spawn([...cli, 'serve', ...args], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
      const parts = agent.stdout.pipeThrough(new TextDecoderStream()).getReader();
      const send = async (message: object) => {
        agent.stdin.write(`${JSON.stringify(message)}\n`);
        agent.stdin.flush();
        let line = '';
        while (!line.endsWith('\n')) {
          const { value, done } = await parts.read();
          if (done) throw new Error('gbrain serve ended');
          line += value;
        }
        return line;
      };
      const ready = send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      return { asks: async () => { await ready; return read(await send(question)); }, end: async () => { agent.stdin.end(); await agent.exited; } };
    };
    const stdio = { alice: session(['--stdio-member', 'alice']), bob: session(['--stdio-member', 'bob']), carol: session(['--stdio-member', 'carol']), 'nobody named': session([]) };
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const http = Bun.spawn([...cli, 'serve', '--http', '--port', String(port)], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    let said = '';
    for await (const part of http.stderr) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
    const post = async (member: string) => {
      const reply = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify(question), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer token-${member}` } });
      return reply.status === 200 ? read(await reply.text()) : String(reply.status);
    };
    const all = async () => {
      const seen: Record<string, string> = {};
      embedded = 0;
      for (const [who, s] of Object.entries(stdio)) seen[`stdio, ${who}`] = await s.asks();
      for (const who of ['alice', 'bob', 'carol', 'dave']) seen[`http, ${who}`] = await post(who);
      for (const who of ['alice', 'bob', 'carol']) seen[`--as ${who}`] = read((await tried([...cli, 'query', 'battery scooters in Lisbon', '--as', who, '--json'], env as Record<string, string>)).out);
      return seen;
    };
    const of = (alice: string, bob: string) => ({
      'stdio, alice': alice, 'stdio, bob': bob, 'stdio, carol': 'nothing', 'stdio, nobody named': 'open team',
      'http, alice': alice, 'http, bob': bob, 'http, carol': 'nothing', 'http, dave': '401', '--as alice': alice, '--as bob': bob, '--as carol': 'nothing',
    });
    try {
      expect(await all()).toEqual(of('open', 'open team private'));
      // Each process asks an embedding model once: three over stdio, the HTTP server, and `--as` twice. Never for carol, whom the brain doesn't know, nor for bob below.
      expect(embedded).toBe(6);
      await load(home, [member('bob', { disabled: true }), member('alice', { sources: ['default', 'team'] })]);
      expect(await all()).toEqual(of('open team', 'nothing'));
      expect(embedded).toBe(1);
      // A new name in a folder that everybody reads opens no private page.
      await load(home, [member('bob', { sources: ['default'] }), member('alice', { sources: ['team'] }), ...secret.slice(0, 3).map((n, i) => ({ change: { Rename: { source: 'default', from: n.slug, to: `notes/moved-${i}` } } }))]);
      expect(await all()).toEqual(of('team', 'open private'));
      await load(home, [member('alice')]);
      expect(await all()).toEqual(of('open team', 'open private'));
      await load(home, [member('alice', { sources: [] })]);
      expect(await all()).toEqual(of('nothing', 'open private'));
    } finally {
      http.kill();
      await Promise.all([http.exited, ...Object.values(stdio).map(s => s.end())]);
    }
  }, 600_000);

  // This doesn't catch a hidden page that takes the place of one of the caller's in the vector index during a search: it passed 3 of 3 runs with
  // that bug put back. gbrain-query/tests/changing.rs is the test for that.
  test('hidden pages that change while the questions run leave every answer as it was', async () => {
    const [before, among] = [await everything(await brain([...open, lunch]), 'alice'), await brain([...secret.slice(0, 3), summary, ...open, lunch])];
    // This also starts the engine, so that the saves below go to the one that answers.
    expect((await everything(among, 'bob'))['battery scooters / keyword']).toContain('private/');
    let [asking, rounds] = [true, 0];
    // Each round saves better matches than the member's own pages, edits them, and purges all but one.
    const changing = (async () => {
      for (; asking; rounds++) {
        const at = (text: string) => Array.from({ length: 20 }, (_, i): Note => ({ slug: `private/round-${rounds}-${i}`, kind: i % 2 ? 'meeting' : 'note', title: 'Battery scooters', text: `Secret ${text} ${rounds} ${i}. In Lisbon I met Lix Example about battery scooters${', batteries'.repeat(i)}.`, vector: i % 3 ? BATTERY : FAR, fields: { date: '2025-06-01' } }));
        await load(among, [...at('first').map(page), ...at('second').map(page), ...at('').slice(1).map(n => ({ purge: { source: 'default', slug: n.slug } }))], at(''));
      }
    })();
    reranked = [];
    const during = await everything(among, 'alice').finally(() => { asking = false; });
    await changing;
    expect(rounds).toBeGreaterThan(10);
    expect(during).toEqual(before);
    expect(reranked.filter(t => t.includes('Secret'))).toEqual([]);
    expect((await everything(among, 'bob'))['battery scooters / keyword']).toContain('private/round-');
  }, 600_000);
});
