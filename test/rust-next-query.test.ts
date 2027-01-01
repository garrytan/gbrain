/**
 * `gbrain query` and `gbrain serve` on a config with `"engine": "rust-next"`, against a stand-in for the engine on its socket.
 *
 * 1. Protects: the caller comes from the command line or the connection, never from a request; nothing else answers in the engine's place.
 * 2. Fails when: a request can name its caller, an option is dropped silently, or another engine or a DATABASE_URL takes over.
 * 3. The engine itself is tested in rust-next/stage1-integrated/crates/gbrain-query.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'rn-'));
const brain = join(root, 'b');
const ENGINE = { name: 'gbrain-engine', version: '0.1.0', commit: 'abc', protocol: 1 };
const row = { citation: { source: 's', slug: 'notes/kettle', revision: 'r1', content_hash: 'h1', chunk: 0, part: 'truth', bytes: { start: 0, end: 10 } }, title: 'Kettle', type: 'note', text: 'It whistles', score: 1, votes: [{ arm: 'keyword', rank: 1, score: 2 }], title_matched: true };

let requests: any[] = [];
let engine: object | undefined = ENGINE;
/** What the stand-in adds to its next answers. */
let more: object = {};
let recalled: object = { facts: [] };
/** How it answers a lookup of links, news or cards, and a command. */
let told: (ask: any) => object = () => ({ rows: [] });
let done: (request: any) => object = () => ({});
let listener: { stop(force?: boolean): void };

function answer(request: any): object {
  if (request.op === 'knows') return { caller_known: request.caller.member !== 'unknown' };
  if (request.op === 'left') return { left: { passages: 0, bytes: 0 } };
  if (request.op === 'unembedded') return { passages: [] };
  requests.push(request);
  if (request.op === 'recall') return { engine: ENGINE, caller_known: request.caller.member !== 'unknown', recalled };
  if (request.op === 'links') return { engine: ENGINE, caller_known: true, told: told(request.ask) };
  if (request.op === 'do') return { engine: ENGINE, answer: done(request) };
  const degraded = request.ask.vector_missing ? [{ stage: 'embed_unavailable', reason: request.ask.vector_missing }] : [];
  return { ...(engine ? { engine } : {}), caller_known: request.caller.member !== 'unknown', took_us: { vector: 0, keyword: 1000, total: 2000 }, answer: { mode: 'keyword', asked: request.ask.mode, finished: degraded.length === 0, degraded, results: request.caller.member === 'unknown' ? [] : [row], ...more } };
}

beforeAll(() => {
  mkdirSync(brain, { recursive: true });
  mkdirSync(join(root, '.gbrain'));
  const send = (socket: Bun.Socket<{ text: string; left: Uint8Array }>) => { socket.data.left = socket.data.left.subarray(socket.write(socket.data.left)); };
  listener = Bun.listen<{ text: string; left: Uint8Array }>({ unix: join(brain, 'engine.sock'), socket: {
    open(socket) { socket.data = { text: '', left: new Uint8Array() }; },
    drain: send,
    data(socket, part) {
      socket.data.text += part.toString();
      if (socket.data.text.endsWith('\n')) { const request = JSON.parse(socket.data.text); socket.data.text = ''; socket.data.left = Buffer.from(`${JSON.stringify(answer(request))}\n`); send(socket); }
    },
  } });
});
afterAll(() => { listener.stop(true); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { requests = []; engine = ENGINE; more = {}; recalled = { facts: [] }; told = () => ({ rows: [] }); done = () => ({}); config(); });

function config(more: object = {}) {
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: brain, rust_next_bin: '/nonexistent/gbrain-engine', ...more }));
}

const env = (more: Record<string, string> = {}) => {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SEARCH_ARMS: _c, GBRAIN_RUST_NEXT_BIN: _d, GBRAIN_EMBEDDING_MODEL: _e, GBRAIN_SOURCE: _f, ...rest } = process.env as Record<string, string>;
  return { ...rest, GBRAIN_HOME: root, ...more };
};

