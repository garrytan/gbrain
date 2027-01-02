/**
 * The vault through the owner's own 1Password Connect server (src/core/creds/onepassword-server.ts): a server on this
 * computer built from Connect's published API. Made-up keys; no provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import * as op from '../src/core/creds/onepassword.ts';
import { WriteRefused } from '../src/core/creds/onepassword-client.ts';
import { connectServer, serverAddress } from '../src/core/creds/onepassword-server.ts';
import { readSyncState } from '../src/core/creds/onepassword-state.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { ACCESS_TOKEN, accessToken, FakeConnect } from './helpers/fake-onepassword-connect.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', K3 = 'fake-key-three-3333333', HOUR = 3_600_000, MINUTE = 60_000, ID = 'openai:default';
let home: string, fake: FakeOnePassword, server: FakeConnect, vault: FileVaultBackend, env: Record<string, string>, said: string, refused: Set<string>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-connect-'));
  fake = new FakeOnePassword(); server = new FakeConnect(fake); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); env = {}; said = ''; refused = new Set();
});
afterEach(async () => {
  await server.stop();
  for (const secret of [TOKEN, ACCESS_TOKEN, K1, K2, K3]) expect(said).not.toContain(secret);
  expect(server.asked.filter(call => !/^(GET|POST|PUT) /.test(call))).toEqual([]); // Connect deletes for good
  rmSync(home, { recursive: true, force: true });
});

async function run(args: string[], stdin: string | null = null): Promise<{ code: number; out: string; err: string; json: Record<string, any> }> {
  let out = '', err = '';
  const code = await withEnv({ GBRAIN_HOME: home, HOME: home }, () => executeCreds(['1password', ...args], {
    vault, env, stdinIsTTY: stdin === null, readStdin: async () => ({ ok: true, text: stdin ?? '', raw: Buffer.from(stdin ?? '') }), now: () => new Date(fake.now), logDir: join(home, 'logs'),
    onepassword: { connect: server.connect, check: async (_provider, key) => refused.has(key) ? 'refused' : 'accepted' }, stdout: part => { out += part; }, stderr: part => { err += part; },
  }));
  said += out + err;
  let json = {};
  try { json = JSON.parse(out); } catch { /* the answer is text */ }
  return { code, out, err, json };
}
const passes = (ms: number) => { fake.now += ms; };
const connect = (...more: string[]) => run(['connect', '--server', server.address, '--stdin', '--json', ...more], ACCESS_TOKEN);
const sync = async (...more: string[]) => (await run(['sync', '--json', ...more])).json;
const status = async () => (await run(['status', '--json'])).json;
const start = async () => { expect((await connect()).code).toBe(0); return await sync(); };
const key = async (id = ID) => (await vault.get(id))?.secret.token ?? null;
const of = (answer: Record<string, any>, id = ID) => answer.items.filter((row: op.OnePasswordRow) => row.id === id).map((row: op.OnePasswordRow) => [row.state, row.reason]);
const writes = () => server.asked.filter(call => !call.startsWith('GET '));
const set = (token: string, id = ID) => vault.upsertGrant({ keepSwitchedOff: true, entry: { id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: id.split(':')[1]!, connected_at: '2027-01-01T00:00:00.000Z' } } });
/** A key that was set here, picked and sent, an hour ago. */
const sent = async () => { fake.add('Other', 'gbrain/weather', K3); await start(); await set(K1); passes(HOUR); expect(of((await run(['send', ID, '--json'])).json)).toEqual([['sent', null]]); passes(HOUR); await sync(); passes(HOUR); server.asked = []; return fake.items.find(item => item.tags.includes('gbrain/openai'))!; };
const code = async (act: () => Promise<unknown>): Promise<string> => { try { await act(); } catch (error) { said += `${String(error)} ${(error as Error).stack} ${JSON.stringify(error)}`; return error instanceof WriteRefused ? error.reason : (error as { code: string }).code; } return 'no error'; };

