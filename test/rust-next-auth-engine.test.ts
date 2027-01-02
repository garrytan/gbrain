/**
 * `gbrain auth` and `gbrain serve --http`, with the real engine: several agents at once, each with a key of its own.
 *
 * 1. Protects: a key opens what its member may read and nothing else, is shown once and stored only as its hash, and opens nothing once it's revoked.
 * 2. Fails when: a key that names nobody reads a private page; one that only reads can save; a save doesn't carry the name of its key; or a server that
 *    runs already still takes a revoked key.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialError } from '../src/core/creds/errors.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'key-')));
const [dir, repo, config] = [join(home, 'b'), join(home, 'team'), join(home, '.gbrain', 'config.json')];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
const env = { ...rest, GBRAIN_HOME: home };
const port = 20_000 + Math.floor(Math.random() * 20_000);
const OWNER = 'made-up-owner-sign-in-0123456789abcdef';
let server: ReturnType<typeof Bun.spawn> | undefined;

async function gbrain(args: string[], stdin = '', more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...env, ...more }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const key = async (...args: string[]) => {
  const made = await gbrain(['auth', 'create', ...args]);
  expect(made.code, made.all).toBe(0);
  return made.out.trim();
};
const post = (token: string, name: string, args: object, more: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...more },
});
const call = async (token: string, name: string, args: object) => {
  const { result } = await (await post(token, name, args)).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { failed: result.isError ?? false, said: JSON.parse(result.content[0]!.text) };
};
const found = async (token: string) => (await call(token, 'search', { query: 'quagswick', match: 'keyword' })).said.map((r: { slug: string }) => r.slug).sort();

describe.skipIf(!PROGRAM)('a key for each agent, with the real engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(repo);
    writeFileSync(config, JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    writeFileSync(join(repo, 'kettle.md'), '# Kettle\n\nThe quagswick kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect(Bun.spawnSync(['git', ...args], { cwd: repo }).exitCode).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: repo, branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    const changes = [{ PutSettings: { owner: 'olga' } }, ...['olga', 'alice'].map(id => ({ PutMember: { id, email: `${id}@example.com` } })), { PutSource: { id: 'team' } }];
    writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore' }).exited).toBe(0);
    expect((await gbrain(['put', 'diary', '--source', 'team'], '---\nvisibility: private\n---\nThe quagswick diary\n')).code).toBe(0);
  }, 60_000);
  afterAll(async () => { server?.kill(); await server?.exited; await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('each key opens what its member may read, several save at once, and a revoked one opens nothing from then on', async () => {
    const none = await gbrain(['serve', '--http', '--port', String(port)]);
    expect([none.code === 0, none.err]).toEqual([false, expect.stringContaining('gbrain auth create')]);

    const [olga, alice, codex, reader] = [await key('olga-laptop', '--member', 'olga', '--source', 'team'), await key('alice-laptop', '--member', 'alice', '--source', 'team'), await key('codex', '--source', 'team'), await key('watcher', '--member', 'olga', '--scopes', 'read')];
    expect(new Set([olga, alice, codex, reader]).size).toBe(4);
    const folder = join(home, '.gbrain', 'http-keys');
    expect(readdirSync(folder).sort()).toEqual(['alice-laptop.json', 'codex.json', 'olga-laptop.json', 'watcher.json']);
    const kept = [config, ...readdirSync(folder).map(f => join(folder, f))].map(f => readFileSync(f, 'utf8')).join('\n');
    const listed = await gbrain(['auth', 'list', '--json']);
    for (const token of [olga, alice, codex, reader]) { expect(kept).not.toContain(token); expect(listed.all).not.toContain(token); }
    const id = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 16);
    expect(JSON.parse(listed.out).tokens).toEqual([
      { id: id(alice), name: 'alice-laptop', member: 'alice', source: 'team', scopes: ['read', 'write'] }, { id: id(codex), name: 'codex', member: null, source: 'team', scopes: ['read', 'write'] },
      { id: id(olga), name: 'olga-laptop', member: 'olga', source: 'team', scopes: ['read', 'write'] }, { id: id(reader), name: 'watcher', member: 'olga', source: null, scopes: ['read'] },
    ]);

    server = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', String(port)], { env: { ...env, GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    let said = '';
    for await (const part of server.stderr as ReadableStream<Uint8Array>) { said += new TextDecoder().decode(part); if (said.includes('/mcp')) break; }
    expect(await found(olga)).toEqual(['diary', 'kettle']);
    expect(await found(reader)).toEqual(['diary', 'kettle']);
    expect(await found(alice)).toEqual(['kettle']);
    expect(await found(codex)).toEqual(['kettle']);
    expect((await call(codex, 'get_page', { slug: 'diary' })).failed).toBe(true);
    expect((await call(codex, 'whoami', {})).said).toMatchObject({ token_name: 'codex', access: { member: null } });
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect([health.status, await health.json()]).toEqual([200, { status: 'ok', version: expect.any(String), engine: 'rust-next' }]);

    const saves = await Promise.all([olga, alice, codex].flatMap((token, who) => [1, 2, 3, 4].map(n => call(token, 'put_page', { slug: `note-${who}-${n}`, content: `The zibbleton note ${who} ${n}` }))));
    expect(saves.filter(s => s.failed)).toEqual([]);
    expect((await call(reader, 'put_page', { slug: 'no', content: 'no' })).failed).toBe(true);
    expect((await call(alice, 'search', { query: 'zibbleton', match: 'keyword' })).said).toHaveLength(12);
    // Keys of one member that give their session the same name each get what is new, also those without a name.
    const was = readFileSync(config, 'utf8');
    const byHand = ['by-hand-1', 'by-hand-2'];
    writeFileSync(config, JSON.stringify({ ...JSON.parse(was), http_tokens: byHand.map(token => ({ sha256: new Bun.CryptoHasher('sha256').update(token).digest('hex'), member: 'olga' })) }));
    const news = async (token: string) => (await call(token, 'delta', { session_id: 'main' })).said.pages.length;
    const all = [olga, reader, ...byHand];
    for (const token of all) expect(await news(token)).toBe(0);
    await Bun.sleep(2_500);
    await call(codex, 'put_page', { slug: 'fresh', content: 'Fresh.' });
    await Bun.sleep(3_500);
    const hers = await news(olga);
    expect(hers).toBeGreaterThan(0);
    for (const token of all.slice(1)) expect([await news(token), await news(token)]).toEqual([hers, 0]);
    writeFileSync(config, was);
    expect((await gbrain(['sync'])).code).toBe(0);
    const log = Bun.spawnSync(['git', 'log', '--format=%an %B', '--', 'note-2-1.md'], { cwd: repo }).stdout.toString();
    expect(log).toContain('codex');

    // The address a key was used from is in the server's log, and in neither the brain nor its backup.
    expect((await post(codex, 'whoami', {}, { 'x-forwarded-for': '203.0.113.7' })).status).toBe(200);
    expect((await gbrain(['engine', 'backup'])).code).toBe(0);
    const logged = (at: string) => Bun.spawnSync(['grep', '-rlaF', '203.0.113.7', at]).stdout.toString().split('\n').filter(Boolean);
    expect(readdirSync(`${dir}-backups`).some(name => name.endsWith('.backup'))).toBe(true);
    expect([dir, `${dir}-backups`, repo].flatMap(logged)).toEqual([]);
    expect(logged(home).every(at => at.startsWith(join(home, '.gbrain', 'serve', 'request-log.sqlite')))).toBe(true);
    expect(logged(home)).not.toEqual([]);

    // The owner's list of sources: a repository the engine follows, and the last run of a Google account.
    const asked = `http://127.0.0.1:${port}/admin/api/sources`;
    for (const headers of [{}, { authorization: `Bearer ${olga}` }] as Record<string, string>[]) expect((await fetch(asked, { headers })).status).toBe(401);
    const login = await fetch(`http://127.0.0.1:${port}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: OWNER }) });
    const sources = async () => await (await fetch(asked, { headers: { cookie: login.headers.get('set-cookie')!.split(';')[0]! } })).json();
    const team = { id: 'team', name: 'team', federated: true };
    expect(await sources()).toEqual([{ ...team, kind: 'git', services: [], account: null, state: 'working', last_good_sync_at: expect.any(String), last_error: null, expected_every_seconds: 600, newest_content_at: null, older_items: null }]);
    const at = new Date().toISOString(), google = (more: object) => writeFileSync(join(dir, 'google', 'team.json'), JSON.stringify({ config: { g_account: 'alice@example.com', g_services: 'gmail,contacts' }, ...more }));
    const ran = { at, saved: 0, deleted: 0, waiting: 0, failing: [], errors: {}, notes: [] };
    mkdirSync(join(dir, 'google'), { recursive: true });
    google({});
    expect(await sources()).toMatchObject([{ ...team, kind: 'google', services: ['mail', 'contacts'], account: 'alice@example.com', state: 'never_synced', last_good_sync_at: null }]);
    google({ last: ran });
    expect(await sources()).toMatchObject([{ state: 'working', last_good_sync_at: at }]);
    google({ good: '2026-12-31T00:00:00.000Z', last: { ...ran, errors: { gmail: new CredentialError('invalid_grant_revoked').message } } });
    expect(await sources()).toMatchObject([{ state: 'failing', last_good_sync_at: '2026-12-31T00:00:00.000Z', last_error: { at, code: 'invalid_grant_revoked', message: 'The sign-in no longer works.' } }]);
    rmSync(join(dir, 'google'), { recursive: true });

    expect((await gbrain(['auth', 'revoke', 'alice-laptop'])).code).toBe(0);
    expect((await post(alice, 'whoami', {})).status).toBe(401);
    expect((await post(codex, 'whoami', {})).status).toBe(200);
    for (const name of ['olga-laptop', 'codex', 'watcher']) expect((await gbrain(['auth', 'revoke', name])).code).toBe(0);
    expect((await post(olga, 'whoami', {})).status).toBe(401);
  }, 90_000);

  test('keys made and taken away at the same moment all count', async () => {
    const names = [1, 2, 3, 4].map(n => `old-${n}`);
    for (const name of names) await key(name);
    const done = await Promise.all([...names.map(name => ['revoke', name]), ...names.map((_, i) => ['create', `new-${i + 1}`]), ['create', 'same'], ['create', 'same']].map(args => gbrain(['auth', ...args])));
    expect(done.map(d => d.code === 0).filter(Boolean)).toHaveLength(9);
    const left = JSON.parse((await gbrain(['auth', 'list', '--json'])).out).tokens.map((t: { name: string }) => t.name);
    expect(left).toEqual(['new-1', 'new-2', 'new-3', 'new-4', 'same']);
    for (const name of left) expect((await gbrain(['auth', 'revoke', name])).code).toBe(0);
  }, 90_000);

  test('a key that can\'t be what was meant is refused', async () => {
    await key('twice');
    const was = readFileSync(config, 'utf8');
    for (const [args, says] of [
      [['create'], 'name'], [['create', 'twice'], 'already'], [['create', 'x', '--member', 'nobody'], 'nobody'], [['create', 'x', '--source', 'nowhere'], 'nowhere'], [['create', 'x', '--scopes', 'admin'], 'admin'],
      [['create', 'x', '--sources', 'team'], '--sources'], [['create', '../x'], 'can\'t be the name'], [['revoke', 'nobody'], 'nobody'], [['revoke', '../config'], 'no key'], [['register-client', 'x'], 'register-client'],
    ] as Array<[string[], string]>) {
      const said = await gbrain(['auth', ...args]);
      expect(said.code, said.all).not.toBe(0);
      expect(said.all).toContain(says);
    }
    expect((await gbrain(['auth', 'create', 'x'], '', { GBRAIN_ENFORCED_MEMBER: 'alice' })).code).not.toBe(0);
    expect(readFileSync(config, 'utf8')).toBe(was);
    // Written by hand, and not said whose it is.
    writeFileSync(config, JSON.stringify({ ...JSON.parse(was), http_tokens: [{ sha256: 'a'.repeat(64), name: 'x' }] }));
    expect((await gbrain(['serve', '--http', '--port', String(port + 1)])).err).toContain('whose key');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(was), http_tokens: [{ sha256: 'a'.repeat(64), name: 'by-hand', member: null }] }));
    const byHand = await gbrain(['auth', 'revoke', 'by-hand']);
    expect([byHand.code === 0, byHand.err]).toEqual([false, expect.stringContaining('still opens the brain')]);
    writeFileSync(config, was);
  }, 60_000);
});