async function gbrain(args: string[], more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: env(more), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

describe('gbrain query', () => {
  test('answers with citations, the engine\'s own name and what is missing', async () => {
    const { out, err, code } = await gbrain(['query', 'kettle', '--fields', 'full', '--explain', '--include-meta', '--limit', '3', '--snippet-chars', '0', '--token-budget', '2048', '--json', '--timings']);
    expect(code).toBe(0);
    const got = JSON.parse(out);
    expect(got.results).toHaveLength(1);
    expect(got.results[0]).toMatchObject({ slug: 'notes/kettle', chunk_text: 'It whistles', source_id: 's', citation: { revision: 'r1', part: 'truth', bytes: [0, 10] }, votes: row.votes });
    expect(got.timings_ms.stages).toMatchObject({ lexical: 1, response: 1 });
    expect(got._meta.retrieval).toMatchObject({ engine: ENGINE, asked: 'hybrid', mode: 'keyword', finished: false, vector_enabled: false, degraded: [{ stage: 'embed_unavailable', reason: 'no_provider' }], arm_statuses: { vector: 'failed', keyword: 'ok' } });
    expect(err).toContain('[gbrain degraded: embed_unavailable]');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ op: 'query', caller: { local: true }, ask: { text: 'kettle', limit: 3, mode: 'hybrid' } });
    expect(JSON.parse((await gbrain(['query', 'kettle', '--json'])).out)).toHaveLength(1);
  }, 30_000);

  test('--as asks as that member and nobody else, and an unknown one is an error', async () => {
    expect((await gbrain(['query', 'kettle', '--as', 'alice', '--json'])).code).toBe(0);
    expect(requests.map(r => r.caller)).toEqual([{ member: 'alice' }]);
    const { out, code } = await gbrain(['query', 'kettle', '--as', 'unknown', '--json']);
    expect(code).not.toBe(0);
    expect(JSON.parse(out)).toMatchObject({ code: 'access_member_disabled' });
    expect(requests).toHaveLength(1);
  }, 30_000);

  test('a .env in the folder a question is asked from switches nothing on', async () => {
    const cloned = join(root, 'cloned');
    mkdirSync(cloned, { recursive: true });
    writeFileSync(join(cloned, '.env'), 'GBRAIN_SEARCH_RERANK=llama-server-reranker:x\nGBRAIN_SEARCH_ARMS=keyword\nGBRAIN_SEARCH_STAGES=none\nGBRAIN_SEARCH_NOW=2001-01-01T00:00:00Z\n');
    const p = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'query', 'kettle', '--since', '7d', '--json'], { env: env(), cwd: cloned, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    expect(await p.exited).toBe(0);
    expect(requests).toHaveLength(1);
    const { rerank, stages, mode, since } = requests[0].ask;
    expect({ rerank, stages, mode, then: String(since) < '2002' }).toEqual({ rerank: undefined, stages: undefined, mode: 'hybrid', then: false });
  }, 30_000);

  test('one search alone is what was asked for, not a failure', async () => {
    const { out } = await gbrain(['query', 'kettle', '--json', '--timings'], { GBRAIN_SEARCH_ARMS: 'keyword' });
    expect(JSON.parse(out)._meta.retrieval).toMatchObject({ asked: 'keyword', mode: 'keyword', finished: true, degraded: [], arm_statuses: { vector: 'off', keyword: 'ok' } });
    expect((await gbrain(['query', 'kettle'], { GBRAIN_SEARCH_ARMS: 'words' })).err).toContain('config_error');
  }, 30_000);

  test('types and dates go to the engine as days, and the answer says how many pages they name', async () => {
    const item = (n: number) => ({ ...row, citation: { ...row.citation, slug: `meetings/${n}`, revision: `r${n}` }, date: `2025-03-0${n}`, text: `Meeting ${n} `.repeat(20) });
    const NOW = { GBRAIN_SEARCH_NOW: '2026-01-10T02:00:00Z' };
    const ask = async (args: string[]): Promise<Record<string, unknown>> => {
      const { out, err } = await gbrain(['query', ...args, '--types', '["meeting"]', '--json', '--timings'], NOW);
      const { results, _meta: { retrieval: { complete, list, finished } } } = JSON.parse(out);
      return { complete, list, finished, dates: results.map((r: { effective_date: string }) => r.effective_date), notice: /\[gbrain notice list_coverage kind=info\]\nwhy: (.*)/.exec(err)?.[1] };
    };
    const list = { set: 'readable pages of type meeting', total: 2, shown: 2, why: [] };
    more = { mode: 'none', complete: true, list, results: [item(2), item(1)] };
    config({ timezone: 'America/Los_Angeles', embedding_model: 'llama-server:tiny', embedding_dimensions: 4 });
    // Without a query nothing is embedded, and "7d" starts from the brain's own day.
    expect(await ask(['--since', '7d', '--until', '2026-02-01'])).toEqual({ complete: true, list, finished: true, dates: ['2025-03-02', '2025-03-01'], notice: 'Count of readable pages of type meeting: 2. All of them are here.' });
    expect(requests.at(-1).ask).toMatchObject({ text: '', kinds: ['meeting'], since: '2026-01-02', until: '2026-02-01' });
    expect(requests.at(-1).ask.vector_missing).toBeUndefined();
    expect(await ask(['--token-budget', '80'])).toMatchObject({ complete: false, list: { ...list, shown: 1, why: ['token_budget'] }, notice: expect.stringContaining('1 of them are here: the token budget') });

    config();
    more = { complete: false, list: { ...list, total: 9, why: ['best_only', 'undated_pages'] }, results: [item(1), item(2)] };
    const searched = await ask(['kettle', '--since', '2025-03-01T01:00:00+09:00']);
    expect(searched.notice).toBe('Count of readable pages of type meeting: 9. 2 of them are here: only the best matches are here (leave out query to list all of them, newest first); some pages have no date, so they could belong here.');
    expect(requests.at(-1).ask).toMatchObject({ text: 'kettle', since: '2025-02-28' });

    requests = [];
    for (const [args, says] of [[['kettle', '--since', 'last year'], 'since'], [['kettle', '--until', '2025-02-30'], 'real calendar date'], [[], 'query']] as Array<[string[], string]>) {
      const { err, code } = await gbrain(['query', ...args]);
      expect({ args, code, says: err.includes(says) }).toEqual({ args, code: 2, says: true });
    }
    expect(requests).toEqual([]);
  }, 60_000);

  test('replaced facts come beside the results, only for pages that are still there', async () => {
    const item = (slug: string, facts: object) => ({ ...row, citation: { ...row.citation, slug }, text: 'A kettle. '.repeat(20), ...facts });
    const [boiled, old] = [{ fact: 'It whistles', valid_from: '2025-01-02', superseded_by: { fact: 'It hums', valid_from: '2025-03-04T05:06:07Z' } }, { fact: 'x'.repeat(4400), valid_from: '', superseded_by: { fact: 'It is new', valid_from: '2025-03-05' } }];
    more = { results: [item('notes/kettle', { replaced: [boiled] }), item('notes/pot', { replaced: [old], more_replaced: true })] };
    const ask = async (args: string[]) => {
      const { out, err } = await gbrain(['query', 'kettle', '--json', '--timings', ...args]);
      const { results, _meta: { retrieval } } = JSON.parse(out);
      expect(results.some((r: object) => 'replaced' in r)).toBe(false);
      return { facts: retrieval.saved_facts, more: retrieval.saved_facts_more, notice: /\[gbrain notice replaced_facts kind=info\]\nwhy: (.*)/.exec(err)?.[1] };
    };
    const first = 'Saved facts of these pages that no longer hold: "It whistles" (since 2025-01-02) was replaced by "It hums" (since 2025-03-04) [s:notes/kettle].';
    const here = { source_id: 's', slug: 'notes/kettle', ...boiled };
    expect(await ask([])).toEqual({ facts: [here, { source_id: 's', slug: 'notes/pot', ...old }], more: ['s:notes/pot'], notice: `${first} There are more on s:notes/pot.` });
    expect(await ask(['--token-budget', '80'])).toEqual({ facts: [here], more: undefined, notice: first });
    more = {};
    expect(await ask([])).toEqual({ facts: undefined, more: undefined, notice: undefined });
  }, 30_000);

  test('an option it doesn\'t have is refused by name', async () => {
    const { err, code } = await gbrain(['query', 'kettle', '--expand', '--recency', 'on', '--cross-modal', 'image']);
    expect(code).toBe(2);
    expect(err).toContain('recency');
    expect(err).toContain('expand: true');
    expect(err).toContain('cross_modal: image');
    expect(requests).toHaveLength(0);
  }, 30_000);

  test('nothing answers in the engine\'s place', async () => {
    const url = await gbrain(['query', 'kettle', '--json', '--timings'], { DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' });
    expect(JSON.parse(url.out)._meta.retrieval.engine).toEqual(ENGINE);
    engine = undefined;
    const nameless = await gbrain(['query', 'kettle', '--json']);
    expect(nameless.code).toBe(1);
    expect(nameless.out).toContain('without its name and commit');
    config({ database_path: join(root, 'gone') });
    const gone = await gbrain(['query', 'kettle']);
    expect(gone.code).toBe(1);
    expect(gone.err).toContain('There is no rust-next brain');
    config();
    for (const command of [['anomalies'], ['links', 'notes/kettle'], ['sources', 'remove', 'notes']]) {
      const refused = await gbrain(command);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('engine_capability_missing');
    }
  }, 60_000);
});

describe('reranking', () => {
  const texts = ['Passage one', 'Passage two', 'Passage three'];
  const passages = texts.map((text, i) => ({ id: `s\nnotes/${i}\nr${i}\n0`, title: `Note ${i}`, text, date: null }));
  /** What the provider was sent, and what it does. */
  let sent: any[] = [];
  let provider: (documents: string[]) => Response | Promise<Response>;
  let server: { port: number; stop(force?: boolean): void };
  const best = (documents: string[]) => Response.json({ data: documents.map((d, index) => ({ index, relevance_score: d.includes('three') ? 0.9 : d.includes('one') ? 0.5 : 0.1 })), usage: { total_tokens: 1 } });
  beforeAll(() => { server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(r) {
    const [body, path] = [await r.json() as { documents: string[] }, new URL(r.url).pathname];
    if (path.endsWith('/embeddings')) return Response.json({ data: [{ index: 0, embedding: Array(1024).fill(0.03) }], usage: { total_tokens: 1 } });
    sent.push({ path, ...body });
    return provider(body.documents);
  } }) as unknown as typeof server; });
  afterAll(() => server.stop(true));
  beforeEach(() => { sent = []; provider = best; more = { mode: 'hybrid', passages }; });
  const KEY = { VOYAGE_API_KEY: 'not-a-key' };
  const EMBEDS = { embedding_model: 'voyage:voyage-4-large', embedding_dimensions: 1024 };
  const setup = (search?: object, other: object = EMBEDS) => config({ ...other, provider_base_urls: { voyage: `http://127.0.0.1:${server.port}/v1` }, ...(search ? { search } : {}) });
  const ask = async (args: string[] = [], more: Record<string, string> = KEY, command = 'query') => {
    [requests, sent] = [[], []];
    const { out, err, code } = await gbrain([command, 'kettle', '--json', '--timings', ...args], more);
    expect({ err, code }).toEqual({ err: expect.any(String), code: 0 });
    const { results, _meta: { retrieval: { rerank, degraded } } } = JSON.parse(out);
    return { found: results.length, rerank, failed: degraded.filter((d: { stage: string }) => d.stage.startsWith('rerank')), asked: requests.map(r => r.ask.rerank), sent: sent.length };
  };

  test('with a key and nothing else set, the first passages are sorted as on Postgres, and the engine puts them in that order', async () => {
    setup();
    const order = [2, 0, 1].map(i => passages[i]!.id);
    const model = 'voyage:rerank-3-lite';
    expect(await ask()).toEqual({ found: 1, rerank: { state: 'done', model, read: 3 }, failed: [], asked: [{ first: 25 }, { first: 25, order }], sent: 1 });
    expect(sent[0]).toMatchObject({ path: '/v1/rerank', model: 'rerank-3-lite', query: 'kettle', documents: texts });
    // The same question both times: the caller, the page and the rest of it.
    const [first, second] = requests.map(r => ({ ...r, ask: { ...r.ask, rerank: undefined } }));
    expect(second).toEqual(first);
    expect((await ask(['--limit', '40'])).asked[0]).toEqual({ first: 40 });
    setup({ mode: 'tokenmax', reranker: { model: 'voyage:rerank-2.5' } });
    expect((await ask()).asked[0]).toEqual({ first: 50 });
    expect(sent[0].model).toBe('rerank-2.5');
  }, 60_000);

  test('nothing is sent if it is off, without its key, for a search by words, for a list, or for somebody the brain does not know', async () => {
    const nothing = { failed: [], asked: [undefined], sent: 0 };
    for (const search of [{ reranker: { enabled: false } }, { mode: 'conservative' }]) {
      setup(search);
      expect(await ask()).toMatchObject({ ...nothing, rerank: { state: 'off' } });
    }
    for (const none of [{ ...EMBEDS, embedding_disabled: true }, {}]) {
      setup(undefined, none);
      expect(await ask()).toMatchObject({ ...nothing, rerank: { state: 'off' } });
      expect(await ask([], { ...KEY, GBRAIN_SEARCH_ARMS: 'keyword' })).toMatchObject({ ...nothing, rerank: { state: 'off' } });
    }
    setup();
    expect(await ask([], {})).toMatchObject({ ...nothing, rerank: { state: 'off', why: 'no_key', model: 'voyage:rerank-3-lite' } });
    expect(await ask([], { ...KEY, GBRAIN_SEARCH_RERANK: 'none' })).toMatchObject({ ...nothing, rerank: { state: 'off' } });
    expect(await ask(['--match', 'keyword'], KEY, 'search')).toMatchObject({ ...nothing, rerank: { state: 'off' } });
    [requests, sent] = [[], []];
    expect((await gbrain(['query', '--types', '["note"]', '--json'], KEY)).code).toBe(0);
    expect((await gbrain(['query', 'kettle', '--as', 'unknown', '--json'], KEY)).code).not.toBe(0);
    expect({ asked: requests.map(r => r.ask.rerank), sent }).toEqual({ asked: [undefined], sent: [] });
    more = { passages: passages.slice(0, 1) };
    expect(await ask()).toMatchObject({ asked: [{ first: 25 }], sent: 0, rerank: { state: 'kept', why: 'too_few' } });
  }, 120_000);

  /** Twelve long results, in the order that the engine is given. The model turns its order round with every call. */
  const turning = () => {
    const long = Array.from({ length: 12 }, (_, i) => ({ ...row, citation: { ...row.citation, slug: `notes/${i}` }, text: `Note ${i}. ${'It whistles, and then it is quiet. '.repeat(150)}` }));
    const ids = long.map((_, i) => `s\nnotes/${i}\nr${i}\n0`);
    more = {
      mode: 'hybrid', passages: ids.map((id, i) => ({ id, title: `Note ${i}`, text: `Passage ${i}`, date: null })),
      get results() { const { order } = requests.at(-1).ask.rerank ?? {}; return order ? order.map((id: string) => long[ids.indexOf(id)]) : long; },
    };
    provider = documents => Response.json({ data: documents.map((_, index) => ({ index, relevance_score: sent.length % 2 ? index / 100 : 1 - index / 100 })) });
  };
  type Part = { content: Array<{ text: string }>; _meta: any };
  const slugsOf = (parts: Part[]) => parts.flatMap(part => { const said = JSON.parse(part.content[0]!.text); return said.results ?? said; }).map((r: any) => r.slug);
  const nextOf = (part: Part, tool: string) => { const line = part.content.find(c => c.text.includes(`Next part: ${tool} `))?.text; return line ? JSON.parse(line.split(`Next part: ${tool} `)[1]!.split('\n')[0]!) : null; };
  const plain = Array.from({ length: 12 }, (_, i) => `notes/${i}`);

  test('the parts of an answer are sorted by one call to the model, and each caller\'s by his own', async () => {
    const holder = (member: string) => ({ sha256: createHash('sha256').update(`token-${member}`).digest('hex'), member });
    setup(undefined, { ...EMBEDS, http_tokens: ['alice', 'bob'].map(holder) });
    turning();
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', String(port)], { env: env(KEY), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    try {
      let said = '';
      for await (const part of p.stderr) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
      const call = async (member: string, name: string, args: object): Promise<Part> => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer token-${member}` } })).json() as any).result;
      const parts = async (tool: string) => {
        [requests, sent] = [[], []];
        const all: Part[] = [];
        for (let next: object | null = { query: 'kettle', limit: 12 }; next && all.length < 20; next = nextOf(all.at(-1)!, tool)) all.push(await call('alice', tool, next));
        return all;
      };
      for (const tool of ['search', 'query', 'recall']) {
        const all = await parts(tool);
        expect({ tool, many: all.length > 1, slugs: slugsOf(all), asked: sent.length }).toEqual({ tool, many: true, slugs: plain.toReversed(), asked: 1 });
      }
      // Asked anew, the model sorts anew. Somebody else with the same line asks it himself, and what he gets changes nothing for her.
      const first = await call('alice', 'query', { query: 'kettle', limit: 12 }), next = nextOf(first, 'query');
      expect([slugsOf([first])[0], sent.length]).toEqual(['notes/0', 2]);
      await call('bob', 'query', next);
      expect(sent.length).toBe(3);
      expect([slugsOf([first, await call('alice', 'query', next)]).slice(0, 5), sent.length]).toEqual([plain.slice(0, 5), 3]);
      // If the model fails for the first part, the others keep the plain order too, and each says so.
      provider = () => (sent.length === 1 ? Response.json({ detail: 'no' }, { status: 401 }) : best(Array(12).fill('three')));
      const all = await parts('query');
      expect({ slugs: slugsOf(all), asked: sent.length, state: [...new Set(all.map(part => JSON.stringify([part._meta.retrieval.rerank.state, part._meta.retrieval.degraded.length])))] }).toEqual({ slugs: plain, asked: 1, state: ['["kept",1]'] });
      // A reranker that was turned off isn't used for the rest of an answer.
      setup({ reranker: { enabled: false } }, { ...EMBEDS, http_tokens: ['alice', 'bob'].map(holder) });
      expect((await call('alice', 'query', next))._meta.retrieval.rerank.state).toBe('off');
    } finally { p.kill(); await p.exited; }
  }, 90_000);

  test('a server that runs already keeps to it when it is turned off', async () => {
    setup();
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: env(KEY), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const parts = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const send = async (id: number, method: string, params: object) => {
      p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      p.stdin.flush();
      let line = '';
      while (!line.endsWith('\n')) line += (await parts.read()).value ?? '\n';
      return JSON.parse(line).result;
    };
    await send(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const state = async (id: number) => (await send(id, 'tools/call', { name: 'query', arguments: { query: 'kettle' } }))._meta.retrieval.rerank.state;
    expect(await state(1)).toBe('done');
    setup({ reranker: { enabled: false } });
    expect([await state(2), sent.length]).toEqual(['off', 1]);
    p.stdin.end();
    await p.exited;
  }, 60_000);

  test('a provider that is dead, slow, refuses or talks nonsense costs only the sorting', async () => {
    setup({ reranker: { timeout_ms: 700 } });
    const kept = (stage: string, reason: string) => ({ found: 1, asked: [{ first: 25 }], failed: [{ stage, reason }], rerank: { state: 'kept', why: reason, model: 'voyage:rerank-3-lite' } });
    provider = async () => { await Bun.sleep(5_000); return best(texts); };
    expect(await ask()).toMatchObject(kept('rerank_failed', 'timeout'));
    for (const [status, reason] of [[401, 'auth'], [429, 'rate_limited'], [500, 'provider_error']] as const) {
      provider = () => Response.json({ detail: 'no' }, { status });
      expect(await ask()).toMatchObject(kept('rerank_failed', reason));
    }
    // One index is no index, one comes twice, one is too high, and the first passage gets none: it comes last.
    provider = () => Response.json({ data: [{ index: 0.5, relevance_score: 1 }, { index: 7, relevance_score: 1 }, { index: 1, relevance_score: 0.2 }, { index: 2, relevance_score: 0.8 }, { index: 2, relevance_score: 0.1 }] });
    expect(await ask()).toMatchObject({ found: 1, asked: [{ first: 25 }, { first: 25, order: [2, 1, 0].map(i => passages[i]!.id) }], failed: [], rerank: { state: 'done' } });
    provider = () => Response.json({ data: [] });
    expect(await ask()).toMatchObject(kept('rerank_passthrough', 'empty_result_set'));
    config({ ...EMBEDS, provider_base_urls: { voyage: 'http://127.0.0.1:1/v1' } });
    expect(await ask()).toMatchObject(kept('rerank_failed', 'unreachable'));
  }, 120_000);

  test('the settings are set, shown and taken out with gbrain config, and a wrong one is an error', async () => {
    const file = join(root, '.gbrain', 'config.json');
    const search = () => JSON.parse(readFileSync(file, 'utf8')).search;
    expect(await gbrain(['config', 'set', 'search.reranker.enabled', 'off'])).toMatchObject({ code: 0, out: 'Set search.reranker.enabled = false\n' });
    expect((await gbrain(['config', 'set', 'search.reranker.top_n_in', '30'])).code).toBe(0);
    expect(search()).toEqual({ reranker: { enabled: false, top_n_in: 30 } });
    expect((await gbrain(['config', 'get', 'search.reranker.enabled'])).out).toBe('false\n');
    expect((await gbrain(['config', 'get', 'search.mode'])).out).toBe('balanced\n');
    for (const args of [['search.reranker.enabled', 'of'], ['search.reranker.model', 'voyage:nothing'], ['search.mode', 'max'], ['search.reranker.enabled']]) {
      const { code, err } = await gbrain(['config', 'set', ...args]);
      expect({ args, refused: code !== 0, said: err.includes(args[0]!) }).toEqual({ args, refused: true, said: true });
    }
    expect((await gbrain(['config', 'set', 'search.reranker.enabled', 'true', '--dry-run'])).code).not.toBe(0);
    expect((await gbrain(['config', 'set', 'search.cache.enabled', 'true'])).err).toContain('engine_capability_missing');
    expect(search()).toEqual({ reranker: { enabled: false, top_n_in: 30 } });
    expect((await gbrain(['config', 'unset', 'search.reranker.enabled'])).code).toBe(0);
    expect((await gbrain(['config', 'unset', 'search.reranker.enabled'])).code).toBe(1);
    expect(search()).toEqual({ reranker: { top_n_in: 30 } });
    config({ search: { reranker: { enabled: 'of' } } });
    expect((await gbrain(['query', 'kettle'], KEY)).err).toContain('gbrain config set search.reranker.enabled false');
    expect(sent).toEqual([]);
  }, 120_000);
});

describe('a single source asked for by GBRAIN_SOURCE or a .gbrain-source file', () => {
  test('is the only one that is asked, unless the request names others', async () => {
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, '.gbrain-source'), 'work\n');
    const cli = join(import.meta.dir, '../src/cli.ts');
    const run = async (args: string[], cwd: string, more: Record<string, string>, stdin = '') => {
      const p = Bun.spawn(['bun', '--no-env-file', cli, ...args], { cwd, env: env(more), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
      return { text: (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join('\n'), code: await p.exited };
    };
    const asked = async (args: string[], cwd: string, more: Record<string, string> = {}, stdin = '') => {
      requests = [];
      const { code } = await run(args, cwd, more, stdin);
      expect({ args, code }).toEqual({ args, code: 0 });
      return requests.map(r => ({ op: r.op, only: r.caller.only }));
    };
    for (const command of ['query', 'search', 'recall']) {
      const args = command === 'recall' ? [command, '--entity', 'kettle', '--json'] : [command, 'kettle', '--json'];
      const op = command === 'recall' ? 'recall' : 'query';
      expect(await asked(args, root, { GBRAIN_SOURCE: 'work' })).toEqual([{ op, only: ['work'] }]);
      expect(await asked(args, work)).toEqual([{ op, only: ['work'] }]);
      if (command !== 'recall') expect(await asked([...args, '--as', 'alice'], work)).toEqual([{ op, only: ['work'] }]);
      expect(await asked([...args, '--source', 'home'], work)).toEqual([{ op, only: ['home'] }]);
      expect(await asked(args, work, { GBRAIN_SOURCE: '__all__' })).toEqual([{ op, only: undefined }]);
    }
    const call = (id: number, name: string, args: object) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`;
    const calls = [['query', {}], ['search', { source_id: 'home' }], ['query', { source_ids: ['home', 'work'] }], ['recall', { source_id: '__all__' }], ['recall', {}]] as Array<[string, object]>;
    const first = `${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`;
    const served = await asked(['serve'], work, {}, first + calls.map(([name, more], i) => call(i + 1, name, { ...(name === 'recall' ? { entity: 'kettle' } : { query: 'kettle' }), ...more })).join(''));
    expect(served.map(r => JSON.stringify(r.only) ?? 'all').sort()).toEqual(['all', '["home","work"]', '["home"]', '["work"]', '["work"]'].sort());

    requests = [];
    for (const [args, more] of [[['query', 'kettle', '--source-id', 'Not One'], {}], [['serve', '--http'], { GBRAIN_SOURCE: 'work' }]] as Array<[string[], Record<string, string>]>) {
      expect({ args, code: (await run(args, root, more)).code === 0 }).toEqual({ args, code: false });
    }
    expect(requests).toEqual([]);
  }, 120_000);
});

