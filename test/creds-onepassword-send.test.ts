/**
 * Saved keys to a 1Password vault (src/core/creds/onepassword.ts): only what the owner picked, never twice, never over a
 * change somebody made there. Made-up keys and a vault in memory; no provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealRaw } from '../src/core/custody/envelope.ts';
import { newRecoveryKey } from '../src/core/custody/keys.ts';
import * as op from '../src/core/creds/onepassword.ts';
import { onePasswordWriteFailure, overLibrary, WriteRefused } from '../src/core/creds/onepassword-client.ts';
import { statePath } from '../src/core/creds/onepassword-state.ts';
import type { KeyCheck } from '../src/core/creds/key-check.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', K3 = 'fake-key-three-3333333';
const HOUR = 3_600_000, ID = 'openai:default';
let home: string, fake: FakeOnePassword, vault: FileVaultBackend, answers: Record<string, KeyCheck>, deps: op.OnePasswordDeps, said: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-send-'));
  fake = new FakeOnePassword(); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); answers = {}; said = '';
  deps = { vault, connect: fake.connect, now: () => fake.now, env: {}, check: async (_provider, key) => answers[key] ?? 'accepted' };
  fake.add('Other', 'gbrain/weather', K3);
  await op.connect(deps, TOKEN); await sync(); passes(HOUR);
});
afterEach(() => {
  for (const text of [said, existsSync(statePath(vault.path)) ? readFileSync(statePath(vault.path), 'utf8') : '']) for (const secret of [TOKEN, K1, K2, K3]) expect(text).not.toContain(secret);
  rmSync(home, { recursive: true, force: true });
});

const noted = <T>(value: T): T => { said += JSON.stringify(value); return value; };
const passes = (ms: number) => { fake.now += ms; };
const failure = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); } catch (error) { said += `${String(error)} ${(error as Error).stack} ${JSON.stringify(error)}`; return (error as { code: string }).code; } return 'no error'; };
const sync = async (options?: op.SyncOptions) => noted(await op.sync(deps, options))!;
const status = async () => noted(await withEnv({ GBRAIN_HOME: home, HOME: home }, () => op.status(deps)));
const pick = (...ids: string[]) => op.pick(deps, ids, true);
const key = async (id = ID) => (await vault.get(id))?.secret.token ?? null;
const there = (id = ID) => fake.items.filter(item => item.tags.some(tag => tag === `gbrain/${id.replace(':default', '').replace(':', '/')}`));
const of = (rows: op.OnePasswordRow[], id = ID) => rows.filter(row => row.id === id).map(row => [row.state, row.reason]);
const writes = () => fake.calls.filter(call => /^(create|change|archive) /.test(call));
/** As `gbrain creds set` saves one. */
const set = (token: string, id = ID, more: Partial<CredentialEntry> = {}): Promise<unknown> => vault.upsertGrant({ keepSwitchedOff: true, entry: { id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: id.split(':')[1]!, connected_at: '2027-01-01T00:00:00.000Z', ...(id === ID ? { use_allowed_at: '2027-01-01T00:00:00.000Z' } : {}) }, ...more } });
/** A key that was set here, picked and sent, an hour ago. */
const sent = async () => { await set(K1); await pick(ID); await sync(); passes(HOUR); await sync(); passes(HOUR); fake.calls = []; return there()[0]!; };

