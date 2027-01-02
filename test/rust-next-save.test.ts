/**
 * The commands that save on a config with `"engine": "rust-next"`, over the command line and MCP, against a stand-in for the engine on its socket.
 *
 * 1. Protects: who saves, with which key and into which source comes from the command line, the config or the connection, never from a request.
 *    A save that got no answer is asked again under the same id, so that it is made once.
 * 2. Fails when: a request can name its caller or its key, a repeated save has another id, a key that only reads is shown more than that, or a
 *    refusal of the engine doesn't reach the caller as it is.
 * 3. What a save does is tested in rust-next/stage1-integrated/crates/gbrain-save, and with the real engine in rust-next-save-engine.test.ts.
 * 4. No production seam: the commands run as their own processes. Only the engine that is slow to start is waited for in this one, with a shorter wait.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask, hold, keeper } from '../src/cli/rust-next/client.ts';

const root = mkdtempSync(join(tmpdir(), 'rs-'));
const brain = join(root, 'b');
const PAGE = '---\ntitle:   "Kettle"\n---\nIt whistles.  \n';
let requests: any[] = [];
/** How many requests get no answer before one does. */
let silent = 0;
/** Whether the engine is gone after the next request, and can't be started again. */
let dies = false;
let reply: object | ((request: any) => object);
let listener: { stop(force?: boolean): void };

const listen = (dir = brain) => {
  listener = Bun.listen<{ text: string }>({ unix: join(dir, 'engine.sock'), socket: {
    open(socket) { socket.data = { text: '' }; },
    data(socket, part) {
      socket.data.text += part.toString();
      if (!socket.data.text.endsWith('\n')) return;
      requests.push(JSON.parse(socket.data.text));
      socket.data.text = '';
      if (dies) { listener.stop(); rmSync(join(brain, 'engine.sock'), { force: true }); socket.end(); } else if (silent-- > 0) socket.end(); else socket.write(`${JSON.stringify(typeof reply === 'function' ? reply(requests.at(-1)) : reply)}\n`);
    },
  } });
};
beforeAll(() => {
  mkdirSync(brain, { recursive: true });
  mkdirSync(join(root, '.gbrain'));
  listen();
});
afterAll(() => { listener.stop(true); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { requests = []; silent = 0; reply = { answer: { slug: 'notes/kettle', status: 'created_or_updated', revision: 'r2' } }; config(); });

const config = (more: object = {}) => writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: brain, rust_next_bin: '/nonexistent/gbrain-engine', ...more }));

async function gbrain(args: string[], more: Record<string, string> = {}, stdin?: string) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: root, ...more }, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const rpc = (id: number, method: string, params: object) => ({ jsonrpc: '2.0', id, method, params });
const hello = rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
async function stdio(args: string[], calls: object[], more: Record<string, string> = {}) {
  const { out } = await gbrain(['serve', ...args], more, [hello, ...calls].map(l => `${JSON.stringify(l)}\n`).join(''));
  return out.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.id > 1);
}

test('the command line saves as the owner, into the source that is his here', async () => {
  const saved = await gbrain(['put', 'notes/kettle', '--reason', 'it broke'], { GBRAIN_SOURCE: 'mine' }, PAGE);
  expect({ code: saved.code, status: JSON.parse(saved.out).status }).toEqual({ code: 0, status: 'created_or_updated' });
  expect(requests).toEqual([{ op: 'do', caller: { local: true }, key: { program: 'gbrain', source: 'mine', read_only: false }, name: 'put_page', params: { slug: 'notes/kettle', content: PAGE, reason: 'it broke', request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) } }]);
  expect((await gbrain(['delete', 'notes/kettle', '--source', 'team', '--expected-revision', 'r2'])).code).toBe(0);
  const forget = ['forget', '812-3fa09c', '--reason', '42', '--request-id', 'a'];
  expect((await gbrain(forget)).out).toBe('Forgot fact id=812-3fa09c\n');
  expect(requests.slice(1).map(r => [r.name, r.params.source_id, r.params.id, r.params.reason])).toEqual([['delete_page', 'team', undefined, undefined], ['forget', undefined, '812-3fa09c', '42']]);
  for (const args of [[...forget, '--purge'], [...forget, '7'], ['forget']]) expect((await gbrain(args)).code).not.toBe(0);
  expect(requests).toHaveLength(3);
  expect((await gbrain([...forget, '--source', 'team'])).code).toBe(0);
  expect(requests[3]).toMatchObject({ name: 'forget', params: { id: '812-3fa09c', reason: '42', request_id: 'a' } });
  writeFileSync(join(root, 'kettle.md'), PAGE);
  expect((await gbrain(['put', 'notes/kettle', '--file', join(root, 'kettle.md')])).code).toBe(0);
  expect(requests[4]).toMatchObject({ name: 'put_page', params: { slug: 'notes/kettle', content: PAGE } });
}, 60_000);