describe('the client', () => {
  const client = () => connectServer(server.address, ACCESS_TOKEN), at = '2027-01-02T10:00:00.000Z';

  test('gives the same list and the same key as 1Password itself, with times in whole seconds', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); fake.add('Mail', 'gbrain/exa', K2, 'Password'); fake.add('Shop', [], K3, 'Login');
    const own = await fake.connect(TOKEN), ids = fake.items.map(i => i.id);
    expect(await client().vaults()).toEqual(await own.vaults());
    expect(await client().items('vault-1')).toEqual((await own.items('vault-1')).map(item => item.title === 'Shop' ? { ...item, category: 'LOGIN' } : item)); // no kind that comes in, whatever its name
    const got = await client().fields('vault-1', ids), want = await own.fields('vault-1', ids);
    for (const id of ids) expect(got.get(id)).toMatchObject({ updated_at: want.get(id)!.updated_at, fields: expect.arrayContaining(want.get(id)!.fields) });
  });

  test('each answer that is none has its own meaning, and none of them repeats what the server said or the token', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    const reads = () => code(() => client().items('vault-1')), changes = () => code(() => client().change('vault-1', { id: 'item-openai', updated_at: at }, 'credential', K2));
    for (const [answer, is] of [[401, 'onepassword_token_invalid'], [403, 'onepassword_vault_missing'], [404, 'onepassword_vault_missing'], [429, 'onepassword_rate_limited'], [500, 'onepassword_unreachable'], [503, 'onepassword_unreachable']] as const) { server.answers = answer; expect([answer, await reads()]).toEqual([answer, is]); }
    for (const answer of [() => new Response('<html>'), () => new Response('{}'), () => new Response('404 page not found', { status: 404 }), () => Response.redirect(`${server.address}/v1/vaults`)]) { server.answers = answer; expect(await reads()).toBe('onepassword_unreachable'); }
    server.answers = null;
    for (const [answer, is] of [[401, 'onepassword_token_invalid'], [403, 'read_only'], [409, 'changed_meanwhile'], [400, 'cannot_edit'], [413, 'onepassword_unreachable'], [500, 'onepassword_unreachable']] as const) { server.writes = answer; expect([answer, await changes()]).toEqual([answer, is]); }
    server.writes = () => Response.json({ message: `Bearer ${ACCESS_TOKEN} ${K1}` }, { status: 500 });
    expect(await changes()).toBe('onepassword_unreachable');
    expect(fake.items[0]!.fields[0]!.value).toBe(K1);
  });

  test('never goes along with a redirect, so the token gets to no other address', async () => {
    const got: string[] = [], other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => { got.push(request.url); return Response.json([]); } });
    try {
      server.answers = () => Response.redirect(`http://127.0.0.1:${other.port}/v1/vaults`, 307);
      expect(await code(() => client().vaults())).toBe('onepassword_unreachable');
      expect(got).toEqual([]);
    } finally { await other.stop(true); }
  });

  test('a change sends the whole item back with its version and only the key different; any other version is left alone', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1);
    server.more.set(item.id, { sections: [{ id: 's', label: 'Mine' }], urls: [{ href: 'https://example.com' }] });
    passes(HOUR);
    expect(await client().change('vault-1', { id: item.id, updated_at: at }, 'credential', K2)).toEqual({ id: item.id, updated_at: '2027-01-02T11:00:00.000Z' });
    expect(server.bodies).toEqual([expect.objectContaining({ id: item.id, title: 'OpenAI', version: 1, tags: ['gbrain/openai'], sections: [{ id: 's', label: 'Mine' }], urls: [{ href: 'https://example.com' }], fields: [{ id: 'credential', label: 'credential', type: 'CONCEALED', value: K2 }, { id: 'notesPlain', type: 'STRING', purpose: 'NOTES', label: 'notesPlain' }] })]);
    expect(await client().change('vault-1', { id: item.id, updated_at: at }, 'credential', K3)).toBeNull();
    expect(server.bodies).toHaveLength(1);
    expect(item.fields[0]!.value).toBe(K2);
  });

  test('an item with a file, or a field that may not come back whole, isn\'t written', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1);
    for (const more of [{ files: [{ id: 'f', name: 'a.pem' }] }, { fields: [{ id: 'credential', type: 'CONCEALED', value: K1 }, { id: 'x', type: 'SSHKEY', value: 'made up' }] }, { fields: [] }]) {
      server.more.set(item.id, more);
      expect(await code(() => client().change('vault-1', { id: item.id, updated_at: at }, 'credential', K2))).toBe('cannot_edit');
    }
    expect(server.bodies).toEqual([]);
  });

  test('has no way to archive, and takes only an address', () => {
    expect(client().archive).toBeUndefined();
    expect(['http://localhost:8080/', ' https://connect.example.com/op/v1/ ', 'http://10.0.0.5:8080/v1'].map(serverAddress)).toEqual(['http://localhost:8080', 'https://connect.example.com/op', 'http://10.0.0.5:8080']);
    for (const wrong of ['localhost:8080', 'ftp://a', 'http://me:secret@a', 'http://a/?b=c', 'http://a/#b', ACCESS_TOKEN, '']) expect(serverAddress(wrong)).toBeNull();
  });
});