describe('what goes', () => {
  test('nothing, until the owner picks it by name; the list reads no secret', async () => {
    await set(K1); await set(K2, 'exa:work');
    fake.calls = [];
    const list = noted(await op.sendList(deps));
    expect(list.keys).toEqual([
      { id: 'exa:work', title: 'Exa (work)', picked: false, in_1password: false }, { id: ID, title: 'OpenAI', picked: false, in_1password: false }, { id: 'weather:default', title: 'Other', picked: false, in_1password: true },
    ]);
    expect(fake.calls).toEqual(['sign in', 'vaults', 'items']);
    await sync(); passes(HOUR); await sync();
    expect(writes()).toEqual([]);
    expect((await status()).send).toEqual({ keys: [], can_write: null, message: null });
  });
  test('the picked key only, once, with the tag that gives its name back', async () => {
    await set(K1); await set(K2, 'exa:work'); await set(K2, 'opnai:default', { kind: 'bearer' });
    await pick(ID, 'opnai:default');
    expect(noted(await op.preview(deps)).items.filter(row => row.state === 'sent').map(row => row.id)).toEqual([ID, 'opnai:default'].sort());
    expect(writes()).toEqual([]);
    const rows = await sync();
    expect(of(rows)).toEqual([['sent', null]]);
    expect(there().map(item => [item.title, item.category, item.fields])).toEqual([['OpenAI', 'ApiCredentials', [{ id: 'credential', value: K1 }]]]);
    expect(fake.items.find(item => item.title === 'opnai')!.tags).toEqual(['gbrain/opnai/default']);
    expect(there('exa:work')).toEqual([]);

    const before = await vault.get(ID);
    for (let i = 0; i < 3; i++) { passes(HOUR); expect(of(await sync())).toEqual([['unchanged', null]]); }
    expect(writes()).toHaveLength(2); // it never comes back as something new, and never goes again
    expect(await vault.get(ID)).toEqual(before);
    expect((await status()).send).toMatchObject({ keys: [ID, 'opnai:default'], can_write: true });
  });
  test('a bearer token stays one when its item has no type', async () => {
    await set(K1, 'service-x:default', { kind: 'bearer' }); await pick('service-x:default');
    for (let i = 0; i < 3; i++) { await sync(); passes(HOUR); }
    expect(await vault.get('service-x:default')).toMatchObject({ kind: 'bearer', secret: { token: K1 } });
  });
  test('never: a service account token, a sign-in, a key that runs out, and what GBrain keeps for itself', async () => {
    await set(`ops_${'anotherServiceAccount'.repeat(2)}`, 'other:default'); await set(K1, 'short:default', { secret: { token: K1, expiry: '2027-01-03T00:00:00.000Z' } });
    await set(K1, 'aside:payments'); await vault.put({ id: 'google:alice@example.com', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { refresh_token: K2 }, meta: { connected_at: '2027-01-01T00:00:00.000Z' } });
    await vault.put({ id: 'site:default', provider: 'site', kind: 'bearer', client_ref: 'byo', secret: { token: K1 }, meta: { connected_at: '2027-01-01T00:00:00.000Z', service_login: {} as never } });
    expect((await op.sendList(deps)).keys.map(k => k.id)).toEqual(['weather:default']);
    for (const id of ['other:default', 'short:default', 'aside:payments', 'google:alice@example.com', 'site:default', op.CONNECTION_ID, 'nothing:here', '__proto__']) expect(await failure(() => pick(id))).toBe('creds_input_invalid');
    expect((await status()).send.keys).toEqual([]);
  });
  test('never: a website login or a token GBrain made, also when it was picked before it was marked as one', async () => {
    await set(K1, 'login-example:default'); await set(K1, 'github-site:default', { meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z', saved_as: 'login' } });
    await set(K2, 'helper:default', { meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z', saved_as: 'gbrain' } });
    expect((await op.sendList(deps)).keys.map(k => k.id)).toEqual(['weather:default']);
    for (const id of ['login-example:default', 'github-site:default', 'helper:default']) expect(await failure(() => pick(id))).toBe('creds_input_invalid');
    await set(K1); await pick(ID);
    await set(K2, ID, { meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z', saved_as: 'login' } });
    expect(of(await sync())).toEqual([['skipped', 'never_sent']]);
    expect(writes()).toEqual([]);
  });
  test('never: an entry that holds more than a key, such as a whole sign-in or a token that is renewed', async () => {
    for (const [id, more] of [['chat:default', { sign_in: { session: 'made-up session' } }], ['mail:default', { refresh_token: 'made-up refresh' }], ['news:default', { expiry: '2027-02-01T00:00:00.000Z' }]] as const) {
      await vault.put({ id, provider: id.split(':')[0]!, kind: 'bearer', client_ref: 'byo', secret: { token: K2, ...more }, meta: { account: 'default', mutating: false, offline_capable: false, connected_at: '2027-01-01T00:00:00.000Z' } } as never);
    }
    expect(noted(await op.sendList(deps)).keys.map(k => k.id)).toEqual(['weather:default']);
    for (const id of ['chat:default', 'mail:default', 'news:default']) expect(await failure(() => pick(id))).toBe('creds_input_invalid');
    expect(writes()).toEqual([]);
  });
  test('an item with only a tag of the owner\'s own is never written to, also when it has the same name', async () => {
    const copied = fake.add('OpenAI', ['server-copy'], K2); await set(K1); await pick(ID);
    expect(of(await sync())).toEqual([['sent', null]]);
    passes(HOUR); await set(K3); expect(of(await sync())).toEqual([['sent', null]]);
    expect(copied).toMatchObject({ tags: ['server-copy'], fields: [{ value: K2 }] });
    expect(fake.items.filter(item => item.tags.includes('gbrain/openai'))).toHaveLength(1);
  });
  test('never: the recovery key of the encrypted credentials, or a backup of them', async () => {
    const { identity, recipient } = await newRecoveryKey(), backup = (await sealRaw(Buffer.from('made-up content'), [recipient])).toString('base64');
    await set(identity, 'safe:default'); await set(backup, 'safe:work');
    const list = noted(await op.sendList(deps));
    expect(list.keys.map(k => k.id)).toEqual(['weather:default']);
    for (const id of ['safe:default', 'safe:work']) expect(await failure(() => pick(id))).toBe('creds_input_invalid');
    await set(K1); await pick(ID); await set(identity);
    expect(of(await sync())).toEqual([['skipped', 'never_sent']]);
    await set(K1); await sync(); expect(writes()).toHaveLength(1); passes(HOUR);
    await set(backup); expect(of(await sync())).toEqual([['skipped', 'never_sent']]);
    expect(writes()).toHaveLength(1);
    expect(JSON.stringify([fake.items, said, readFileSync(statePath(vault.path), 'utf8')])).not.toContain(identity.slice(20));
  });
  test('a picked key that becomes a service account token stays here', async () => {
    const item = await sent(), secret = `ops_${'anotherServiceAccount'.repeat(2)}`;
    await set(secret);
    expect(of(await sync())).toEqual([['skipped', 'never_sent']]);
    expect([writes(), item.fields[0]!.value]).toEqual([[], K1]);
  });
  test('an item with its tag and the same key is taken as its item; with another key the owner is asked', async () => {
    await set(K1); await set(K2, 'exa:default');
    const same = fake.add('My OpenAI', 'gbrain/openai', K1), other = fake.add('My Exa', 'gbrain/exa', K3);
    await pick(ID, 'exa:default');
    expect(noted(await op.preview(deps)).items.filter(row => row.reason === 'to_compare')).toHaveLength(2);
    const rows = await sync();
    expect([of(rows), of(rows, 'exa:default')]).toEqual([[['unchanged', null]], [['conflict', 'differ']]]);
    expect(writes()).toEqual([]);
    expect([await key('exa:default'), other.fields[0]!.value]).toEqual([K2, K3]);
    expect((await vault.get(ID))!.meta.onepassword).toEqual({ vault_id: 'vault-1', item_id: same.id });
  });
  test('stopping it leaves both sides as they are', async () => {
    const item = await sent();
    await op.pick(deps, [ID], false);
    await set(K2);
    expect(of(await sync())).toEqual([['conflict', 'set_by_hand']]);
    expect([await key(), item.fields[0]!.value, writes()]).toEqual([K2, K1, []]);
  });
  test.each([['stopped', () => op.pick(deps, [ID], false)], ['disconnected and connected again', async () => { await op.disconnect(deps); await op.connect(deps, TOKEN); }]] as const)('once %s, the owner\'s own key no longer follows its item', async (_how, end) => {
    const item = await sent(), before = (await vault.get(ID))!.meta;
    await end();
    const { onepassword: _mark, grant_generation: _before, ...kept } = before, { grant_generation: _now, ...meta } = (await vault.get(ID))!.meta;
    expect(meta).toEqual(kept);
    passes(HOUR); expect(of(await sync())).toEqual([['conflict', 'set_by_hand']]);
    fake.edit(item, { value: K3 }); passes(HOUR); await sync();
    expect(await key()).toBe(K1);
    fake.drop(item); passes(HOUR); await sync();
    expect([await key(), (await status()).withdrawn, writes()]).toEqual([K1, [], []]);
  });
  test('a key that came from 1Password goes on following its item when its sending is stopped', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1);
    await sync(); await pick(ID); passes(HOUR); await sync();
    await op.pick(deps, [ID], false);
    fake.edit(item, { value: K3 }); passes(HOUR);
    expect(of(await sync())).toEqual([['changed', null]]);
    expect(await key()).toBe(K3);
  });
  test('stopped in the moment its item is made, the owner\'s own key gets no mark', async () => {
    await set(K1); await pick(ID);
    deps.connect = async token => { const client = await fake.connect(token); return { ...client, create: async (...args) => { const made = await client.create(...args); await op.pick(deps, [ID], false); return made; } }; };
    await sync(); deps.connect = fake.connect;
    expect((await vault.get(ID))!.meta.onepassword).toBeUndefined();
    fake.drop(there()[0]!); passes(HOUR); await sync();
    expect(await key()).toBe(K1);
  });
  test('an item that can\'t hold a key doesn\'t count as the one that is there', async () => {
    await set(K1); fake.add('OpenAI login', 'gbrain/openai', K2, 'Login');
    expect((await op.sendList(deps)).keys.find(k => k.id === ID)).toMatchObject({ in_1password: false });
    await pick(ID);
    expect(of(await sync()).map(([state]) => state).sort()).toEqual(['sent', 'skipped']);
  });
  test('stopping it while a sync runs: what hasn\'t gone yet doesn\'t go, and the pick stays taken back', async () => {
    await set(K1); await set(K2, 'exa:default'); await pick('exa:default', ID);
    deps.connect = async token => {
      const client = await fake.connect(token);
      return { ...client, create: async (vaultId, item) => { await op.pick(deps, ['exa:default', ID], false); await set('fake-key-private-44444', item.key === K1 ? 'exa:default' : ID); return client.create(vaultId, item); } };
    };
    await sync();
    expect(writes()).toHaveLength(1);
    expect(JSON.stringify(fake.items)).not.toContain('fake-key-private-44444');
    deps.connect = fake.connect; passes(HOUR); await sync();
    expect(writes()).toHaveLength(1);
    expect((await status()).send.keys).toEqual([]);
  });
  test('the first sync comes before the first pick', async () => {
    await op.disconnect(deps); await op.connect(deps, TOKEN); await set(K1);
    expect(await failure(() => pick(ID))).toBe('creds_input_invalid');
  });
});

describe('whose key it is when its sending is stopped goes by the key that is here now', () => {
  const stopped = async () => { await op.pick(deps, [ID], false); passes(HOUR); };
  test('it came from 1Password, was picked, and was then set here: the owner\'s own, whatever happens to its item', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1); await sync(); passes(HOUR); await pick(ID);
    await set(K2); expect(of(await sync())).toEqual([['sent', null]]);
    await stopped(); fake.drop(item); await sync(); passes(HOUR); await sync();
    expect(await key()).toBe(K2);
  });
  test.each(['there only', 'on both sides, and 1Password was named'])('it was set here, sent, and then changed %s: it follows its item', async where => {
    const item = await sent(); fake.edit(item, { value: K3 });
    if (where === 'there only') await sync(); else { await set(K2); await sync(); await sync({ keep: { id: ID, from: '1password' } }); }
    expect(await key()).toBe(K3);
    await stopped(); fake.edit(item, { value: K1 }); passes(HOUR);
    expect(of(await sync())).toEqual([['changed', null]]);
    expect(await key()).toBe(K1);
  });
});

test.each(['rate limit exceeded', 'no answer in 30 seconds'])('%s when the picked keys are to be compared: what came in counts and is shown, and the picked one waits', async problem => {
  await set(K1, 'exa:default'); await pick('exa:default'); fake.add('OpenAI', 'gbrain/openai', K1); await sync(); passes(HOUR);
  await set(K2, 'exa:default'); fake.edit(there('exa:default')[0]!, { value: K3 }); await sync(); passes(HOUR);
  fake.drop(there()[0]!); fake.add('Gemini', 'gbrain/gemini', K2);
  const connect = fake.connect; let asked = 0;
  deps.connect = async token => { const client = await connect(token); return { ...client, fields: async (...of) => { if (++asked === 2) throw new Error(problem); return client.fields(...of); } }; };
  const rows = await sync();
  expect([of(rows), of(rows, 'gemini:default'), of(rows, 'exa:default')]).toEqual([[['removed', 'item_gone']], [['new', null]], [['waiting', 'not_given']]]);
  expect((await status()).last_error ?? null).toBeNull();
  expect(writes().slice(1)).toEqual([]);
  deps.connect = connect; passes(HOUR); expect(of(await sync(), 'exa:default')).toEqual([['conflict', 'differ']]);
});

describe('the side the owner names', () => {
  const keeps = (from: 'gbrain' | '1password') => sync({ keep: { id: ID, from } });
  test('counts when only GBrain\'s key changed', async () => {
    const item = await sent(); await set(K2);
    expect(of(await keeps('1password'))).toEqual([['changed', null]]);
    expect([await key(), item.fields[0]!.value, writes()]).toEqual([K1, K1, []]);
    expect(Object.values(await vault.all()).find(entry => entry.meta.onepassword_removed)).toMatchObject({ secret: { token: K2 } });
  });
  test('counts when only 1Password\'s key changed', async () => {
    const item = await sent(); fake.edit(item, { value: K3 });
    expect(of(await keeps('gbrain'))).toEqual([['sent', null]]);
    expect([await key(), item.fields[0]!.value]).toEqual([K1, K1]);
    passes(HOUR); expect(of(await sync())).toEqual([['unchanged', null]]);
  });
  test('counts when the key was removed in GBrain, also when its item changed meanwhile', async () => {
    await sent(); await vault.delete(ID);
    expect(of(await keeps('1password'))).toEqual([['new', null]]);
    expect([await key(), there().length, writes(), (await status()).send.keys]).toEqual([K1, 1, [], [ID]]);
    passes(HOUR); await vault.delete(ID); fake.edit(there()[0]!, { value: K3 }); passes(HOUR);
    expect(of(await keeps('gbrain'))).toEqual([['archived', null]]);
    expect([await key(), there().length, fake.archived.length]).toEqual([null, 0, 1]);
  });
  test('a removal that doesn\'t get through is tried again by itself, unless the item changed meanwhile', async () => {
    await sent(); await vault.delete(ID); fake.writeFails = new Error('rate limit exceeded');
    expect(of(await keeps('gbrain'))).toEqual([['waiting', 'not_sent']]);
    fake.writeFails = null; passes(HOUR);
    expect(of(await sync())).toEqual([['archived', null]]);
  });
  test('a removal over a change there that doesn\'t get through is asked again, and a key set here meanwhile isn\'t written over that change', async () => {
    const item = await sent(); await vault.delete(ID); fake.edit(item, { value: K3 }); passes(HOUR); fake.writeFails = new Error('rate limit exceeded');
    expect(of(await keeps('gbrain'))).toEqual([['conflict', 'keep_again']]);
    fake.writeFails = null; await set(K2); passes(HOUR); fake.calls = [];
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
    expect([await key(), item.fields[0]!.value, writes()]).toEqual([K2, K3, []]);
  });
  test.each(['gbrain', '1password'] as const)('%s: a key set here while the choice is carried out is another one, and the owner is asked', async from => {
    for (const before of [K2, null]) {
      const item = await sent(); if (before) await set(before); else await vault.delete(ID);
      fake.edit(item, { value: K3 }); passes(HOUR); fake.calls = [];
      const change = vault.changeEntries.bind(vault); let meanwhile = true;
      vault.changeEntries = (async (run: never) => { if (meanwhile) { meanwhile = false; await set('fake-key-four-44444444'); } return change(run); }) as typeof vault.changeEntries;
      expect(of(await keeps(from))).toEqual([['conflict', 'differ']]);
      vault.changeEntries = change;
      expect([await key(), item.fields[0]!.value, writes()]).toEqual(['fake-key-four-44444444', K3, []]);
      await op.pick(deps, [ID], false); await vault.delete(ID); fake.drop(item); passes(HOUR); await sync();
    }
  });
  test('connected to another vault while the choice is carried out: no key of the first vault comes in, and nothing is written', async () => {
    fake.vaults.push({ id: 'vault-2', name: 'Second', items: [] });
    const item = await sent(); await set(K2); fake.edit(item, { value: K3 }); fake.calls = [];
    const change = vault.changeEntries.bind(vault); let meanwhile = true;
    vault.changeEntries = (async (run: never) => { if (meanwhile) { meanwhile = false; await op.disconnect(deps); await op.connect(deps, TOKEN, 'vault-2'); } return change(run); }) as typeof vault.changeEntries;
    expect(await failure(() => keeps('1password'))).toBe('vault_generation_changed');
    expect([await key(), item.fields[0]!.value, writes()]).toEqual([K2, K3, []]);
  });
  test('a choice that doesn\'t get through isn\'t promised for later, and nothing is overwritten', async () => {
    const item = await sent(); await set(K2); passes(1000); fake.edit(item, { value: K3 }); passes(HOUR);
    fake.writeFails = new Error('rate limit exceeded');
    expect(of(await keeps('gbrain'))).toEqual([['conflict', 'keep_again']]);
    fake.writeFails = null; passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
    answers[K3] = 'unreachable';
    expect(of(await keeps('1password'))).toEqual([['conflict', 'keep_again']]);
    expect([await key(), item.fields[0]!.value]).toEqual([K2, K3]);
    expect(of(await keeps('gbrain'))).toEqual([['sent', null]]);
  });
  test('can be named after the vault was emptied, and the hourly sync goes on; an empty list nobody confirmed is still refused', async () => {
    const item = await sent(); await set(K2); fake.items.splice(0);
    expect(await failure(() => sync())).toBe('onepassword_vault_empty');
    expect(of(await sync({ vaultIsEmpty: true }))).toEqual([['conflict', 'gone_there']]);
    passes(HOUR); expect(of(await sync())).toEqual([['conflict', 'gone_there']]);
    expect(of(await keeps('gbrain'))).toEqual([['sent', null]]);
    expect([there()[0]!.fields[0]!.value, there()[0]!.id === item.id]).toEqual([K2, false]);
    passes(HOUR); await sync(); passes(HOUR); fake.items.splice(0);
    expect(await failure(() => sync())).toBe('onepassword_vault_empty');
    expect(await key()).toBe(K2);
  });
});

test('a restored key is the owner\'s own: it isn\'t written over the one that counted', async () => {
  const item = await sent(); await set(K2);
  await sync({ keep: { id: ID, from: '1password' } });
  await vault.delete(ID); await op.restore(deps, ID);
  passes(HOUR); fake.calls = [];
  expect(of(await sync())).toEqual([['conflict', 'set_by_hand']]);
  expect([await key(), item.fields[0]!.value, writes(), (await status()).send.keys]).toEqual([K2, K1, [], []]);
});

test('a key removed here while two items have its tag stays out when one tag goes', async () => {
  const item = await sent(), other = fake.add('Second', 'gbrain/openai', K3);
  await op.pick(deps, [ID], false); await vault.delete(ID); passes(HOUR); await sync();
  fake.drop(other); passes(HOUR);
  expect(of(await sync())).toEqual([['conflict', 'removed_here']]);
  expect([await key(), item.fields[0]!.value]).toEqual([null, K1]);
});

test('a key removed here while two items have its tag: neither is archived, until one tag goes', async () => {
  const item = await sent(), other = fake.add('Second', 'gbrain/openai', K3);
  await vault.delete(ID); passes(HOUR);
  for (const options of [{}, { keep: { id: ID, from: 'gbrain' as const } }]) expect(of(await sync(options))).toEqual([['conflict', 'two_items'], ['conflict', 'two_items']]);
  expect([await key(), there().length, writes()]).toEqual([null, 2, []]);
  fake.drop(other); passes(HOUR);
  expect(of(await sync())).toEqual([['archived', null]]);
  expect([await key(), fake.archived]).toEqual([null, [item]]);
});

describe('a change', () => {
  test('here: it goes into the same item and leaves the rest of it alone', async () => {
    const item = await sent();
    item.fields.push({ id: 'username', value: 'alice-example' });
    await set(K2);
    expect(noted(await op.preview(deps)).items.find(row => row.id === ID)).toMatchObject({ state: 'sent' });
    expect(of(await sync())).toEqual([['sent', null]]);
    expect(item.fields).toEqual([{ id: 'credential', value: K2 }, { id: 'username', value: 'alice-example' }]);
    expect(writes()).toEqual([`change ${item.id}`]);
    passes(HOUR); expect(of(await sync())).toEqual([['unchanged', null]]);
    expect(writes()).toHaveLength(1);
  });
  test('there: it comes in as always, and nothing goes back', async () => {
    const item = await sent();
    fake.edit(item, { value: K2 });
    expect(of(await sync())).toEqual([['changed', null]]);
    passes(HOUR); await sync();
    expect([await key(), writes()]).toEqual([K2, []]);
  });
  test('a key that came from 1Password goes back too, once it is picked', async () => {
    await pick('weather:default'); await set(K1, 'weather:default');
    expect(of(await sync(), 'weather:default')).toEqual([['sent', null]]);
    expect(fake.items[0]!.fields[0]!.value).toBe(K1);
  });
  test('on both sides: both stay, sync after sync, and the conflict names no value', async () => {
    const item = await sent();
    await set(K2); fake.edit(item, { value: K3 });
    for (let i = 0; i < 3; i++) {
      const rows = await sync();
      expect(of(rows)).toEqual([['conflict', 'differ']]);
      expect(rows.find(row => row.id === ID)!.message).toContain(`gbrain creds 1password keep ${ID} --from gbrain`);
      expect([await key(), item.fields[0]!.value, writes()]).toEqual([K2, K3, []]);
      passes(HOUR);
    }
    expect(await failure(() => sync({ keep: { id: 'weather:default', from: 'gbrain' } }))).toBe('creds_input_invalid');
    expect(of(await sync({ keep: { id: ID, from: 'gbrain' } }))).toEqual([['sent', null]]);
    expect([await key(), item.fields[0]!.value]).toEqual([K2, K2]);
    passes(HOUR); expect(of(await sync())).toEqual([['unchanged', null]]);
  });
  test('on both sides, and 1Password counts: a refused key isn\'t taken, a good one is, and the other is kept for 30 days', async () => {
    const item = await sent();
    await vault.upsertGrant({ entry: { ...(await vault.get(ID))!, secret: { token: K2 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z', use_declined_at: '2027-01-01T00:00:00.000Z' } } });
    fake.edit(item, { value: K3 }); answers[K3] = 'refused';
    expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['skipped', 'refused']]);
    expect(await key()).toBe(K2);
    answers[K3] = 'accepted';
    expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['changed', null]]);
    const now = (await vault.get(ID))!;
    expect(now.secret.token).toBe(K3);
    expect([now.meta.use_allowed_at, !!now.meta.use_declined_at]).toEqual([undefined, true]); // switched off stays switched off
    expect(Object.values(await vault.all()).find(entry => entry.meta.onepassword_removed)).toMatchObject({ secret: { token: K2 }, meta: { onepassword_removed: { id: ID, because: 'replaced' } } });
    expect((await status()).withdrawn).toEqual([]);
    expect(writes()).toEqual([]);
  });
  test('1Password counted once, later its tag goes and comes back: the settings are the newest ones, not those of the key that lost', async () => {
    const item = await sent();
    await vault.changeMeta(ID, meta => ({ ...meta, title: 'Old title' })); await set(K2, ID, { meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z', title: 'Old title' } } as never);
    fake.edit(item, { value: K3 }); await sync(); await sync({ keep: { id: ID, from: '1password' } }); passes(HOUR);
    await vault.changeMeta(ID, meta => ({ ...meta, title: 'New title' }));
    fake.edit(item, { tags: [] }); await sync(); passes(HOUR);
    fake.edit(item, { tags: ['gbrain/openai'] }); await sync();
    expect((await vault.get(ID))!).toMatchObject({ secret: { token: K3 }, meta: { title: 'New title' } });
  });
  test('1Password counts, but the key is set here again in that moment: nothing is written, and the owner is asked again', async () => {
    const item = await sent(); await set(K2); fake.edit(item, { value: K3 }); await sync();
    deps.check = async () => { await set('fake-key-four-44444444'); return 'accepted'; };
    expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['waiting', 'to_compare']]);
    passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
    expect([await key(), item.fields[0]!.value]).toEqual(['fake-key-four-44444444', K3]);
    expect(writes()).toEqual([]);
  });
  test('here, while its tag there can\'t be read: nothing is written until the tag is right', async () => {
    const item = await sent();
    await set(K2); fake.edit(item, { tags: ['gbrain/opnai'] });
    const rows = await sync();
    expect(rows.find(row => row.item_id === item.id)).toMatchObject({ state: 'skipped', reason: 'tag_typo' });
    expect([await key(), writes()]).toEqual([K2, []]);
  });
  test('made there between the list and the write: it isn\'t overwritten', async () => {
    const item = await sent(), connect = fake.connect;
    await set(K2);
    deps.connect = async token => { const client = await connect(token); return { ...client, change: async (...args) => { fake.now += 1000; fake.edit(item, { value: K3 }); return client.change(...args); } }; };
    expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    expect(item.fields[0]!.value).toBe(K3);
    deps.connect = connect; passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
  });
  test('made here while the one before it is on its way: that one goes next', async () => {
    const item = await sent(), connect = fake.connect;
    await set(K2);
    deps.connect = async token => { const client = await connect(token); return { ...client, change: async (...args) => { const put = await client.change(...args); await set(K3); return put; } }; };
    await sync(); deps.connect = connect;
    expect([await key(), item.fields[0]!.value]).toEqual([K3, K2]);
    passes(HOUR); expect(of(await sync())).toEqual([['sent', null]]);
    expect([await key(), item.fields[0]!.value]).toEqual([K3, K3]);
  });
});

describe('a removal', () => {
  test('here: the item goes to the archive, not away, and the pick ends', async () => {
    const item = await sent();
    await vault.delete(ID);
    expect(noted(await op.preview(deps)).items.find(row => row.id === ID)).toMatchObject({ state: 'archived' });
    expect(of(await sync())).toEqual([['archived', null]]);
    expect([there(), fake.archived.map(i => i.id)]).toEqual([[], [item.id]]);
    expect((await status()).send.keys).toEqual([]);
    // Taken out of the archive again, it is an item like any other.
    fake.items.push(...fake.archived.splice(0)); passes(HOUR);
    expect(of(await sync())).toEqual([['new', null]]);
    expect(await key()).toBe(K1);
  });
  test('here, of a key that wasn\'t picked: its item stays', async () => {
    await vault.delete('weather:default'); await sync(); passes(HOUR); await sync();
    expect([writes(), fake.items.length]).toEqual([[], 1]);
  });
  test('here, and a change there: the change wins, because nothing is lost by it', async () => {
    const item = await sent();
    await vault.delete(ID); fake.edit(item, { value: K2 });
    expect(of(await sync())).toEqual([['new', null]]);
    expect([await key(), writes()]).toEqual([K2, []]);
  });
  test('here, and a change there that its provider refuses: the item is not archived', async () => {
    const item = await sent();
    await vault.delete(ID); fake.edit(item, { value: K2 }); answers[K2] = 'refused';
    for (let i = 0; i < 3; i++) { expect(of(await sync())).toEqual([['skipped', 'refused']]); passes(HOUR); }
    expect([writes(), fake.items.includes(item)]).toEqual([[], true]);
  });
  test('there: out of use here as always, the pick ends, and bringing it back here sends nothing', async () => {
    const item = await sent();
    fake.drop(item);
    expect(of(await sync())).toEqual([['removed', 'item_gone']]);
    expect((await status()).send.keys).toEqual([]);
    await op.restore(deps, ID); passes(HOUR); await sync();
    expect([await key(), writes()]).toEqual([K1, []]);
  });
  test.each([['deleted', (item: never) => fake.drop(item)], ['untagged', (item: never) => fake.edit(item, { tags: [] })]] as const)('%s there, and a change here: the owner is asked', async (_what, leave) => {
    const item = await sent();
    await set(K2); leave(item as never);
    for (let i = 0; i < 2; i++) { expect(of(await sync())).toEqual([['conflict', 'gone_there']]); expect([await key(), writes()]).toEqual([K2, []]); passes(HOUR); }
    expect(of(await sync({ keep: { id: ID, from: 'gbrain' } }))).toEqual([['sent', null]]);
    expect(there().map(i => i.fields[0]!.value)).toEqual([K2]);
    // The same again, and the owner says that it's gone.
    passes(HOUR); await sync(); await set(K3); leave(there()[0]! as never);
    expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['removed', 'item_gone']]);
    expect(await key()).toBeNull();
    expect((await status()).withdrawn.map(gone => gone.id)).toEqual([ID]);
    await op.restore(deps, ID);
    expect(await key()).toBe(K3);
  });
});