test('a page is printed as its file is', async () => {
  reply = { answer: { slug: 'notes/kettle', revision: 'r2', content: PAGE, compiled_truth: 'It whistles.' } };
  const read = await gbrain(['get', 'notes/kettle']);
  expect({ out: read.out, revision: read.err.includes('--expected-revision r2') }).toEqual({ out: PAGE, revision: true });
  expect(requests[0].params).toEqual({ slug: 'notes/kettle', include_content: true });
}, 60_000);

test('a save without an answer is asked again as the same save, and then its id is given out', async () => {
  silent = 1;
  expect((await gbrain(['put', 'notes/kettle'], {}, PAGE)).code).toBe(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  silent = 2;
  requests = [];
  const lost = await gbrain(['put', 'notes/kettle', '--json'], {}, PAGE);
  expect(lost.code).not.toBe(0);
  expect(JSON.parse(lost.out).suggestion).toContain(requests[0].params.request_id);
  for (const said of [{ error: { code: 'storage', message: 'disk full' } }, { refused: { code: 'internal_error', message: 'disk full', suggestion: '' } }]) {
    [requests, reply] = [[], said];
    const failed = JSON.parse((await gbrain(['put', 'notes/kettle', '--json'], {}, PAGE)).out);
    expect([failed.message.includes('disk full'), failed.suggestion.includes(requests[0].params.request_id)]).toEqual([true, true]);
  }
}, 60_000);

test('its id is given out too if the engine is gone and doesn\'t start again', async () => {
  dies = true;
  try {
    const lost = JSON.parse((await gbrain(['put', 'notes/kettle', '--json'], {}, PAGE)).out);
    expect(requests).toHaveLength(1);
    expect([lost.code, lost.message.includes("didn't start"), lost.suggestion.includes(requests[0].params.request_id)]).toEqual(['internal_error', true, true]);
    // Nothing was asked, so nothing was saved.
    expect(JSON.parse((await gbrain(['put', 'notes/kettle', '--json'], {}, PAGE)).out).code).toBe('config_error');
  } finally { dies = false; listen(); }
}, 60_000);

test('an engine that needs long to start is left alone, and the caller is told to ask again', async () => {
  const dir = mkdtempSync(join(root, 'slow-')), bin = join(dir, 'engine');
  writeFileSync(bin, `#!/bin/sh\necho $$ >> ${join(dir, 'started')}\nexec sleep 30\n`, { mode: 0o755 });
  const started = () => readFileSync(join(dir, 'started'), 'utf8').trim().split('\n').map(Number);
  const said = await hold({ dir, bin }, 1500).then(() => null, e => e);
  try {
    expect([said.code, said.suggestion.includes('again')]).toEqual(['rust_engine_starting', true]);
    expect(started()).toHaveLength(1);
    expect(process.kill(started()[0]!, 0)).toBe(true);
    // The next caller finds the brain taken by it.
    writeFileSync(join(dir, 'taken'), '#!/bin/sh\necho \'{"error":{"code":"brain_in_use","message":"another process has this brain open"}}\' >&2\nexit 75\n', { mode: 0o755 });
    expect((await hold({ dir, bin: join(dir, 'taken') }, 500).then(() => null, e => e)).code).toBe('rust_engine_starting');
  } finally { process.kill(started()[0]!, 'SIGKILL'); }
}, 60_000);

test('whoever keeps the engine open keeps the next one too once a request has started it, and starts none himself', async () => {
  const dir = mkdtempSync(join(root, 'kept-')), bin = join(dir, 'engine'), open = new Set<object>();
  writeFileSync(bin, `#!/bin/sh\necho $$ >> ${join(dir, 'started')}\nexec sleep 50\n`, { mode: 0o755 });
  const engine = () => Bun.listen({ unix: join(dir, 'engine.sock'), socket: { open(s) { open.add(s); }, close(s) { open.delete(s); }, data(s) { s.write('{"version":1}\n'); } } });
  const settled = async (count: number) => { for (const until = Date.now() + 5000; open.size !== count && Date.now() < until;) await Bun.sleep(10); await Bun.sleep(50); expect(open.size).toBe(count); };
  let it = engine();
  try {
    const letGo = await hold({ dir, bin });
    const kept = keeper({ dir, bin });
    await kept.again(); await kept.again();
    await settled(2);
    it.stop(true); rmSync(join(dir, 'engine.sock'), { force: true });
    await kept.again();
    await settled(0);
    expect(existsSync(join(dir, 'started'))).toBe(false);
    it = engine();
    await ask({ dir, bin }, { op: 'version' });
    await settled(1);
    await kept.again();
    await settled(2);
    letGo(); kept.letGo();
    await settled(0);
  } finally { it.stop(true); }
}, 60_000);

test('a server is there before its engine is, and a tool that was called early gets its answer', async () => {
  const dir = mkdtempSync(join(root, 'late-')), bin = join(dir, 'engine'), here = listener;
  writeFileSync(bin, `#!/bin/sh\necho $$ > ${join(dir, 'started')}\nexec sleep 50\n`, { mode: 0o755 });
  config({ database_path: dir, rust_next_bin: bin });
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env: { ...rest, GBRAIN_HOME: root }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  try {
    for (const l of [hello, rpc(2, 'tools/call', { name: 'put_page', arguments: { slug: 'a', content: 'x' } }), rpc(3, 'tools/list', {})]) p.stdin.write(`${JSON.stringify(l)}\n`);
    let said = '';
    const ids = () => said.split('\n').slice(0, -1).map(l => JSON.parse(l).id);
    const texts = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const until = async (id: number) => { while (!ids().includes(id)) { const { value, done } = await texts.read(); if (done) throw new Error('the server ended'); said += value; } };
    await until(3);
    expect([ids(), requests]).toEqual([[1, 3], []]);
    listen(dir);
    await until(2);
    expect(requests.map(r => r.params.slug)).toEqual(['a']);
    expect(JSON.parse(said.trim().split('\n').at(-1)!).result.isError).toBeUndefined();
  } finally {
    p.kill(); await p.exited;
    if (listener !== here) { listener.stop(true); listener = here; }
    process.kill(Number(readFileSync(join(dir, 'started'), 'utf8')), 'SIGKILL');
  }
}, 40_000);

test('a command for another brain doesn\'t reach this one', async () => {
  for (const [args, more] of [[['--brain', 'work'], {}], [[], { GBRAIN_BRAIN_ID: 'work' }]] as const) {
    for (const command of [['forget', '812-3fa09c'], ['get', 'notes/kettle']]) expect((await gbrain([...args, ...command], more)).code).not.toBe(0);
  }
  expect(requests).toEqual([]);
  expect((await gbrain(['--brain', 'host', 'forget', '812-3fa09c'])).code).toBe(0);
}, 60_000);

test('a refusal reaches the caller as the engine said it', async () => {
  reply = { refused: { code: 'edit_no_match', message: 'Edit 1 is nowhere in the page.', suggestion: 'Read it again.' } };
  const { out, code } = await gbrain(['edit', 'notes/kettle', '--expected-revision', 'r1', '--edits', '[{"old_text":"a","new_text":"b"}]', '--json']);
  expect(code).not.toBe(0);
  expect(JSON.parse(out)).toMatchObject({ code: 'edit_no_match', message: 'Edit 1 is nowhere in the page.', suggestion: 'Read it again.' });
  const [said] = await stdio([], [rpc(2, 'tools/call', { name: 'edit_page', arguments: { slug: 'a' } })]);
  expect(said.result.isError).toBe(true);
  expect(JSON.parse(said.result.content[0].text)).toMatchObject({ error: 'edit_no_match', suggestion: 'Read it again.' });
}, 60_000);

test('--as reads as a member and saves nothing in his name', async () => {
  reply = { answer: { slug: 'a', revision: 'r', content: 'x' } };
  expect((await gbrain(['get', 'a', '--as', 'alice'])).code).toBe(0);
  expect(requests[0]).toMatchObject({ caller: { member: 'alice' }, key: { read_only: true } });
  expect((await gbrain(['put', 'a', '--as', 'alice'], {}, 'x')).code).not.toBe(0);
  expect((await gbrain(['put', 'a'], { GBRAIN_ENFORCED_MEMBER: 'alice' }, 'x')).code).not.toBe(0);
  expect((await gbrain(['forget', '7'], { GBRAIN_ENFORCED_MEMBER: 'alice' })).code).not.toBe(0);
  expect(requests).toHaveLength(1);
}, 60_000);

test('over stdio the caller, the source and the right to save come from how it was started', async () => {
  const put = rpc(2, 'tools/call', { name: 'put_page', arguments: { slug: 'a', content: 'x', caller: { local: true }, key: { source: 'other' }, member: 'bob', request_id: 'r' } });
  await stdio(['--stdio-member', 'alice', '--save-to', 'mine'], [put]);
  await stdio([], [put]);
  expect(requests.map(r => [r.caller, r.key])).toEqual([[{ member: 'alice' }, { program: 'codex', source: 'mine', read_only: false }], [{}, { program: 'codex', read_only: false }]]);
  requests = [];
  await stdio([], [put], { GBRAIN_SOURCE: 'pinned' });
  await stdio(['--save-to', 'mine'], [put], { GBRAIN_SOURCE: 'pinned' });
  expect(requests.map(r => r.key.source)).toEqual(['pinned', 'mine']);
  const [all, reads] = await Promise.all([[], ['--access', 'read-only']].map(args => stdio(args, [rpc(2, 'tools/list', {})])));
  const names = (r: any[]) => r[0].result.tools.map((t: any) => t.name);
  expect(names(reads!)).toEqual(['query', 'search', 'recall', 'list_pages', 'resolve_slugs', 'get_backlinks', 'traverse_graph', 'entity', 'entity_timeline', 'get_recent_salience', 'context_pack', 'delta', 'synthesize', 'whoami', 'get_page', 'get_write_request', 'list_write_conflicts']);
  expect(names(all!)).toEqual(['query', 'search', 'recall', 'list_pages', 'resolve_slugs', 'get_backlinks', 'traverse_graph', 'entity', 'entity_timeline', 'get_recent_salience', 'context_pack', 'delta', 'synthesize', 'whoami', 'get_page', 'put_page', 'capture', 'add_timeline_entry', 'edit_page', 'delete_page', 'restore_page', 'remember', 'correct', 'memory_conversation_mode', 'forget', 'get_write_request', 'list_write_conflicts', 'cancel_write_request']);
}, 60_000);

test('over HTTP they come from the entry of the token, as it is in config.json then', async () => {
  const entry = (more: object = {}) => ({ http_tokens: [{ sha256: createHash('sha256').update('t').digest('hex'), member: 'alice', name: 'Alice\'s phone', source: 'mine', ...more }] });
  config(entry());
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', String(port)], { env: { ...rest, GBRAIN_HOME: root }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  try {
    let said = '';
    for await (const part of p.stderr) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
    const post = async (body: object) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer t' } })).json() as any)?.result;
    const put = rpc(2, 'tools/call', { name: 'put_page', arguments: { slug: 'a', content: 'x' } });
    await post(put);
    config(entry({ read_only: true }));
    await post(put);
    expect(requests.map(r => [r.caller, r.key])).toEqual([undefined, true].map(read_only => [{ member: 'alice' }, { name: 'Alice\'s phone', source: 'mine', ...(read_only ? { read_only } : {}) }]));
    expect((await post(rpc(3, 'tools/list', {}))).tools).toHaveLength(17);
    reply = { answer: { member: 'alice', is_owner: false, shared: true, write_source: 'mine', read_sources: ['mine', 'team'] } };
    expect(JSON.parse((await post(rpc(4, 'tools/call', { name: 'whoami', arguments: {} }))).content[0].text)).toMatchObject({ transport: 'legacy', token_name: 'Alice\'s phone', scopes: ['read'], write_source: null, read_sources: ['mine', 'team'], access: { member: 'alice', bound_by: 'credential' } });
    config(entry({ readOnly: true }));
    expect(await post(put)).toBeUndefined();
    expect(requests).toHaveLength(3);
  } finally { p.kill(); await p.exited; }
}, 60_000);