describe('gbrain search and recall', () => {
  const fact = { fact_id: '7', fact: 'She likes tea', kind: 'preference', source_id: 's', entity_slug: 'people/alice-example', page: 'people/alice-example', visibility: 'world', confidence: 1, valid_from: '2026-01-02', valid_until: null, expired_at: null, created_at: '2026-01-03T04:05:06Z', superseded_by: null, said: { source: 'chat', context: '', notability: 'medium' } };

  test('search asks for more results, and by words alone if told so', async () => {
    expect((await gbrain(['search', 'kettle', '--json'])).code).toBe(0);
    expect((await gbrain(['search', 'kettle', '--match', 'keyword', '--limit', '3'])).out).toContain('notes/kettle');
    expect(requests.map(({ op, ask: { mode, limit } }) => ({ op, mode, limit }))).toEqual([{ op: 'query', mode: 'hybrid', limit: 20 }, { op: 'query', mode: 'keyword', limit: 3 }]);
    const { err, code } = await gbrain(['search', 'kettle', '--mode', 'tokenmax']);
    expect({ code, named: err.includes('mode') }).toEqual({ code: 2, named: true });
    expect(requests).toHaveLength(2);
  }, 60_000);

  test('a question goes to the facts and to the pages, and each fact says where it is from', async () => {
    recalled = { facts: [{ ...fact, relevance: 0.5 }] };
    const { out, code } = await gbrain(['recall', '--question', 'what does alice like', '--until', '2026-02-01', '--json']);
    expect(code).toBe(0);
    const got = JSON.parse(out);
    expect(got).toMatchObject({ total: 1, facts_order: 'relevance', facts_degraded: { reason: 'keyword_only' }, results: [{ slug: 'notes/kettle', chunk: 'It whistles', source_id: 's', citation: { revision: 'r1' } }] });
    expect(got.facts[0]).toMatchObject({ id: '7', fact_id: '7', provenance: 'chat', notability: 'medium', valid_from: '2026-01-02T00:00:00.000Z', created_at: '2026-01-03T04:05:06.000Z', relevance: 0.5 });
    expect(got.facts[0].said).toBeUndefined();
    expect(requests.map(r => ({ op: r.op, until: r.ask.until, question: r.ask.question })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { op: 'query', until: '2026-02-01', question: undefined }, { op: 'query', until: undefined, question: undefined }, { op: 'recall', until: undefined, question: 'what does alice like' },
    ]);
  }, 60_000);

  test('words after recall are a name first, and then something that the facts say', async () => {
    recalled = { facts: [] };
    const { err, code } = await gbrain(['recall', 'alice']);
    expect(code).toBe(0);
    expect(err).not.toContain('nobody');
    expect(requests.map(({ op, ask: { entity, grep } }) => ({ op, entity, grep }))).toEqual([{ op: 'recall', entity: 'alice', grep: undefined }, { op: 'recall', entity: undefined, grep: 'alice' }]);
    recalled = { facts: [], could_be: [{ source_id: 's', entity_slug: 'people/alice-example' }, { source_id: 's', entity_slug: 'people/alice-other' }] };
    expect((await gbrain(['recall', 'alice'])).err).toContain('people/alice-other (s)');
    requests = [];
    for (const [args, says] of [[['--watch'], '--watch'], [['--session-id', 'x'], '--session-id'], [['--source', ''], '--source']] as Array<[string[], string]>) {
      const refused = await gbrain(['recall', 'alice', ...args]);
      expect({ args, ok: refused.code === 0, named: refused.err.includes(says) }).toEqual({ args, ok: false, named: true });
    }
    expect((await gbrain(['recall', '--help'])).out).toContain('Withdraw a fact with gbrain forget');
  }, 60_000);
});

