/**
 * What `gbrain query` shows of pages the caller may not read, and of purged pages, with the real engine: plain search, links, names, dates,
 * lists and reranking.
 *
 * 1. Protects: a page that is hidden from the caller, closed to it or purged leaves the answer exactly as if it had never been saved.
 * 2. Fails when: a hidden or purged page shows up, moves another result, changes a count or a notice, or reaches the reranker.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN=<absolute path of gbrain-engine>. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes. The embedding and reranking servers are stand-ins on this machine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BIN = process.env.GBRAIN_TEST_RUST_NEXT_BIN;
const BATTERY = [1, 0, 0, 0];
const CLOSE = [0.9, 0.4, 0, 0];
const FAR = [0, 0.2, 1, 0];
const LINKS = 'Which founder did I meet in Lisbon last year working on something like the battery company we recently funded?';
const QUESTIONS = ['battery scooters', 'Lix Example', LINKS, 'List every meeting in 2025', 'List every note about batteries'];
const ARMS = ['hybrid', 'keyword', 'vector'];
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

interface Note { slug: string; kind: string; title: string; text: string; vector: number[]; fields?: object; madeFrom?: string }
const lunch: Note = { slug: 'notes/lunch', kind: 'meeting', title: 'Lunch', text: 'In Lisbon I met Lix Example over lunch about batteries.', vector: CLOSE, fields: { date: '2025-03-04' } };
const open: Note[] = [
  { slug: 'companies/volt-example', kind: 'company', title: 'Volt Example', text: 'Volt Example makes a solid battery for scooters.', vector: BATTERY },
  { slug: 'companies/cell-example', kind: 'company', title: 'Cell Example', text: 'Cell Example packs safer power cells for bikes.', vector: CLOSE },
  { slug: 'people/alice-example', kind: 'person', title: 'Alice Example', text: 'Alice Example founded [Cell Example](../companies/cell-example.md).', vector: FAR, fields: { aliases: ['Lix Example'] } },
  { slug: 'notes/deal', kind: 'note', title: 'Deal', text: 'On 2026-12-01 we funded [Volt Example](../companies/volt-example.md), a battery company.', vector: FAR, fields: { date: '2026-12-01' } },
  { slug: 'notes/dinner', kind: 'meeting', title: 'Dinner', text: 'In Porto I met Bob Example over dinner.', vector: FAR, fields: { date: '2025-05-06' } },
  ...Array.from({ length: 30 }, (_, i): Note => ({ slug: `notes/more-${i}`, kind: 'note', title: `More ${i}`, text: `A battery for a scooter, number ${i}${', and batteries'.repeat(i % 7)}.`, vector: [0.5, i / 30, 0, 0.3] })),
];
/** Better matches than anything the member may read, for every question, and more of them than a search takes. */
const secret: Note[] = [
  { slug: 'private/supper', kind: 'meeting', title: 'Supper', text: 'Secret. In Lisbon I met founder Carol Example, who builds a battery for scooters.', vector: BATTERY, fields: { date: '2025-06-01' } },
  { slug: 'private/lix-example', kind: 'person', title: 'Lix Example', text: 'Secret. Lix Example is someone else.', vector: BATTERY },
  { slug: 'private/no', kind: 'note', title: 'No', text: 'Secret. My meeting with Lix Example in Lisbon was cancelled.', vector: BATTERY, fields: { date: '2025-06-01' } },
  ...Array.from({ length: 230 }, (_, i): Note => ({ slug: `private/more-${i}`, kind: i % 2 ? 'meeting' : 'note', title: 'Battery scooters', text: `Secret ${i}. In Lisbon we met, in Lisbon, about battery scooters${', batteries'.repeat(8)}.`, vector: BATTERY, fields: { date: '2025-06-01' } })),
];
/** Written from a page the member may not read, so the member may not read it either, also once that page is purged. */
const summary: Note = { slug: 'notes/summary', kind: 'concept', title: 'Battery scooters', text: 'Secret summary. In Lisbon I met Lix Example about battery scooters.', vector: BATTERY, fields: { date: '2025-06-02', synthesized_by: 'test' }, madeFrom: 'private/supper' };

const root = mkdtempSync(join(tmpdir(), 'rq-'));
const homes: string[] = [];
let models: { port: number; stop(force?: boolean): void };
/** Every passage the reranker was given. */
let reranked: string[] = [];