describe('connecting', () => {
  test('with the address and a token: a key comes in, and 1Password itself is never asked nor counted', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    const done = await connect();
    expect(done.json).toMatchObject({ status: 'connected', server: server.address, via: { kind: 'connect', server: server.address, from_env: false }, token: { from: 'saved' }, vault: { id: 'vault-1', name: 'GBrain' }, counts: { new: 1 } });
    expect(of(await sync())).toEqual([['new', null]]);
    expect(await key()).toBe(K1);
    passes(HOUR); await sync('--scheduled');
    expect(await status()).toMatchObject({ via: { kind: 'connect' }, requests: { last_24_hours: 0, items_opened: 0, paused: false, message: expect.stringContaining('limit doesn\'t count') }, last_error: null });
    expect(fake.calls).toEqual([]);
    expect((await run(['status'])).out).toContain(`your own 1Password Connect server at ${server.address}`);
  });

  test('a thousand keys come in with one sync, without a pause', async () => {
    for (let i = 0; i < 1000; i++) fake.add(`Key ${i}`, `gbrain/made-up-service/k${i}`, `fake-key-number-${String(i).padStart(6, '0')}`);
    const done = await start();
    expect(done.counts).toMatchObject({ new: 1000, waiting: 0 });
    expect(done.requests.paused).toBe(false);
  }, 60_000);

  test('"connect" alone takes both variables, which 1Password\'s own programs read too', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    env = { OP_CONNECT_HOST: `${server.address}/`, OP_CONNECT_TOKEN: ACCESS_TOKEN };
    expect((await run(['connect', '--json'])).json).toMatchObject({ status: 'connected', via: { kind: 'connect', server: server.address, from_env: true } });
    env = {};
    expect(of(await sync())).toEqual([['new', null]]); // where they aren't set, what was saved does it
    for (const half of [{ OP_CONNECT_HOST: server.address }, { OP_CONNECT_TOKEN: ACCESS_TOKEN }] as Array<Record<string, string>>) { env = half; expect((await run(['connect', '--json'])).out).toContain('creds_input_invalid'); }
  });

  test('with both variables set, Connect is asked instead of the service account; what that one may not write says nothing about this one', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    await run(['connect', '--stdin', '--json'], TOKEN); await sync(); await set(K2, 'exa:default');
    fake.writeFails = new Error('you do not have permission'); await run(['send', 'exa:default', '--json']);
    expect((await status()).send.can_write).toBe(false);
    passes(HOUR); fake.calls = [];
    env = { OP_CONNECT_HOST: server.address, OP_CONNECT_TOKEN: ACCESS_TOKEN };
    expect(of(await sync('--scheduled'), 'exa:default')).toEqual([['sent', null]]);
    expect(await status()).toMatchObject({ via: { kind: 'connect', from_env: true }, token: { from: 'env' }, send: { can_write: true } });
    expect(fake.calls).toEqual([]);
    expect(fake.items.filter(item => item.tags.includes('gbrain/exa'))).toHaveLength(1);
  });

  test('an address nobody can read is named, in the status too, and nothing goes around it', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    await run(['connect', '--stdin', '--json'], TOKEN); await sync(); fake.calls = []; passes(HOUR);
    env = { OP_CONNECT_HOST: 'http://me:hunter2@host', OP_CONNECT_TOKEN: ACCESS_TOKEN };
    expect((await run(['sync', '--json'])).out).toContain('OP_CONNECT_HOST isn\'t an address');
    expect((await status()).requests.message).toContain('OP_CONNECT_HOST isn\'t an address');
    expect(said).not.toContain('hunter2');
    expect([fake.calls, await key()]).toEqual([[], K1]);
  });

  test('from the service account to Connect and back: every key and every pick stays, and nothing comes in twice', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    await run(['connect', '--stdin', '--json'], TOKEN); await sync(); await set(K2, 'exa:default'); await run(['send', 'exa:default', '--json']); passes(HOUR);
    const before = await vault.all();
    expect((await connect()).json).toMatchObject({ replaced: true, moved: false });
    expect(of(await sync(), 'exa:default')).toEqual([['unchanged', null]]);
    expect((await vault.get(op.CONNECTION_ID))!.meta.onepassword_vault).toMatchObject({ server: server.address, sends: before[op.CONNECTION_ID]!.meta.onepassword_vault!.sends! });
    expect(writes()).toEqual([]);
    await run(['connect', '--stdin', '--json'], TOKEN);
    expect((await vault.get(op.CONNECTION_ID))!.meta.onepassword_vault!.server).toBeUndefined();
    expect((await status()).via).toEqual({ kind: 'service_account', server: null, from_env: false });
    for (const id of [ID, 'exa:default']) expect(await vault.get(id)).toEqual(before[id]!);
  });

  test('the wrong kind of token, a wrong address and a missing one are said before anything is saved', async () => {
    expect((await run(['connect', '--stdin', '--json'], ACCESS_TOKEN)).out).toContain('add --server <address>');
    expect((await run(['connect', '--server', server.address, '--stdin', '--json'], TOKEN)).out).toContain('a Connect server has access tokens of its own');
    expect((await run(['connect', '--server', 'localhost', '--stdin', '--json'], ACCESS_TOKEN)).out).toContain('--server takes an address');
    expect((await run(['connect', '--server', server.address, '--stdin', '--json'], accessToken('another'))).out).toContain('onepassword_token_invalid');
    expect([server.asked.length, fake.calls, await vault.all()]).toEqual([1, [], {}]);
  });

  test('the token can stay in a file of the host', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    const file = join(home, 'connect-token');
    writeFileSync(file, `${ACCESS_TOKEN}\n`, { mode: 0o600 });
    expect((await run(['connect', '--token-file', file, '--json'])).out).toContain('needs its address too');
    expect((await run(['connect', '--server', server.address, '--token-file', file, '--json'])).json).toMatchObject({ token: { from: 'file', file, problem: null }, via: { kind: 'connect' } });
    expect(of(await sync())).toEqual([['new', null]]);
    for (const name of readdirSync(join(home, '.gbrain'))) if (statSync(join(home, '.gbrain', name)).isFile()) expect([name, readFileSync(join(home, '.gbrain', name)).includes(ACCESS_TOKEN)]).toEqual([name, false]);
    writeFileSync(file, TOKEN);
    expect((await status()).token.problem).toContain('no access token of a 1Password Connect server');
  });
});