describe('gbrain serve', () => {
  const rpc = (id: number, method: string, params: object) => ({ jsonrpc: '2.0', id, method, params });
  const query = (args: object) => rpc(2, 'tools/call', { name: 'query', arguments: { query: 'kettle', ...args } });

  test('over stdio the caller is the member it was started for', async () => {
    const lines = [rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), query({}), { ...query({ member: 'bob' }), id: 3 }, rpc(4, 'tools/list', {}), rpc(5, 'tools/call', { name: 'find_conflicts', arguments: {} })];
    const run = async (args: string[]) => {
      const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', ...args], { env: env(), stdin: new Blob([lines.map(l => `${JSON.stringify(l)}\n`).join('')]), stdout: 'pipe', stderr: 'ignore' });
      const replies = (await new Response(p.stdout).text()).trim().split('\n').map(l => JSON.parse(l));
      return new Map(replies.map(r => [r.id, r.result]));
    };
    const got = await run(['--surface', 'full', '--advertise', 'full', '--access', 'read-only', '--stdio-member', 'alice']);
    expect(requests.map(r => r.caller)).toEqual([{ member: 'alice' }]);
    expect(got.get(2)._meta.retrieval.engine).toEqual(ENGINE);
    expect(got.get(2).content.slice(1)).toEqual([{ type: 'text', text: expect.stringMatching(/^\[gbrain degraded: embed_unavailable\]/) }]);
    expect(got.get(3).isError).toBe(true);
    expect(got.get(3).content[0].text).toContain('member');
    expect(got.get(4).tools.map((t: { name: string }) => t.name)).toEqual(['query', 'search', 'recall', 'list_pages', 'resolve_slugs', 'get_backlinks', 'traverse_graph', 'entity', 'entity_timeline', 'get_recent_salience', 'context_pack', 'delta', 'synthesize', 'whoami', 'get_page', 'get_write_request', 'list_write_conflicts']);
    expect(got.get(5).content[0].text).toContain('engine_capability_missing');
    requests = [];
    await run([]);
    expect(requests.map(r => r.caller)).toEqual([{}]);
  }, 60_000);

  test('recall gives as much as a client shows, and more if the call names a size', async () => {
    const fact = { fact: `The kettle is on. ${'It has to be filled again. '.repeat(8)}`, kind: 'fact', source_id: 's', entity_slug: 'things/kettle', page: 'things/kettle', visibility: 'world', confidence: 1, valid_from: null, valid_until: null, expired_at: null, created_at: null, superseded_by: null, said: null };
    recalled = { facts: Array.from({ length: 100 }, (_, i) => ({ ...fact, fact_id: `${i}` })) };
    const recall = (id: number, args: object) => rpc(id, 'tools/call', { name: 'recall', arguments: { entity: 'kettle', ...args } });
    const lines = [rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), recall(2, {}), recall(3, { limit: 100 })];
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: env(), stdin: new Blob([lines.map(l => `${JSON.stringify(l)}\n`).join('')]), stdout: 'pipe', stderr: 'ignore' });
    const text = new Map((await new Response(p.stdout).text()).trim().split('\n').map(l => JSON.parse(l)).map(r => [r.id, r.result.content?.[0].text as string]));
    const [plain, asked] = [2, 3].map(id => ({ bytes: Buffer.byteLength(text.get(id)!), ...JSON.parse(text.get(id)!) }));
    expect([plain.bytes < 24_000, asked.bytes > 30_000, asked.bytes < 45_000]).toEqual([true, true, true]);
    for (const said of [plain, asked]) expect({ first: said.facts[0].id, cut: said.truncated, all: said.total_available.facts }).toEqual({ first: '0', cut: true, all: 100 });
    expect(asked.facts.at(-1).fact).toBe(fact.fact);
  }, 60_000);

  test('only config.json on the brain\'s machine switches the engine on, never the caller of a tool', async () => {
    const home = join(root, 'plain');
    mkdirSync(home);
    const program = join(home, 'engine');
    writeFileSync(program, `#!/bin/sh\ntouch '${join(home, 'started')}'\n`, { mode: 0o755 });
    const plain = { GBRAIN_HOME: home, GBRAIN_RUST_NEXT_BIN: program };
    expect((await gbrain(['init', '--pglite', '--no-embedding'], plain)).code).toBe(0);
    const file = join(home, '.gbrain', 'config.json');
    const before = readFileSync(file, 'utf8');
    expect(before).not.toContain('rust-next');
    const calls = [query({}), query({ engine: 'rust-next' }), query({ rust_next: true, database_path: brain }), rpc(0, 'tools/call', { name: 'query', arguments: { query: 'kettle' }, _meta: { engine: 'rust-next' } }), rpc(0, 'tools/call', { name: 'config_set', arguments: { key: 'engine', value: 'rust-next' } })];
    const lines = [rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), ...calls.map((c, i) => ({ ...c, id: i + 2 }))];
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: env(plain), stdin: new Blob([lines.map(l => `${JSON.stringify(l)}\n`).join('')]), stdout: 'pipe', stderr: 'ignore' });
    const said = await new Response(p.stdout).text();
    const replies = said.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.id > 1);
    expect(replies.map(r => r.id).sort()).toEqual([2, 3, 4, 5, 6]);
    expect(replies.find(r => r.id === 2).result.isError).toBeFalsy();
    expect(said).not.toContain(ENGINE.name);
    expect({ requests, started: existsSync(join(home, 'started')), config: readFileSync(file, 'utf8') }).toEqual({ requests: [], started: false, config: before });
  }, 120_000);

  test('a request for other people, or for a room, is refused before the engine is asked', async () => {
    const first = rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const metas = [{ on_behalf_of: ['member:bob'] }, { on_behalf_of: [] }, { room: 'team' }, { guest: 'bob' }];
    const lines = [first, ...metas.map((_meta, i) => rpc(i + 2, 'tools/call', { name: 'query', arguments: { query: 'kettle' }, _meta }))];
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: env(), stdin: new Blob([lines.map(l => `${JSON.stringify(l)}\n`).join('')]), stdout: 'pipe', stderr: 'ignore' });
    const replies = (await new Response(p.stdout).text()).trim().split('\n').map(l => JSON.parse(l)).filter(r => r.id > 1);
    expect(replies).toHaveLength(metas.length);
    for (const { result } of replies) { expect(result.isError).toBe(true); expect(result.content[0].text).toContain('engine_capability_missing'); }
    expect(requests).toEqual([]);
  }, 60_000);

  test('it never answers for another brain than the one it was told to serve', async () => {
    const team = join(root, 'team');
    mkdirSync(team, { recursive: true });
    writeFileSync(join(root, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: team, engine: 'pglite', database_path: join(team, 'none') }] }));
    const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
    for (const [args, more, cwd] of [[['--brain', 'team'], {}, root], [[], { GBRAIN_BRAIN_ID: 'team' }, root], [[], {}, team], [['--brain', 'nobody'], {}, root]] as Array<[string[], Record<string, string>, string]>) {
      const p = Bun.spawn(['bun', '--no-env-file', cli, 'serve', ...args], { env: env(more), cwd, stdin: new Blob([`${JSON.stringify(query({}))}\n`]), stdout: 'ignore', stderr: 'ignore' });
      await p.exited;
      expect({ args, more, requests }).toEqual({ args, more, requests: [] });
    }
    rmSync(join(root, '.gbrain', 'mounts.json'));
  }, 120_000);

  test('over HTTP the caller is the member of the token', async () => {
    const holder = (member: string) => ({ sha256: createHash('sha256').update(`token-${member}`).digest('hex'), member });
    config({ http_tokens: ['alice', 'bob'].map(holder) });
    const open = await gbrain(['serve', '--http', '--bind', '0.0.0.0', '--port', '1']);
    expect({ code: open.code === 0, named: open.err.includes('--bind') }).toEqual({ code: false, named: true });
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--bind', '127.0.0.1', '--port', String(port)], { env: env(), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    try {
      let said = '';
      for await (const part of p.stderr) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
      const post = (token?: string, more: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify(query({})), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...more } });
      expect((await post()).status).toBe(401);
      expect((await post('token-carol')).status).toBe(401);
      expect(requests).toHaveLength(0);
      for (const member of ['alice', 'bob']) expect((await (await post(`token-${member}`)).json()).result.content[0].text).toContain('notes/kettle');
      for (const header of ['X-Gbrain-On-Behalf-Of', 'X-Gbrain-Room', 'X-Gbrain-Guest', 'x-qm-actor', 'x-qm-audience']) {
        expect((await (await post('token-alice', { [header]: 'carol' })).json()).result.content[0].text).toContain('engine_capability_missing');
      }
      config({ http_tokens: [holder('alice')] });
      expect((await post('token-bob')).status).toBe(401);
      expect(requests.map(r => r.caller)).toEqual([{ member: 'alice' }, { member: 'bob' }]);
    } finally { p.kill(); await p.exited; }
  }, 60_000);
});

