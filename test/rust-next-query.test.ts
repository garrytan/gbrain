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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
let listener: { stop(force?: boolean): void };

function answer(request: any): object {
  requests.push(request);
  const degraded = request.ask.vector_missing ? [{ stage: 'embed_unavailable', reason: request.ask.vector_missing }] : [];
  return { ...(engine ? { engine } : {}), caller_known: request.caller.member !== 'unknown', took_us: { vector: 0, keyword: 1000, total: 2000 }, answer: { mode: 'keyword', asked: request.ask.mode, finished: degraded.length === 0, degraded, results: request.caller.member === 'unknown' ? [] : [row], ...more } };
}

beforeAll(() => {
  mkdirSync(brain, { recursive: true });
  mkdirSync(join(root, '.gbrain'));
  listener = Bun.listen<{ text: string }>({ unix: join(brain, 'engine.sock'), socket: {
    open(socket) { socket.data = { text: '' }; },
    data(socket, part) {
      socket.data.text += part.toString();
      if (socket.data.text.endsWith('\n')) { const request = JSON.parse(socket.data.text); socket.data.text = ''; socket.write(`${JSON.stringify(answer(request))}\n`); }
    },
  } });
});
afterAll(() => { listener.stop(true); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { requests = []; engine = ENGINE; more = {}; config(); });

function config(more: object = {}) {
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: brain, rust_next_bin: '/nonexistent/gbrain-engine', ...more }));
}

const env = (more: Record<string, string> = {}) => {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SEARCH_ARMS: _c, GBRAIN_RUST_NEXT_BIN: _d, GBRAIN_EMBEDDING_MODEL: _e, ...rest } = process.env as Record<string, string>;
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
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ code: 'invalid_params' });
  }, 30_000);

  test('one search alone is what was asked for, not a failure', async () => {
    const { out } = await gbrain(['query', 'kettle', '--json', '--timings'], { GBRAIN_SEARCH_ARMS: 'keyword' });
    expect(JSON.parse(out)._meta.retrieval).toMatchObject({ asked: 'keyword', mode: 'keyword', finished: true, degraded: [], arm_statuses: { vector: 'off', keyword: 'ok' } });
    expect((await gbrain(['query', 'kettle'], { GBRAIN_SEARCH_ARMS: 'words' })).err).toContain('config_error');
  }, 30_000);

  test('a list is whole only if a checked set is all there after every cut', async () => {
    const item = (n: number, listed = true) => ({ ...row, citation: { ...row.citation, slug: `meetings/${n}`, revision: `r${n}` }, text: `Meeting ${n} `.repeat(20), ...(listed ? { listed } : {}) });
    const ask = async (...args: string[]): Promise<Record<string, unknown>> => {
      const { out, err } = await gbrain(['query', 'list every meeting', '--json', '--timings', ...args], { GBRAIN_SEARCH_ARMS: 'keyword' });
      const { complete, list, finished } = JSON.parse(out)._meta.retrieval;
      expect(out).not.toContain('listed');
      return { complete, list, finished, notice: /\[gbrain notice list_coverage kind=info\]\nwhy: (.*)/.exec(err)?.[1] };
    };
    const set = { set: 'readable pages of type meeting', total: 2, shown: 2 };
    expect(await ask()).toEqual({ finished: true });

    more = { complete: true, list: set, results: [item(1), item(2), item(3, false)] };
    expect(await ask()).toEqual({ complete: true, list: set, finished: true, notice: 'This is the whole list: all 2 of the readable pages of type meeting.' });
    expect(await ask('--token-budget', '130')).toMatchObject({ complete: true, list: set });
    expect(await ask('--token-budget', '80')).toMatchObject({ complete: false, list: { ...set, shown: 1, why: ['token_budget'] }, notice: expect.stringContaining('token budget') });
    expect(await ask('--token-budget', '20')).toMatchObject({ complete: false, list: { ...set, shown: 1, why: ['token_budget'] } });
    expect(await ask('--snippet-chars', '30')).toMatchObject({ complete: true, list: set });

    more = { complete: false, list: { why: ['limit', 'no_checked_set'] }, results: [item(1, false), item(2, false)] };
    expect(await ask('--limit', '2')).toMatchObject({ complete: false, list: { why: ['limit', 'no_checked_set'] }, finished: true, notice: expect.stringContaining('the limit of 2 left out pages that fit') });
    expect((await ask('--token-budget', '80')).list).toEqual({ why: ['limit', 'no_checked_set', 'token_budget'] });
    expect((await ask('--snippet-chars', '30')).list).toEqual({ why: ['limit', 'no_checked_set', 'snippet_chars'] });
  }, 60_000);

  test('an option it doesn\'t have is refused by name', async () => {
    const { err, code } = await gbrain(['query', 'kettle', '--expand', '--since', '7d']);
    expect(code).toBe(2);
    expect(err).toContain('since');
    expect(err).toContain('expand: true');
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
    for (const command of [['search', 'kettle'], ['get', 'notes/kettle'], ['sources', 'list']]) {
      const refused = await gbrain(command);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('engine_capability_missing');
    }
  }, 60_000);
});

describe('gbrain serve', () => {
  const rpc = (id: number, method: string, params: object) => ({ jsonrpc: '2.0', id, method, params });
  const query = (args: object) => rpc(2, 'tools/call', { name: 'query', arguments: { query: 'kettle', ...args } });

  test('over stdio the caller is the member it was started for', async () => {
    const lines = [rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), query({}), { ...query({ member: 'bob' }), id: 3 }, rpc(4, 'tools/list', {}), rpc(5, 'tools/call', { name: 'put_page', arguments: {} })];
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
    expect(got.get(4).tools.map((t: { name: string }) => t.name)).toEqual(['query']);
    expect(got.get(5).content[0].text).toContain('engine_capability_missing');
    requests = [];
    await run([]);
    expect(requests.map(r => r.caller)).toEqual([{}]);
  }, 60_000);

  test('over HTTP the caller is the member of the token', async () => {
    config({ http_tokens: ['alice', 'bob'].map(member => ({ sha256: createHash('sha256').update(`token-${member}`).digest('hex'), member })) });
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', String(port)], { env: env(), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    try {
      let said = '';
      for await (const part of p.stderr) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
      const post = (token?: string) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify(query({})), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
      expect((await post()).status).toBe(401);
      expect((await post('token-carol')).status).toBe(401);
      expect(requests).toHaveLength(0);
      for (const member of ['alice', 'bob']) expect((await (await post(`token-${member}`)).json()).result.content[0].text).toContain('notes/kettle');
      expect(requests.map(r => r.caller)).toEqual([{ member: 'alice' }, { member: 'bob' }]);
    } finally { p.kill(); await p.exited; }
  }, 60_000);
});