async function run(args: string[], env: Record<string, string> = {}) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_EMBEDDING_MODEL: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(args, { env: { ...rest, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args.join(' ')}: ${code}\n${err}\n${out}`);
  return { out, err };
}

const page = (n: Note) => ({ change: { PutPage: {
  page: { source: 'default', slug: n.slug, kind: n.kind, title: n.title, content_hash: sha256(n.text), revision: sha256(n.text), frontmatter: n.fields ?? {} },
  body: { truth: n.text, timeline: '' }, chunks: [{ text: n.text }], links: n.madeFrom ? [[n.madeFrom, { source: 'concept-provenance', kind: 'synthesized_from' }]] : [], entries: [], expected_revision: null, at: '2026-01-01T00:00:00Z',
} }, embedded: [sha256(n.slug)] });
const rule = (id: string, prefix: string, readers: string[]) => ({ change: { PutRule: { id, source: 'default', prefix, readable_by: readers.map(r => `member:${r}`) } } });

async function load(home: string, lines: object[]) {
  const [changes, vectors] = [join(home, 'changes.jsonl'), join(home, 'vectors.jsonl')];
  writeFileSync(changes, lines.map(l => `${JSON.stringify(l)}\n`).join(''));
  writeFileSync(vectors, [...open, ...secret, summary, lunch].map(n => `${JSON.stringify({ sha256: sha256(n.slug), vector: n.vector })}\n`).join(''));
  await run([BIN!, 'load', join(home, 'b'), '--changes', changes, '--vectors', vectors]);
}

async function brain(notes: Note[]): Promise<string> {
  const home = join(root, String(homes.length));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: join(home, 'b'), rust_next_bin: BIN, embedding_model: 'llama-server:tiny', embedding_dimensions: 4 }));
  await run([BIN!, 'create', join(home, 'b'), '--columns', '{"llama_server_tiny_4":4}']);
  await load(home, [{ change: { PutMember: { id: 'alice' } } }, { change: { PutMember: { id: 'bob' } } }, rule('private', 'private/', ['bob']), ...notes.map(page)]);
  return home;
}

/** Everything a caller can see, for each question, each kind of search, with and without reranking: the reply and what is said beside it. */
async function everything(home: string, who?: string): Promise<Record<string, string>> {
  const shown: Record<string, string> = {};
  const jobs = QUESTIONS.flatMap(q => ARMS.flatMap(arms => [false, true].map(rerank => ({ q, arms, rerank }))));
  const url = `http://127.0.0.1:${models.port}/v1`;
  const work = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { out, err } = await run(['bun', '--no-env-file', 'src/cli.ts', 'query', job.q, ...(who ? ['--as', who] : []), '--fields', 'full', '--explain', '--include-meta', '--limit', '10', '--json', '--timings'], {
        GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: job.arms, GBRAIN_SEARCH_NOW: '2026-12-22T12:00:00Z', LLAMA_SERVER_BASE_URL: url,
        ...(job.rerank ? { GBRAIN_SEARCH_RERANK: 'llama-server-reranker:tiny', LLAMA_SERVER_RERANKER_BASE_URL: url } : {}),
      });
      const { timings_ms: _, ...reply } = JSON.parse(out);
      const { mode, rerank } = reply._meta.retrieval;
      expect(mode).toBe(job.arms);
      expect(rerank.state).toBe(!job.rerank ? 'off' : rerank.why === 'too_few' ? 'kept' : 'done');
      expect(reply.results.length).toBeGreaterThan(0);
      shown[`${job.q} / ${job.arms}${job.rerank ? ' / reranked' : ''}`] = JSON.stringify({ reply, err }, null, 1);
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return shown;
}

describe.skipIf(!BIN)('gbrain query with the real engine', () => {
  beforeAll(() => {
    models = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const body = await request.json() as { input?: string | string[]; documents?: string[] };
      if (body.documents) {
        reranked.push(...body.documents);
        return Response.json({ results: body.documents.map((text, index) => ({ index, relevance_score: parseInt(sha256(text).slice(0, 6), 16) / 2 ** 24 })) });
      }
      return Response.json({ object: 'list', model: 'tiny', data: [body.input!].flat().map((_, index) => ({ object: 'embedding', index, embedding: BATTERY })), usage: { prompt_tokens: 0, total_tokens: 0 } });
    } }) as unknown as typeof models;
  });
  afterAll(async () => {
    for (const home of homes) await run([BIN!, 'stop', join(home, 'b')]);
    models.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('a hidden, closed or purged page leaves every answer as if it had never been there', async () => {
    const [without, before, among] = [await brain(open), await brain([...open, lunch]), await brain([...secret, summary, ...open, lunch])];
    const [never, withLunch] = [await everything(without, 'alice'), await everything(before, 'alice')];
    // The questions need the pages: bob is shown the private ones, and the lunch is what answers the question with links.
    const bob = await everything(among, 'bob');
    for (const [name, shown] of Object.entries(bob)) expect({ name, secret: shown.includes('private/') }).toEqual({ name, secret: true });
    expect(withLunch[`${LINKS} / hybrid`]).toContain('"name": "Alice Example"');
    expect(never[`${LINKS} / hybrid`]).not.toContain('"name": "Alice Example"');
    for (const name of Object.keys(never)) if (name.includes('2025') || name.includes('Lix')) expect(withLunch[name]).not.toBe(never[name]);

    reranked = [];
    expect(await everything(among, 'alice')).toEqual(withLunch);
    expect(reranked.length).toBeGreaterThan(0);
    expect(reranked.filter(t => t.includes('Secret'))).toEqual([]);

    await load(among, [rule('closed', 'notes/lunch', ['bob'])]);
    reranked = [];
    expect(await everything(among, 'alice')).toEqual(never);
    expect(reranked.filter(t => t.includes('Secret') || t.includes('lunch'))).toEqual([]);

    // Purged, a page is gone for the owner of the machine too, and stays gone when the engine starts again.
    const purge = (notes: Note[]) => load(among, notes.map(n => ({ purge: { source: 'default', slug: n.slug } })));
    await purge([...secret, lunch]);
    expect(await everything(among, 'alice')).toEqual(never);
    expect((await everything(among))['battery scooters / hybrid']).toContain('Secret summary');
    await purge([summary]);
    const owner = await everything(without);
    reranked = [];
    expect(await everything(among)).toEqual(owner);
    await run([BIN!, 'stop', join(among, 'b')]);
    expect(await everything(among)).toEqual(owner);
    expect(reranked.filter(t => t.includes('Secret') || t.includes('lunch'))).toEqual([]);
  }, 600_000);
});
