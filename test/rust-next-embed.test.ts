/**
 * How the passages of a rust-next brain get their embeddings, against stand-ins for the engine on its socket and for the model's server.
 *
 * 1. Protects: a save never waits for the model or fails with it, no passage is paid for twice, and nothing expensive starts by itself.
 * 2. Fails when: a save's answer depends on the model, one passage that the model refuses keeps the others from their embedding, a dead model is
 *    asked again and again, or more than half a dollar is spent unasked.
 * 3. Which passages are missing, and that one at a time does it, is tested in rust-next/stage1-integrated/crates/gbrain-query/tests/embed.rs.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 're-'));
const brain = join(root, 'b');
const last = join(brain, 'embed.json');
/** The passages without an embedding, by number. */
let missing: Map<number, string>;
let busy = false;
/** Whether the engine keeps what it is given. */
let keeps = true;
let column = 'llama_server_tiny_2';
/** What the engine says is left, if it isn't what is missing. */
let left: { passages: number; bytes: number } | undefined;
/** What the model was asked. */
let asked: string[][];
/** The model's answer to a text, or the status it refuses with. */
let model: (texts: string[]) => number | number[][];
let engine: { stop(force?: boolean): void };
let server: { port: number; stop(force?: boolean): void };

function answer(request: any): object {
  if (request.op === 'do') return { answer: { slug: 'a', status: 'created_or_updated', revision: 'r1' } };
  if (request.column !== column) return { error: { code: 'no_such_column', message: `this brain has no embeddings called ${request.column}. It was made with: ${column}` } };
  if (request.op === 'left') return { left: left ?? { passages: missing.size, bytes: [...missing.values()].join('').length } };
  if (request.op === 'embedded') {
    if (keeps) for (const m of request.made) expect(missing.delete(m.which.number)).toBe(true);
    return { taken: request.made.length };
  }
  if (busy) return { busy: true };
  const skip = new Set(request.skip.map((w: any) => w.number));
  return { passages: [...missing].filter(([number]) => !skip.has(number)).slice(0, request.most).map(([number, text]) => ({ which: { page: 1, text_lsn: 7, number }, page: 'team/a', title: 'Alice Example', kind: number === 1 ? 'fenced_code' : 'truth', text })) };
}

beforeAll(() => {
  mkdirSync(brain, { recursive: true });
  mkdirSync(join(root, '.gbrain'));
  engine = Bun.listen<{ text: string }>({ unix: join(brain, 'engine.sock'), socket: {
    open(socket) { socket.data = { text: '' }; },
    data(socket, part) {
      socket.data.text += part.toString();
      if (!socket.data.text.endsWith('\n')) return;
      const request = JSON.parse(socket.data.text);
      socket.data.text = '';
      socket.write(`${JSON.stringify(answer(request))}\n`);
    },
  } });
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const { input } = await req.json() as { input: string[] | string };
    const texts = [input].flat();
    asked.push(texts);
    const said = model(texts);
    if (typeof said === 'number') return Response.json({ error: { message: `no: ${said}` } }, { status: said });
    return Response.json({ object: 'list', model: 'tiny', data: said.map((embedding, index) => ({ object: 'embedding', index, embedding })), usage: { prompt_tokens: 1, total_tokens: 1 } });
  } }) as typeof server;
});
afterAll(() => { engine.stop(true); server.stop(true); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  [busy, keeps, column, left, asked] = [false, true, 'llama_server_tiny_2', undefined, []];
  missing = new Map([[0, 'one'], [1, 'two'], [2, 'three']]);
  model = texts => texts.map(() => [1, 0]);
  rmSync(last, { force: true });
  config();
});

const config = (more: object = {}) => writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: brain, rust_next_bin: '/nonexistent/gbrain-engine', embedding_model: 'llama-server:tiny', embedding_dimensions: 2, ...more }));