describe('answers that an agent\'s client shows whole', () => {
  type Said = { content: Array<{ text: string }>; _meta: any; isError?: boolean };
  const size = (r: Said) => r.content.reduce((n, c) => n + Buffer.byteLength(c.text), 0);
  const first = (r: Said) => JSON.parse(r.content[0]!.text);
  /** The call that a "Next part" line, or a notice, names. */
  const next = (r: Said, tool: string): any => {
    for (const { text } of r.content.slice(1)) for (const part of [`Next part: ${tool} `, `fix: ${tool} `]) if (text.includes(part)) return JSON.parse(text.split(part)[1]!.split('\n')[0]!);
    return null;
  };
  /** One session for several calls, each as long as the one before it answers. */
  async function session<T>(run: (call: (name: string, args: object) => Promise<Said>) => Promise<T>): Promise<T> {
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: env(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const lines = p.stdout.getReader();
    let [text, id] = ['', 0];
    const ask = async (method: string, params: object): Promise<any> => {
      p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
      while (!text.includes('\n')) { const { value, done: ended } = await lines.read(); if (ended) throw new Error('gbrain serve ended'); text += new TextDecoder().decode(value); }
      const at = text.indexOf('\n'), line = text.slice(0, at);
      text = text.slice(at + 1);
      return JSON.parse(line).result;
    };
    await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    try { return await run((name, args) => ask('tools/call', { name, arguments: args })); } finally { p.stdin.end(); await p.exited; }
  }
  /** Every part, by the calls that the parts name themselves. */
  async function parts(call: (name: string, args: object) => Promise<Said>, tool: string, args: object): Promise<Said[]> {
    const all = [await call(tool, args)];
    for (let more = next(all[0]!, tool); more; more = next(all.at(-1)!, tool)) { expect(all.length).toBeLessThan(40); all.push(await call(tool, more)); }
    return all;
  }
  const slug = (i: number) => `notes/kettle-${String(i).padStart(3, '0')}`;
  const long = (i: number) => ({ ...row, citation: { ...row.citation, slug: slug(i) }, text: `Kettle ${i}. ${'It whistles, größer than before. '.repeat(80)}` });
  const names = (n: number) => Array.from({ length: n }, (_, i) => slug(i));

  test('search and query come in parts, best first, and the parts together are the whole answer', async () => {
    more = { results: names(40).map((_, i) => long(i)), list: { set: 'type note', total: 90, shown: 40, why: ['limit'] }, complete: false };
    await session(async call => {
      for (const [tool, args, most] of [['search', { query: 'kettle' }, 24_000], ['query', { query: 'kettle' }, 24_000], ['search', { query: 'kettle', limit: 40 }, 45_000], ['query', { types: ['note'], limit: 40 }, 45_000]] as const) {
        const all = await parts(call, tool, args);
        expect(all.length).toBeGreaterThan(2);
        expect(all.every(r => size(r) <= most)).toBe(true);
        expect(all.flatMap(first).map((r: any) => r.slug)).toEqual(names(40));
        expect(all.flatMap(first).every((r: any) => r.chunk_text.length > 2000)).toBe(true);
        const n = first(all[0]!).length;
        expect(all[0]!.content[1]!.text).toStartWith(`[gbrain ${tool}] Rows 1-${n} of 40, best first. The other ${40 - n} did not fit in one answer, from ${slug(n)}, `);
        expect(all.at(-1)!.content[1]!.text).toEndWith('best first; that was the last part.');
        expect(all[0]!._meta.retrieval).toMatchObject({ complete: false, returned_count: n, list: { total: 90, shown: n, why: ['limit', 'other_parts'] } });
        expect(all.map(r => r.content.some(c => c.text.includes('Count of type note: 90.')))).toEqual(all.map((_, i) => i === 0));
      }
      // The engine gets the same question each time, and no cursor.
      expect(new Set(requests.map(r => JSON.stringify({ ...r.ask, limit: 0 }))).size).toBe(2);
    });
  }, 60_000);

  test('a list that was whole says that it comes in parts, and a short answer is as it was', async () => {
    more = { results: names(12).map((_, i) => long(i)), list: { set: 'type note', total: 12, shown: 12, why: [] }, complete: true };
    await session(async call => {
      const [part] = await parts(call, 'query', { types: ['note'] });
      expect(part!._meta.retrieval.complete).toBe(false);
      expect(part!.content[2]!.text).toContain('of them are here: the others are in another part of this answer.');
      more = { results: names(2).map((_, i) => long(i)), list: { set: 'type note', total: 2, shown: 2, why: [] }, complete: true };
      const whole = await call('query', { types: ['note'] });
      expect([first(whole).length, whole._meta.retrieval.complete, whole.content.length]).toEqual([2, true, 2]);
      expect(whole.content[1]!.text).toContain('Count of type note: 2. All of them are here.');
    });
  }, 60_000);

  test('one row that is longer than an answer is cut, with the call that reads its page, and only a cursor of ours is taken', async () => {
    more = { results: [{ ...long(0), text: 'It whistles. '.repeat(9000) }, long(1)] };
    await session(async call => {
      const all = await parts(call, 'query', { query: 'kettle' });
      expect(all.every(r => size(r) <= 24_000)).toBe(true);
      expect(first(all[0]!)[0].chunk_text).toContain(`read the page with get_page {"slug": "${slug(0)}", "source_id": "s"}`);
      expect(all.flatMap(first).map((r: any) => r.slug)).toEqual(names(2));
      for (const [tool, cursor] of [['query', 'abc'], ['search', 'rows:3:abc'], ['recall', 'rows:3']] as const) {
        const refused = await call(tool, { query: 'kettle', cursor });
        expect([refused.isError, first(refused).message]).toEqual([true, `${tool}: cursor is not one this tool returned.`]);
      }
    });
    const { err, code } = await gbrain(['query', 'kettle', '--cursor', 'rows:1', '--json']);
    expect([code === 0, err.includes('cursor')]).toEqual([false, true]);
    // The command line on the brain's machine gets everything.
    expect((await gbrain(['query', 'kettle', '--json'])).out.length).toBeGreaterThan(100_000);
  }, 60_000);

  test('replaced facts are told with the page they are of, in its part', async () => {
    const old = (i: number) => [{ fact: `Kettle ${i} is red`, valid_from: '2025-01-01', superseded_by: { fact: `Kettle ${i} is blue`, valid_from: '2026-01-01' } }];
    more = { results: names(20).map((_, i) => ({ ...long(i), ...(i === 0 || i === 19 ? { replaced: old(i) } : {}) })) };
    await session(async call => {
      const all = await parts(call, 'search', { query: 'kettle' });
      expect(all.length).toBeGreaterThan(1);
      const has = (i: number) => all.map(r => r.content.some(c => c.text.includes(`Kettle ${i} is blue`)));
      expect(has(0)).toEqual(all.map((_, i) => i === 0));
      expect(has(19)).toEqual(all.map((_, i) => i === all.length - 1));
    });
  }, 60_000);

  test('recall goes on where it stopped, in facts and in pages', async () => {
    const fact = { kind: 'fact', source_id: 's', entity_slug: 'things/kettle', page: 'things/kettle', visibility: 'world', confidence: 1, valid_from: null, valid_until: null, expired_at: null, created_at: null, superseded_by: null, said: null };
    recalled = { facts: Array.from({ length: 60 }, (_, i) => ({ ...fact, fact_id: `${i}`, fact: `Fact ${i}. ${'It has to be filled again. '.repeat(12)}` })) };
    more = { results: names(30).map((_, i) => long(i)) };
    await session(async call => {
      for (const [args, most] of [[{ query: 'kettle' }, 24_000], [{ query: 'kettle', limit: 60 }, 45_000]] as const) {
        const all = await parts(call, 'recall', args);
        expect(all.every(r => size(r) <= most)).toBe(true);
        expect(all.flatMap(r => first(r).facts).map((f: any) => f.id)).toEqual(Array.from({ length: 60 }, (_, i) => `${i}`));
        expect(all.flatMap(r => first(r).results).map((r: any) => r.slug)).toEqual(names(30));
        expect(all[0]!.content[1]!.text).toMatch(/^\[gbrain recall\] This part holds facts 1-\d+ of 60 and pages 1-\d+ of 30, best first\. More/);
        expect(all.at(-1)!.content[1]!.text).toEndWith('it was the last.');
      }
    });
  }, 60_000);

  test('what links to a page comes in pages that fit, and a walk says how much of it is here', async () => {
    const link = (i: number, depth?: number) => ({ from_slug: slug(i), from_source_id: 's', to_slug: 'people/alice-example', to_source_id: 's', link_type: 'mentions', context: 'She fills the kettle. '.repeat(10), ...(depth ? { depth } : {}) });
    told = ask => {
      if (ask.graph) return { rows: names(400).map((_, i) => link(i, i < 20 ? 1 : 2)).slice(0, ask.graph.depth === 1 ? 20 : 400) };
      const from = ask.backlinks.after ? Number(ask.backlinks.after[1]) + 1 : 0;
      const to = Math.min(400, from + ask.backlinks.limit);
      const rows = names(400).slice(from, to).map((_, i) => (ask.backlinks.by_page ? { slug: slug(from + i), source_id: 's', title: 'Kettle', type: 'note', date: '2026-01-01', context: 'She fills the kettle. '.repeat(10) } : link(from + i)));
      return { rows, total: 400, ...(to < 400 ? { next: ask.backlinks.by_page ? ['s', `${to - 1}`, ''] : ['s', `${to - 1}`, '', '', '', '', '', ''] } : {}) };
    };
    await session(async call => {
      for (const args of [{}, { limit: 400 }, { group: 'page', limit: 400 }]) {
        const all = await parts(call, 'get_backlinks', { slug: 'people/alice-example', ...args });
        expect(all.length).toBeGreaterThan(1);
        expect(all.every(r => size(r) <= 48_000)).toBe(true);
        expect(all.flatMap(r => first(r).rows ?? first(r)).map((r: any) => r.slug ?? r.from_slug)).toEqual(names(400));
      }
      const walk = await call('traverse_graph', { slug: 'people/alice-example' });
      const n = first(walk).length;
      expect([size(walk) <= 48_000, n > 20, n < 400]).toEqual([true, true, true]);
      expect(walk.content[1]!.text).toContain(`Links 1-${n} of 400 are here, nearest first`);
      expect(next(walk, 'traverse_graph')).toEqual({ slug: 'people/alice-example', direction: 'both', depth: 1 });
      expect(first(await call('traverse_graph', next(walk, 'traverse_graph')))).toHaveLength(20);
    });
    const { out } = await gbrain(['backlinks', 'people/alice-example', '--json', '--limit', '400']);
    expect(JSON.parse(out)).toHaveLength(400);
  }, 60_000);

  test('delta keeps what has no room for the next call, and the session\'s place stays before it', async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const pages = names(50).map((s, i) => ({ slug: s, title: 'Kettle '.repeat(40), type: 'note', source_id: 's', updated_at: at(i), trust_tier: 'unknown' }));
    const facts = Array.from({ length: 50 }, (_, i) => ({ fact_id: `${i}`, fact: `Fact ${i}. ${'It has to be filled again. '.repeat(20)}`, kind: 'fact', source_id: 's', entity_slug: null, page: null, visibility: 'world', confidence: 1, trust_tier: 'unknown', valid_from: null, valid_until: null, expired_at: null, created_at: at(i), superseded_by: null, said: null }));
    told = ({ news }) => ({
      rows: pages.filter(p => Date.parse(p.updated_at) * 1000 > news.pages.at).slice(0, news.limit),
      facts: facts.filter(f => Date.parse(f.created_at) / 1000 > news.facts[0]).slice(0, news.limit),
    });
    await session(async call => {
      const all = [await call('delta', { since: '2025-12-31T00:00:00Z', session_id: 'one' })];
      while (first(all.at(-1)!).has_more) { expect(all.length).toBeLessThan(20); all.push(await call('delta', { session_id: 'one' })); }
      expect(all.length).toBeGreaterThan(1);
      expect(all.every(r => size(r) <= 48_000)).toBe(true);
      expect(all.flatMap(r => first(r).pages).map((p: any) => p.slug)).toEqual(names(50));
      expect(all.flatMap(r => first(r).facts).map((f: any) => f.fact_id)).toEqual(facts.map(f => f.fact_id));
    });
  }, 60_000);

  test('a long history keeps its newest events and says how to get the others', async () => {
    const day = (i: number) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
    told = ({ history }) => {
      const events = Array.from({ length: 200 }, (_, i) => ({ kind: 'timeline', at: day(i), text: `Day ${i}. ${'She fills the kettle. '.repeat(15)}`, status: 'active', source_id: 's', page_slug: 'people/alice-example' })).filter(e => !history.to || e.at <= history.to);
      return { rows: [{ slug: 'people/alice-example', source_id: 's', title: 'Alice Example', page: true }, ...events.slice(-history.limit)], cut: events.length > history.limit };
    };
    await session(async call => {
      const all = await parts(call, 'entity_timeline', { slug: 'people/alice-example', limit: 200 });
      expect(all.length).toBeGreaterThan(2);
      expect(all.every(r => size(r) <= 48_000)).toBe(true);
      expect(all.map(r => first(r).truncated)).toEqual(all.map((_, i) => i < all.length - 1));
      expect([...new Set(all.toReversed().flatMap(r => first(r).events).map((e: any) => e.event_ts.slice(0, 10)))]).toEqual(Array.from({ length: 200 }, (_, i) => day(i)));
    });
  }, 60_000);

  test('a page\'s text goes out once, a huge page comes line by line, and saves that wait keep their texts within reach', async () => {
    const page = { slug: 'notes/kettle', source_id: 's', revision: 'r1' };
    const lines = Array.from({ length: 20_000 }, (_, i) => `Line ${i + 1}: she fills the kettle again.\n`);
    let isHuge = false;
    const text = 'She fills the kettle.\n'.repeat(4000);
    const waits = Array.from({ length: 5 }, (_, i) => ({ request_id: `w${i}`, source_id: 's', pages: [{ slug: slug(i), held: text.slice(0, 15_000), before: null, now: 'Now', revision: 'r1' }] }));
    done = ({ name, params: p }) => {
      if (name === 'list_write_conflicts') return { conflicts: waits };
      if (p.lines) return { ...page, body: 'window', window: { text: lines.slice(p.lines.from - 1, p.lines.from - 1 + p.lines.count).join(''), line_start: p.lines.from, line_end: 0 }, truncated: true };
      const all = isHuge ? lines.join('') : text;
      return { ...page, compiled_truth: all, timeline: '', ...(p.include_content ? { content: `---\ntype: note\n---\n${all}` } : {}) };
    };
    await session(async call => {
      expect(Object.keys(first(await call('get_page', { slug: 'notes/kettle' })))).toEqual(['slug', 'source_id', 'revision', 'compiled_truth', 'timeline']);
      const edit = first(await call('get_page', { slug: 'notes/kettle', include_content: true }));
      expect([Object.keys(edit), edit.content.endsWith(text)]).toEqual([['slug', 'source_id', 'revision', 'content'], true]);
      isHuge = true;
      const got = await call('get_page', { slug: 'notes/kettle' });
      const { window, notices, compiled_truth } = first(got);
      expect([size(got) <= 48_000, compiled_truth]).toEqual([true, undefined]);
      expect(window.text).toBe(lines.slice(0, window.line_end).join(''));
      const more = JSON.parse(notices[0].why.split('Next part: get_page ')[1]);
      expect(more).toEqual({ slug: 'notes/kettle', source_id: 's', lines: { from: window.line_end + 1, count: window.line_end } });
      expect(first(await call('get_page', more)).window.text).toStartWith(lines[window.line_end]!);
      const list = await call('list_write_conflicts', {});
      expect(size(list)).toBeLessThanOrEqual(48_000);
      expect(first(list).conflicts.map((c: any) => [c.request_id, c.pages[0].slug, 'held' in c.pages[0]])).toEqual(waits.map((w, i) => [w.request_id, w.pages[0]!.slug, i < 2]));
      expect(first(list).notices[0].why).toContain('get_write_request {"request_id":"w2"}');
    });
  }, 60_000);
});