describe('down or behind', () => {
  test('a server that is down changes nothing, is named, and the service account isn\'t asked instead', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1);
    await run(['connect', '--stdin', '--json'], TOKEN); await start(); fake.calls = []; passes(HOUR);
    const before = await vault.all();
    await server.stop();
    const failed = await run(['sync', '--scheduled', '--json']);
    expect(failed.code).not.toBe(0);
    expect(failed.json.error).toMatchObject({ code: 'onepassword_unreachable', problem: expect.stringContaining('the Connect server at http://') });
    expect(await vault.all()).toEqual(before);
    expect((await status()).last_error.message).toContain('doesn\'t go around it');
    expect(fake.calls).toEqual([]);
  });

  test('an item it doesn\'t list keeps its key for ten minutes; after that it is gone, and kept for 30 days', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3); await start(); passes(HOUR);
    server.hides.add('item-openai');
    expect(of(await sync())).toEqual([['waiting', 'not_listed']]);
    passes(9 * MINUTE);
    expect(of(await sync())).toEqual([['waiting', 'not_listed']]);
    expect(await key()).toBe(K1);
    server.hides.clear(); expect(of(await sync())).toEqual([['unchanged', null]]);
    server.hides.add('item-openai'); passes(HOUR); await sync(); expect(await key()).toBe(K1); // the time begins again
    passes(HOUR);
    expect(of(await sync())).toEqual([['removed', 'item_gone']]);
    expect(await key()).toBeNull();
    await run(['restore', ID, '--json']);
    expect(await key()).toBe(K1);
  });

  test('an older version never puts an older key in place, however long it lasts; the newest one still comes in', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1), was = structuredClone(item);
    await start(); passes(HOUR); fake.edit(item, { value: K2 }); await sync(); expect(await key()).toBe(K2);
    server.older.set(item.id, was);
    for (const wait of [MINUTE, HOUR, HOUR, 24 * HOUR]) { passes(wait); expect(of(await sync())).toEqual([['waiting', 'not_listed']]); expect(await key()).toBe(K2); }
    server.older.clear();
    expect(of(await sync())).toEqual([['unchanged', null]]);
    passes(HOUR); fake.edit(item, { value: K3 }); await sync();
    expect(await key()).toBe(K3);
  });

  test('a key removed here stays out when the server falls back to an older version and catches up', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1), was = structuredClone(item); fake.add('Other', 'gbrain/weather', K3);
    await start(); passes(HOUR); fake.edit(item, { value: K2 }); await sync(); await vault.delete(ID); passes(HOUR); await sync();
    server.older.set(item.id, was);
    for (let i = 0; i < 3; i++) { passes(HOUR); await sync(); expect(await key()).toBeNull(); }
    server.older.clear(); passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'removed_here']]);
    expect(await key()).toBeNull();
  });

  test('a time that is a little earlier than it said, with the same key, settles', async () => {
    const item = await sent();
    item.updated_at = new Date(Date.parse(item.updated_at) - 1000).toISOString();
    await sync(); passes(HOUR);
    expect(of(await sync())).toEqual([['unchanged', null]]);
    await set(K2); passes(HOUR);
    expect(of(await sync())).toEqual([['sent', null]]);
    expect(item.fields[0]!.value).toBe(K2);
  });
});