describe('when something is in the way', () => {
  test.each([
    ['no network', () => { fake.fails = new Error('error sending request for url'); }, 'onepassword_unreachable'],
    ['a limit', () => { fake.fails = new Error('rate limit exceeded'); }, 'onepassword_rate_limited'],
    ['a revoked token', () => { fake.fails = new Error('authentication error: you are not authenticated'); }, 'onepassword_token_invalid'],
    ['a lost vault', () => { fake.vaults = [{ id: 'vault-2', name: 'Else', items: [] }]; }, 'onepassword_vault_missing'],
    ['an empty answer', () => { fake.items.splice(0); }, 'onepassword_vault_empty'],
  ])('%s is never taken as a removal or a reason to write', async (_what, breaks, code) => {
    await sent(); await vault.delete('weather:default'); await set(K2);
    breaks();
    expect(await failure(() => sync())).toBe(code);
    expect([await key(), writes()]).toEqual([K2, []]);
  });
  test('a token that may only read: keys still come in, and it says what the other direction needs', async () => {
    await set(K1); await set(K2, 'exa:default'); await pick(ID, 'exa:default');
    fake.writeFails = new Error('you don\'t have the right permissions to execute this request');
    fake.edit(fake.items[0]!, { value: K2 }); fake.calls = [];
    const rows = await sync();
    expect(of(rows, 'weather:default')).toEqual([['changed', null]]);
    expect([of(rows), of(rows, 'exa:default')]).toEqual([[['skipped', 'read_only']], [['skipped', 'read_only']]]);
    expect(writes()).toHaveLength(1); // one refusal is enough to know
    expect((await status()).send).toMatchObject({ can_write: false, message: expect.stringContaining('Read & write') });
    await op.connect(deps, TOKEN); fake.writeFails = null;
    expect((await status()).send.can_write).toBeNull();
    expect(of(await sync())).toEqual([['sent', null]]);
    expect((await status()).send.can_write).toBe(true);
  });
  test('a limit in the middle: the rest waits for the next sync, and nothing goes twice', async () => {
    await set(K1); await set(K2, 'exa:default'); await pick(ID, 'exa:default');
    fake.writeFails = new Error('rate limit exceeded');
    const rows = await sync();
    expect([of(rows), of(rows, 'exa:default')]).toEqual([[['waiting', 'not_sent']], [['waiting', 'not_sent']]]);
    expect(writes()).toHaveLength(1);
    fake.writeFails = null; passes(HOUR); await sync(); passes(HOUR); await sync();
    expect([there().length, there('exa:default').length]).toEqual([1, 1]);
  });
  test('GBrain ends between the write and its own note: the item is found again, not made again', async () => {
    await set(K1); await pick(ID);
    const change = vault.changeEntries.bind(vault); let saves = 0;
    vault.changeEntries = (async (run: never) => { if (++saves === 3) throw new Error('killed'); return change(run); }) as typeof vault.changeEntries;
    await expect(sync()).rejects.toThrow('killed');
    expect(there()).toHaveLength(1);
    vault.changeEntries = change; passes(HOUR);
    expect(of(await sync())).toEqual([['unchanged', null]]);
    expect(there()).toHaveLength(1);

    await set(K2); saves = 0; passes(HOUR);
    vault.changeEntries = (async (run: never) => { if (++saves === 3) throw new Error('killed'); return change(run); }) as typeof vault.changeEntries;
    await expect(sync()).rejects.toThrow('killed');
    vault.changeEntries = change; passes(HOUR);
    expect(of(await sync())).toEqual([['unchanged', null]]);
    expect([await key(), there()[0]!.fields[0]!.value]).toEqual([K2, K2]);
  });
  describe.each(['its answer is lost', 'GBrain ends right after it'] as const)('a write gets there, but %s', how => {
    const lost = async (run: () => Promise<unknown>) => {
      const connect = fake.connect, change = vault.changeEntries.bind(vault); let wrote = false;
      const late = async <T>(write: Promise<T>): Promise<T> => { const done = await write; wrote = true; if (how === 'its answer is lost') throw new Error('no answer in 30 seconds'); return done; };
      deps.connect = async token => { const client = await connect(token); return { ...client, create: (v, item) => late(client.create(v, item)), change: (v, item, field, value) => late(client.change(v, item, field, value)) }; };
      vault.changeEntries = (async (act: never) => { if (wrote && how !== 'its answer is lost') throw new Error('killed'); return change(act); }) as typeof vault.changeEntries;
      await run().catch(error => expect(String(error)).toContain('killed'));
      expect(wrote).toBe(true);
      deps.connect = connect; vault.changeEntries = change; passes(HOUR);
    };
    test.each(['new', 'changed'] as const)('a %s key that is then removed here stays away, and its item is archived', async what => {
      if (what === 'changed') { await sent(); await set(K2); } else { await set(K1); await pick(ID); }
      await lost(sync); await vault.delete(ID);
      expect(of(await sync())).toEqual([['archived', null]]);
      expect([await key(), there().length, fake.archived.length]).toEqual([null, 0, 1]);
      passes(HOUR); expect(of(await sync())).toEqual([]);
    });
    test.each(['new', 'changed'] as const)('a %s key that is then removed here, but the item has another one by now: that is the owner\'s, and comes in', async what => {
      if (what === 'changed') { await sent(); await set(K2); } else { await set(K1); await pick(ID); }
      await lost(sync); await vault.delete(ID); fake.edit(there()[0]!, { value: K3 }); passes(HOUR);
      expect(of(await sync())).toEqual([['new', null]]);
      expect([await key(), there().length]).toEqual([K3, 1]);
    });
    test.each([['new', true], ['new', false], ['changed', true], ['changed', false]] as const)('a %s key that is then removed here and no longer sent (removed first: %s) stays away, and its item stays there', async (what, first) => {
      if (what === 'changed') { await sent(); await set(K2); } else { await set(K1); await pick(ID); }
      await lost(sync);
      if (first) await vault.delete(ID);
      await op.pick(deps, [ID], false);
      if (!first) { expect(of(await sync())).toEqual([['conflict', 'set_by_hand']]); passes(HOUR); await vault.delete(ID); }
      for (let i = 0; i < 2; i++) { expect(of(await sync())).toEqual([['conflict', 'removed_here']]); passes(HOUR); }
      expect([await key(), there().length, fake.archived.length]).toEqual([null, 1, 0]);
      fake.edit(there()[0]!, { value: K3 }); passes(HOUR);
      expect(of(await sync())).toEqual([['new', null]]);
    });
    test('a key whose sending is stopped and that is picked again goes on where it was', async () => {
      await set(K1); await pick(ID); await lost(sync); await op.pick(deps, [ID], false); await pick(ID); await vault.delete(ID);
      expect(of(await sync())).toEqual([['archived', null]]);
      expect(await key()).toBeNull();
    });
    test('a key that came from 1Password, was picked and then set here is the owner\'s own once it is no longer sent', async () => {
      const item = fake.add('OpenAI', 'gbrain/openai', K1); await sync(); passes(HOUR); await pick(ID);
      await set(K2); await lost(sync); expect(of(await sync())).toEqual([['unchanged', null]]);
      await op.pick(deps, [ID], false); passes(HOUR); fake.edit(item, { value: K3 });
      expect(of(await sync())).toEqual([['conflict', 'set_by_hand']]);
      passes(HOUR); fake.drop(item); await sync();
      expect(await key()).toBe(K2);
    });
    test('removed here, and then 1Password is named: it comes back', async () => {
      await set(K1); await pick(ID); await lost(sync); await vault.delete(ID);
      expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['new', null]]);
      expect([await key(), there().length]).toEqual([K1, 1]);
    });
    test.each(['in the middle of the next sync', 'before it, and 1Password doesn\'t hand the item over once'])('a new key that is removed here %s stays away', async when => {
      await set(K1); await pick(ID); await lost(sync);
      if (when.startsWith('in')) {
        const change = vault.changeEntries.bind(vault); let meanwhile = true;
        vault.changeEntries = (async (run: never) => { if (meanwhile) { meanwhile = false; await vault.delete(ID); } return change(run); }) as typeof vault.changeEntries;
        await sync(); vault.changeEntries = change;
      } else { await vault.delete(ID); fake.withheld.add(there()[0]!.id); expect(of(await sync())).toEqual([['waiting', 'not_given']]); fake.withheld.clear(); }
      passes(HOUR); expect(of(await sync())).toEqual([['archived', null]]);
      expect([await key(), there().length]).toEqual([null, 0]);
    });
    test.each([true, false])('the item was emptied since, and the owner puts the same key there later (removed here first: %s): that one is his, and comes in', async removed => {
      await sent(); await set(K2); await lost(sync); if (removed) await vault.delete(ID);
      fake.edit(there()[0]!, { value: '' }); passes(HOUR); expect(of(await sync())).toEqual([['skipped', 'value_empty']]);
      if (!removed) await vault.delete(ID);
      fake.edit(there()[0]!, { value: K2 }); passes(HOUR);
      expect(of(await sync())).toEqual([['new', null]]);
      expect([await key(), there().length]).toEqual([K2, 1]);
    });
    test('the owner puts the same key there again after GBrain saw its own: that one is his, and comes in', async () => {
      await set(K1); await pick(ID); await lost(sync); await vault.delete(ID);
      fake.writeFails = new Error('rate limit exceeded'); expect(of(await sync())).toEqual([['waiting', 'not_sent']]); fake.writeFails = null;
      passes(HOUR); fake.edit(there()[0]!, { value: K1 }); passes(HOUR);
      expect(of(await sync())).toEqual([['new', null]]);
      expect([await key(), there().length]).toEqual([K1, 1]);
    });
    test.each([['rate limit exceeded', true], ['rate limit exceeded', false], ['no answer in 30 seconds', true], ['no answer in 30 seconds', false]] as const)('and the next one fails (%s): removed here, it stays away (still picked: %s)', async (failure, picked) => {
      await sent(); await set(K2); await lost(sync); await set(K3);
      fake.writeFails = new Error(failure); expect(of(await sync())).toEqual([['waiting', 'not_sent']]); fake.writeFails = null; passes(HOUR);
      if (!picked) await op.pick(deps, [ID], false);
      await vault.delete(ID);
      expect(of(await sync())).toEqual([picked ? ['archived', null] : ['conflict', 'removed_here']]); passes(HOUR); await sync();
      expect(await key()).toBeNull();
    });
    test('no key is in what is written down about it', async () => {
      await set(K1); await pick(ID); await lost(sync);
      const { meta } = (await vault.get(op.CONNECTION_ID))!;
      expect(meta.onepassword_vault!.sends![ID]!.sending).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(meta)).not.toContain(K1);
      await sync();
      expect((await vault.get(op.CONNECTION_ID))!.meta.onepassword_vault!.sends![ID]!.sending).toBeUndefined();
    });
  });
  test('a key that never got there, and that the owner puts there himself later, is his and comes in', async () => {
    const item = await sent(), connect = fake.connect; await set(K2);
    deps.connect = async token => { const client = await connect(token); return { ...client, change: async (...to) => { fake.edit(item, { value: K3 }); return client.change(...to); } }; };
    passes(1000); expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    deps.connect = connect; passes(HOUR); expect(of(await sync())).toEqual([['conflict', 'differ']]);
    fake.edit(item, { value: K2 }); await vault.delete(ID); passes(HOUR);
    expect(of(await sync())).toEqual([['new', null]]);
    expect([await key(), there().length]).toEqual([K2, 1]);
  });
  test('a slow sync writes nothing late, when another one may have begun', async () => {
    await set(K1); await pick(ID);
    fake.edit(fake.items[0]!, { value: K2 });
    deps.check = async () => { passes(60_000); return 'accepted'; };
    expect(of(await sync())).toEqual([['waiting', 'not_sent']]);
    expect(writes()).toEqual([]);
  });
  test('two items with its tag: nothing is written', async () => {
    await set(K1); await pick(ID);
    fake.add('A', 'gbrain/openai', K2); fake.add('B', 'gbrain/openai', K3);
    expect(of(await sync())).toEqual([['conflict', 'two_items'], ['conflict', 'two_items']]);
    expect(writes()).toEqual([]);
  });
  test('disconnecting forgets the picks and leaves both sides', async () => {
    await sent(); noted(await op.disconnect(deps));
    await op.connect(deps, TOKEN); await sync(); await vault.delete(ID); passes(HOUR); await sync();
    expect([there().length, writes()]).toEqual([1, []]);
  });
  test('a write over 1Password\'s own client changes the one field, of the version it was meant for', async () => {
    const at = new Date('2027-01-02T10:00:00.000Z'), later = new Date('2027-01-02T10:00:01.000Z');
    const item = { id: 'i1', title: 'Key', category: 'Password', vaultId: 'v', version: 7, tags: ['gbrain/openai'], notes: 'mine', sections: [{ id: 's', title: 'More' }], websites: [], files: [], createdAt: at, updatedAt: at, fields: [{ id: 'username', title: 'username', fieldType: 'Text', value: 'alice-example' }, { id: 'password', title: 'password', fieldType: 'Concealed', value: K1 }] };
    const calls: unknown[][] = [];
    const client = overLibrary({ items: {
      get: async () => structuredClone(item), put: async (put: unknown) => { calls.push(['put', put]); return { ...put as object, updatedAt: later }; }, archive: async (...args: unknown[]) => { calls.push(['archive', ...args]); },
      create: async (made: unknown) => { calls.push(['create', made]); return { ...made as object, id: 'i2', updatedAt: later }; },
    } } as never, TOKEN);
    expect(await client.change('v', { id: 'i1', updated_at: at.toISOString() }, 'password', K2)).toEqual({ id: 'i1', updated_at: later.toISOString() });
    expect(calls.splice(0)).toEqual([['put', { ...item, fields: [item.fields[0], { ...item.fields[1], value: K2 }] }]]);
    expect(await client.change('v', { id: 'i1', updated_at: later.toISOString() }, 'password', K2)).toBeNull();
    expect(await client.archive!('v', { id: 'i1', updated_at: later.toISOString() })).toBe(false);
    await expect(client.change('v', { id: 'i1', updated_at: at.toISOString() }, 'credential', K2)).rejects.toBeInstanceOf(WriteRefused);
    expect(calls).toEqual([]);
    expect(await client.archive!('v', { id: 'i1', updated_at: at.toISOString() })).toBe(true);
    expect(await client.create('v', { title: 'OpenAI', tags: ['gbrain/openai'], key: K1 })).toEqual({ id: 'i2', updated_at: later.toISOString() });
    expect(calls).toEqual([['archive', 'v', 'i1'], ['create', { vaultId: 'v', category: 'ApiCredentials', title: 'OpenAI', tags: ['gbrain/openai'], fields: [{ id: 'credential', title: 'credential', fieldType: 'Concealed', value: K1 }] }]]);
  });
  test('what 1Password\'s library says about a write', () => {
    const reason = (text: string) => { const failure = onePasswordWriteFailure(new Error(text), TOKEN); return failure instanceof WriteRefused ? failure.reason : failure.code; };
    expect([
      'not sufficient permissions for the item update operation', '(101) You do not have permission to perform this action', 'incorrect item version', 'race condition when updating items in the same vault', '2. Editing is not supported for unsupported fields,',
      'rate limit exceeded', 'request timeout', 'you are not authenticated',
    ].map(reason)).toEqual(['read_only', 'read_only', 'changed_meanwhile', 'changed_meanwhile', 'cannot_edit', 'onepassword_rate_limited', 'onepassword_unreachable', 'onepassword_token_invalid']);
  });
});