test('a disk that is too full to open the brain is named', async () => {
  const full = join(root, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'engine'), '#!/bin/sh\nexit 74\n', { mode: 0o755 });
  config({ database_path: full, rust_next_bin: join(full, 'engine') });
  const { err, code } = await gbrain(['query', 'kettle', '--json']);
  expect(code).not.toBe(0);
  expect(err).toContain('The disk with the rust-next brain is full');
});

test('a brain that somebody went back from says what opens one again, while config.json still names it', async () => {
  const left = join(root, 'left');
  mkdirSync(left);
  writeFileSync(join(left, 'engine'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  config({ database_path: left, rust_next_bin: join(left, 'engine') });
  for (const [name, what] of [['moved-back.json', 'If gbrain engine back stopped before its end, run it again'], ['given-up.json', `delete ${join(left, 'given-up.json')}`]] as const) {
    writeFileSync(join(left, name), '{}');
    const { err, code } = await gbrain(['query', 'kettle', '--json']);
    expect([code === 0, err]).toEqual([false, expect.stringContaining(what)]);
    expect(err).toContain('nothing is read or saved in it');
    expect(err).toContain('the brain that is in use there');
    rmSync(join(left, name));
  }
  // One that was open before somebody wrote the brain in use there, and left this line in it.
  writeFileSync(join(left, 'moved-back.json'), '{}');
  config({ engine: 'postgres', database_url: 'postgresql://localhost/none', database_path: left });
  const open = `import { ask } from './src/cli/rust-next/client.ts'; await ask({ dir: ${JSON.stringify(left)}, bin: ${JSON.stringify(join(left, 'engine'))} }, { op: 'status' }).catch(e => console.log(e.suggestion));`;
  const p = Bun.spawn(['bun', '--no-env-file', '-e', open], { env: env(), stdout: 'pipe', stderr: 'inherit' });
  expect(await new Response(p.stdout).text()).toStartWith('Restart this gbrain serve');
}, 30_000);