describe('to 1Password through Connect', () => {
  test('a picked key goes, a change follows it into the same item, and a change there comes back', async () => {
    const item = await sent();
    expect(item).toMatchObject({ title: 'OpenAI', category: 'ApiCredentials', fields: [{ id: 'credential', value: K1 }] });
    await set(K2);
    expect(of(await sync())).toEqual([['sent', null]]);
    expect(writes()).toEqual([`PUT /v1/vaults/vault-1/items/${item.id}`]);
    expect(item.fields[0]!.value).toBe(K2);
    passes(HOUR); fake.edit(item, { value: K3 }); server.changed(item.id);
    expect(of(await sync())).toEqual([['changed', null]]);
    expect(await key()).toBe(K3);
    expect(fake.calls).toEqual([]);
  });

  test('changed there in the meantime: nothing is overwritten, and the owner is asked', async () => {
    const item = await sent();
    await set(K2);
    server.writes = () => { fake.edit(item, { value: K3 }); server.writes = null; return Response.json({ status: 400, message: 'Network: (DB: (409) (Conflict), Internal server conflict.)' }, { status: 400 }); };
    passes(MINUTE);
    expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
    expect([item.fields[0]!.value, await key()]).toEqual([K3, K2]);
  });

  test('a new item whose answer got lost is found again and never made twice, also while the server doesn\'t list it yet', async () => {
    fake.add('Other', 'gbrain/weather', K3); await start(); await set(K1); passes(HOUR);
    server.swallows = true;
    expect(of((await run(['send', ID, '--json'])).json)).toEqual([['waiting', 'not_sent']]);
    server.swallows = false;
    const made = fake.items.find(item => item.tags.includes('gbrain/openai'))!;
    server.hides.add(made.id); passes(MINUTE);
    expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    server.hides.clear(); passes(MINUTE);
    expect(of(await sync())).toEqual([['unchanged', null]]);
    expect(fake.items.filter(item => item.tags.includes('gbrain/openai'))).toHaveLength(1);
  });

  test('a change whose answer got lost is recognized as its own', async () => {
    const item = await sent();
    await set(K2); server.swallows = true;
    expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    server.swallows = false; passes(HOUR);
    expect(of(await sync())).toEqual([['unchanged', null]]);
    expect([item.fields[0]!.value, await key()]).toEqual([K2, K2]);
  });

  test('just made and not listed yet: the key stays in use and no second item is made', async () => {
    fake.add('Other', 'gbrain/weather', K3); await start(); await set(K1); passes(HOUR); await run(['send', ID, '--json']);
    const made = fake.items.find(item => item.tags.includes('gbrain/openai'))!;
    server.hides.add(made.id); passes(MINUTE);
    expect(of(await sync())).toEqual([['waiting', 'not_listed']]);
    server.hides.clear();
    expect(of(await sync())).toEqual([['unchanged', null]]);
    expect([await key(), fake.items.length]).toEqual([K1, 2]);
  });

  test('a picked key removed here leaves its item, says so once, and doesn\'t come back', async () => {
    const item = await sent();
    await vault.delete(ID);
    expect(of((await run(['preview', '--json'])).json)).toEqual([['conflict', 'stays_there']]);
    expect(of(await sync())).toEqual([['conflict', 'stays_there']]);
    for (let i = 0; i < 3; i++) { passes(HOUR); expect(of(await sync())).toEqual([['conflict', 'removed_here']]); }
    expect([writes(), fake.items.includes(item), await key(), (await status()).send.keys]).toEqual([[], true, null, []]);
  });

  test('a token that may only read says so, and every key stays', async () => {
    fake.add('Other', 'gbrain/weather', K3); await start(); await set(K1); server.writes = 403;
    expect(of((await run(['send', ID, '--json'])).json)).toEqual([['skipped', 'read_only']]);
    expect(await key()).toBe(K1);
  });

  test('1Password\'s own tokens are keys in neither direction', async () => {
    fake.add('Connect', 'gbrain/openai', accessToken('another')); fake.add('Service', 'gbrain/exa', TOKEN); fake.add('A JWT', 'gbrain/weather', `${Buffer.from('{"alg":"a"}').toString('base64url')}.${Buffer.from('{"sub":"me"}').toString('base64url')}.sig`);
    const done = await start();
    expect([of(done), of(done, 'exa:default'), of(done, 'weather:default')]).toEqual([[['skipped', 'service_account_token']], [['skipped', 'service_account_token']], [['new', null]]]);
    await set(ACCESS_TOKEN, 'github:default');
    expect((await run(['send', '--json'])).json.keys.map((k: { id: string }) => k.id)).not.toContain('github:default');
    expect((await run(['send', 'github:default', '--json'])).out).toContain('creds_input_invalid');
  });
});

test('the note of the last sync has no token and no key in it', async () => {
  await sent();
  const state = JSON.stringify(readSyncState(vault.path));
  for (const secret of [ACCESS_TOKEN, K1, K3]) expect(state).not.toContain(secret);
  expect(existsSync(vault.path)).toBe(true);
});