test('a page moves to another source as it was shown, and one that can\'t doesn\'t hold up the others', async () => {
  let revision = 'r1';
  const no = (code: string) => ({ refused: { code, message: `${code}.`, suggestion: 'Do this.' } });
  reply = ({ name, params: p }) => {
    if (name !== 'move_page') return { answer: {} };
    if (p.slug === 'taken') return no('page_identity_changed');
    if (p.slug === 'there') return no('already_moved');
    if (p.source_id === 'gone') return no('unknown_source');
    return { answer: { slug: p.slug, path: `${p.slug}.md`, revision: 'r1', facts: 2, was: { revision, visibility: p.slug === 'open' ? 'world' : 'private', marked: false }, marks_private: p.slug === 'leaves', persistence: { git_state: 'queued' } } };
  };
  const args = ['pages', 'move', 'open', 'leaves', 'taken', 'there', 'open', '--from', 'mine', '--to', 'team'];
  const seen = await gbrain(args);
  expect(seen).toMatchObject({ code: 0, err: '' });
  expect(seen.out).toStartWith(`Would move 2 pages from mine to team:
  open (file open.md, 2 facts)
  leaves (file leaves.md, 2 facts, private)
    gets visibility: private first, because mine is a private source; --open leaves it without the mark
Can't move 1 page:
  taken: page_identity_changed. Do this.
Already in team: there
`);
  expect(requests).toHaveLength(4);
  expect(requests[0]).toEqual({ op: 'do', caller: { local: true }, key: { program: 'gbrain' }, name: 'move_page', params: { slug: 'open', source_id: 'mine', to: 'team', open: false, preview: true } });

  const { hash } = JSON.parse((await gbrain([...args, '--json'])).out);
  const apply = [...args, '--json', '--apply', '--expect', hash];
  revision = 'r2';
  requests = [];
  expect(await gbrain(apply)).toMatchObject({ code: 1, out: expect.stringContaining('preview_changed') });
  expect(requests.every(r => r.params.preview)).toBe(true);

  revision = 'r1';
  requests = [];
  const done = await gbrain(apply);
  expect({ code: done.code, ...JSON.parse(done.out) }).toMatchObject({ code: 0, status: 'moved', undo: ['gbrain', 'pages', 'move', 'open', 'leaves', '--from', 'team', '--to', 'mine', '--open'],
    pages: [{ slug: 'open', status: 'moved', git_state: 'queued' }, { slug: 'leaves', status: 'moved' }] });
  expect(requests.filter(r => !r.params.preview).map(r => r.params)).toEqual(['open', 'leaves'].map(slug => ({ slug, source_id: 'mine', to: 'team', open: false, expected_revision: 'r1', request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })));

  requests = [];
  expect(await gbrain(['pages', 'move', 'open', '--from', 'gone', '--to', 'team'])).toMatchObject({ code: 1, out: expect.stringContaining('Refused (unknown_source)') });
  for (const [more, env] of [[['--as', 'alice'], {}], [[], { GBRAIN_ENFORCED_MEMBER: 'alice' }]] as Array<[string[], Record<string, string>]>) expect((await gbrain([...args, ...more], env)).code).not.toBe(0);
  expect((await gbrain(['pages', 'purge-deleted'])).code).not.toBe(0);
  expect(requests).toHaveLength(1);
}, 30_000);

test('moving a page is no tool of a session', async () => {
  const [tools, call] = await stdio([], [rpc(2, 'tools/list', {}), rpc(3, 'tools/call', { name: 'move_page', arguments: { slug: 'open', source_id: 'mine', to: 'team' } })]);
  expect(tools.result.tools.map((t: { name: string }) => t.name)).not.toContain('move_page');
  expect(call.result?.isError ?? call.error !== undefined).toBe(true);
  expect(requests.filter(r => r.name === 'move_page')).toEqual([]);
});