async function gbrain(args: string[], stdin = '') {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GBRAIN_EMBEDDING_MODEL: _e, ...rest } = process.env as Record<string, string>;
  const env = { ...rest, GBRAIN_HOME: root, LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${server.port}/v1`, VOYAGE_API_KEY: 'not-a-key' };
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, said: out + err };
}
async function until(good: () => boolean) {
  for (const end = Date.now() + 20_000; !good();) {
    if (Date.now() > end) throw new Error('it never came');
    await Bun.sleep(50);
  }
}

test('a save starts it and doesn\'t wait for it', async () => {
  const saved = await gbrain(['put', 'a'], '# A\n');
  expect({ code: saved.code, status: JSON.parse(saved.out).status }).toEqual({ code: 0, status: 'created_or_updated' });
  await until(() => existsSync(last));
  expect(missing.size).toBe(0);
  // With its page's title before it, as on Postgres. Code goes as it is.
  expect(asked).toEqual([['<context>Alice Example\n</context>\none', 'two', '<context>Alice Example\n</context>\nthree']]);
  expect(JSON.parse(readFileSync(last, 'utf8'))).toMatchObject({ state: 'done', embedded: 3, refused: [] });
  expect(statSync(last).mode & 0o777).toBe(0o600);
}, 60_000);

test('the search settings can leave the title out', async () => {
  for (const search of [{ mode: 'conservative' }, { contextual_retrieval: 'none' }, { contextual_retrieval_disabled: true }]) {
    missing = new Map([[0, 'one']]);
    asked = [];
    config({ search });
    expect((await gbrain(['embed'])).code).toBe(0);
    expect(asked).toEqual([['one']]);
  }
}, 60_000);

test('a model that is down fails no save, is left alone for a while, and what is missing can be seen and caught up', async () => {
  model = () => 401;
  expect((await gbrain(['put', 'a'], '# A\n')).code).toBe(0);
  await until(() => existsSync(last));
  const tries = asked.length;
  expect(tries).toBeLessThanOrEqual(3);
  expect((await gbrain(['put', 'a'], '# A\n')).code).toBe(0);
  expect((await gbrain(['embed', '--background'])).code).toBe(0);
  expect(asked.length).toBe(tries);
  const seen = await gbrain(['embed', '--dry-run']);
  expect(seen.out).toMatch(/^To embed: 3 passages with llama-server:tiny, at no cost, at most\.\nThe last try failed at .*: /);
  expect(JSON.parse((await gbrain(['embed', '--dry-run', '--json'])).out)).toMatchObject({ left: { passages: 3 }, est_usd: 0, last_run: { state: 'failed' } });
  const failed = await gbrain(['embed']);
  expect({ code: failed.code, why: failed.said.includes('Embedding stopped after 0 passages') }).toEqual({ code: 1, why: true });
  model = texts => texts.map(() => [1, 0]);
  expect(await gbrain(['embed'])).toMatchObject({ code: 0, out: 'Embedded: 3. Nothing is missing.\n' });
  expect((await gbrain(['embed', '--dry-run'])).out).toBe('Every saved passage has its embedding.\n');
}, 120_000);

test('a passage that the model refuses is named and keeps no other one waiting', async () => {
  missing = new Map(Array.from({ length: 150 }, (_, i) => [i, `text ${i}`]));
  model = texts => texts.some(t => /text [78]$/.test(t)) ? 500 : texts.map(t => t.endsWith('text 120') ? [0, 0] : [1, 0]);
  const run = await gbrain(['embed', '--json']);
  const said = JSON.parse(run.out);
  expect({ state: said.state, embedded: said.embedded, refused: said.refused.map((r: any) => [r.page, r.which.number]) }).toEqual({ state: 'done', embedded: 147, refused: [['team/a', 7], ['team/a', 8], ['team/a', 120]] });
  expect([...missing.keys()]).toEqual([7, 8, 120]);
  // By itself it leaves them alone. Asked for, it tries them again.
  asked = [];
  await gbrain(['embed', '--background']);
  expect(asked).toEqual([]);
  model = texts => texts.map(() => [1, 0]);
  expect((await gbrain(['embed'])).out).toBe('Embedded: 3. Nothing is missing.\n');
}, 120_000);

test('it asks before it spends much, and only one does it at a time', async () => {
  config({ embedding_model: 'voyage:voyage-4' });
  column = 'voyage_voyage_4_2';
  left = { passages: 100_000, bytes: 60_000_000 };
  const refused = await gbrain(['embed', '--json']);
  expect({ code: refused.code, said: refused.said.includes('$1.36') }).toEqual({ code: 3, said: true });
  await gbrain(['embed', '--background']);
  expect(JSON.parse(readFileSync(last, 'utf8'))).toMatchObject({ state: 'needs_approval', embedded: 0, left });
  config();
  [column, left, busy] = ['llama_server_tiny_2', undefined, true];
  expect((await gbrain(['embed'])).out).toBe('Another gbrain is embedding right now.\n');
  expect(asked).toEqual([]);
  // An engine that forgets what it was given doesn't get it paid for again and again.
  [busy, keeps] = [false, false];
  expect((await gbrain(['embed'])).code).toBe(1);
  expect(asked).toHaveLength(1);
}, 60_000);

test('without a model nothing starts, and another model than the brain\'s is refused by name', async () => {
  config({ embedding_model: 'llama-server:other' });
  const other = await gbrain(['embed']);
  expect({ code: other.code, named: other.said.includes('llama_server_other_2') && other.said.includes('It was made with: llama_server_tiny_2') }).toEqual({ code: 1, named: true });
  config({ embedding_disabled: true });
  expect((await gbrain(['put', 'a'], '# A\n')).code).toBe(0);
  expect((await gbrain(['embed'])).said).toContain('embedding_disabled');
  expect((await gbrain(['embed', '--all'])).said).toContain('engine_capability_missing');
  await Bun.sleep(1_000);
  expect({ asked, ran: existsSync(last) }).toEqual({ asked: [], ran: false });
}, 60_000);
