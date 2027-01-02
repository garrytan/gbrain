/**
 * The 1Password sync and 1Password's limits (src/core/creds/onepassword.ts): what GBrain asks is counted, a big job goes on
 * later, and nothing is lost on the way or when the owner goes over to another vault. Made-up keys and vaults in memory; no
 * provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeyCheck } from '../src/core/creds/key-check.ts';
import * as op from '../src/core/creds/onepassword.ts';
import { askedPath, askedToday, noteAsked, readSyncState, statePath } from '../src/core/creds/onepassword-state.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { FakeOnePassword, TOKEN, type FakeItem } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', K3 = 'fake-key-three-3333333', TOKEN2 = `ops_${'anotherAccountsToken'.repeat(3)}`;
const HOUR = 3_600_000, DAY = 24 * HOUR, ID = 'openai:default', LIMIT = new Error('rate limit exceeded');
let home: string, fake: FakeOnePassword, vault: FileVaultBackend, answers: Record<string, KeyCheck>, checked: string[], deps: op.OnePasswordDeps;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-limit-'));
  fake = new FakeOnePassword(); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); answers = {}; checked = [];
  fake.now = Date.parse('2027-01-02T10:00:00.000Z');
  deps = { vault, connect: fake.connect, now: () => fake.now, env: {}, check: async (_provider, key) => { checked.push(key); return answers[key] ?? 'accepted'; } };
});
afterEach(() => {
  for (const path of [statePath(vault.path), askedPath(vault.path)]) if (existsSync(path)) for (const secret of [TOKEN, TOKEN2, K1, K2, K3, 'bulk-key']) expect(readFileSync(path, 'utf8')).not.toContain(secret);
  rmSync(home, { recursive: true, force: true });
});

const passes = (ms: number) => { fake.now += ms; };
const sync = async (options?: op.SyncOptions) => (await op.sync(deps, options))!;
const hourly = async () => { passes(HOUR); return await op.sync(deps, { scheduled: true }); };
const status = () => withEnv({ GBRAIN_HOME: home, HOME: home }, () => op.status(deps));
const key = async (id = ID) => (await vault.get(id))?.secret.token ?? null;
const of = (rows: op.OnePasswordRow[] | null, id = ID) => (rows ?? []).filter(row => row.id === id).map(row => [row.state, row.reason]);
const opened = (calls = fake.calls) => calls.filter(call => call.startsWith('fields ')).flatMap(call => call.slice(7).split(','));
const writes = () => fake.calls.filter(call => /^(create|change|archive) /.test(call));
const used = () => { const { requests, items } = askedToday(vault.path, fake.now); return requests + items; };
const set = (token: string, id = ID, more: Partial<CredentialEntry> = {}): Promise<unknown> => vault.upsertGrant({ keepSwitchedOff: true, entry: { id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: id.split(':')[1]!, connected_at: '2027-01-01T00:00:00.000Z' }, ...more } });
const start = async () => { await op.connect(deps, TOKEN); const rows = await sync(); passes(HOUR); return rows; };
const many = (count: number, prefix = 'bulk') => Array.from({ length: count }, (_, i) => fake.add(`${prefix} ${i}`, `gbrain/${prefix}-${i}`, `bulk-key-${prefix}-${i}`));
const saved = async (prefix = 'bulk') => Object.values(await vault.all()).filter(entry => entry.id.startsWith(`${prefix}-`) && !entry.meta.onepassword_removed);
const code = async (run: () => Promise<unknown>) => { try { await run(); return null; } catch (error) { return (error as { code?: string }).code ?? String(error); } };

describe('the count', () => {
  test('a quiet day: three calls each hour, no item is opened, and nothing waits', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); many(5); await start(); await sync(); passes(DAY);
    fake.calls = [];
    for (let i = 0; i < 24; i++) expect(of(await hourly())).toEqual([['unchanged', null]]);
    expect(fake.calls).toHaveLength(24 * 3);
    expect((await status()).requests).toMatchObject({ last_24_hours: 72, items_opened: 0, left_in_account: null, paused: false, waiting: 0 });
  });
  test('a day on which many agents read keys asks 1Password nothing, and only the sync can reach its library', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); await start(); fake.calls = [];
    for (let i = 0; i < 300; i++) { expect(await key()).toBe(K1); passes(60_000); }
    expect(fake.calls).toEqual([]);
    // test-reads-source-ok[structural]: a second caller of 1Password's library would spend the daily limit uncounted, and no run of today's code can show a caller added later.
    const uses = (what: RegExp) => readdirSync('src', { recursive: true }).map(String).filter(file => file.endsWith('.ts') && what.test(readFileSync(join('src', file), 'utf8'))).sort();
    expect(uses(/['"]@1password\/sdk['"]/)).toEqual(['core/creds/onepassword-client.ts']);
    expect(uses(/creds\/onepassword-client\.ts['"]|\.\/onepassword-client\.ts['"]/)).toEqual(['core/creds/onepassword-server.ts', 'core/creds/onepassword.ts']);
    expect(uses(/\bconnectServer\b/)).toEqual(['core/creds/onepassword-client.ts', 'core/creds/onepassword-server.ts']);
  });
  test('goes on after a disconnect, leaves out what is older than a day, and is a file only its owner reads', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); await start();
    expect((await status()).requests).toMatchObject({ last_24_hours: 6, items_opened: 1 });
    await op.disconnect(deps);
    expect((await status()).requests).toMatchObject({ last_24_hours: 6, items_opened: 1 });
    expect(statSync(askedPath(vault.path)).mode & 0o777).toBe(0o600);
    passes(DAY);
    expect((await status()).requests).toMatchObject({ last_24_hours: 0, items_opened: 0 });
  });
  test('the status says that it is not what is left in the account', async () => {
    await start();
    expect((await status()).requests.message).toContain('This isn\'t what is left');
  });
  test('the real library: each of its web requests is counted, and none to anyone else', async () => {
    const script = `
      let sent = 0, asked = 0;
      globalThis.fetch = Object.assign(async input => { sent++; const answer = new Response('{}', { status: 401 }); Object.defineProperty(answer, 'url', { value: input instanceof Request ? input.url : String(input) }); return answer; }, { preconnect() {} });
      const { connectOnePassword } = await import('./src/core/creds/onepassword-client.ts');
      const token = 'ops_' + Buffer.from(JSON.stringify({ signInAddress: 'made-up.1password.com', userAuth: { method: 'SRPg-4096', alg: 'PBES2g-HS256', iterations: 650000, salt: 'A'.repeat(22) }, email: 'a@1passwordserviceaccounts.com', srpX: 'ab'.repeat(32), muk: { alg: 'A256GCM', ext: true, k: 'A'.repeat(43), key_ops: ['encrypt', 'decrypt'], kty: 'oct', kid: 'mp' }, secretKey: 'A3-AAAAAA-AAAAAA-AAAAA-AAAAA-AAAAA-AAAAA', throttleSecret: { seed: 'ab'.repeat(32), uuid: 'A'.repeat(26) }, deviceUuid: 'a'.repeat(26) })).toString('base64url');
      await connectOnePassword(token, () => { asked++; }).catch(() => {});
      const mine = sent;
      await fetch('https://example.com/'); await fetch('https://not1password.com/');
      console.log(JSON.stringify({ mine, asked, sent }));`;
    const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' });
    const { mine, asked, sent } = JSON.parse(await new Response(child.stdout).text());
    expect(mine).toBeGreaterThan(0);
    expect([asked, sent]).toEqual([mine, mine + 2]);
  }, 30_000);
});

describe('a big job', () => {
  test('pauses before the limit, goes on by itself, and brings in each key once', async () => {
    many(450); passes(HOUR); await op.connect(deps, TOKEN);
    const first = await sync();
    const atFirst = (await saved()).length;
    expect(atFirst).toBeGreaterThan(300); expect(used()).toBeLessThanOrEqual(450);
    expect(first.filter(row => row.reason === 'paused')).toHaveLength(450 - atFirst);
    expect((await status()).requests).toMatchObject({ waiting: 450 - atFirst });
    let most = 0;
    for (let i = 0; i < 72 && (await saved()).length < 450; i++) { await hourly(); most = Math.max(most, used()); }
    expect(await saved()).toHaveLength(450);
    expect(most).toBeLessThan(700);
    expect(opened().length).toBe(new Set(opened()).size);
    for (const entry of await saved()) expect(entry.secret.token).toBe(`bulk-key-${entry.id.replace(':default', '')}`);
    expect((await status()).requests.waiting).toBe(0);
  });
  test('a changed key of one in use doesn\'t wait for it', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1); await start(); many(500); await sync(); passes(HOUR);
    fake.edit(item, { value: K2 });
    expect(of(await sync())).toEqual([['changed', null]]);
    expect(await key()).toBe(K2);
  });
  test('the hourly sync waits once GBrain asked a lot, says so, and a sync by hand still runs', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); await start();
    for (let i = 0; i < 600; i++) noteAsked(vault.path, { requests: 1 }, fake.now);
    fake.calls = [];
    expect(await hourly()).toBeNull();
    expect(fake.calls).toEqual([]);
    passes(4 * HOUR);
    expect(await status()).toMatchObject({ requests: { paused: true }, stale: null });
    expect(of(await sync())).toEqual([['unchanged', null]]);
    passes(DAY);
    expect(of(await hourly())).toEqual([['unchanged', null]]);
    expect((await status()).requests.paused).toBe(false);
  });
  test('the limit is reached in a later batch: what came before is saved, the rest waits, and the sync comes back later', async () => {
    many(120); passes(HOUR); await op.connect(deps, TOKEN);
    const connect = fake.connect; let batches = 0;
    deps.connect = async (token, asked) => { const client = await connect(token, asked); return { ...client, fields: async (v, ids) => { if (++batches === 2) throw LIMIT; return client.fields(v, ids); } }; };
    const rows = await sync();
    expect(await saved()).toHaveLength(50);
    expect(rows.filter(row => row.state === 'new')).toHaveLength(50);
    expect(rows.filter(row => row.reason === 'paused')).toHaveLength(70);
    expect((await status()).last_error).toMatchObject({ code: 'onepassword_rate_limited' });
    deps.connect = connect; fake.calls = [];
    await hourly();
    expect(await saved()).toHaveLength(120);
    expect(opened()).toHaveLength(70);
    expect((await status()).last_error).toBeNull();
  });
  test('the limit is reached at once: an error, and nothing changed', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); await start(); many(3);
    const before = await vault.all(), connect = fake.connect;
    deps.connect = async (token, asked) => ({ ...await connect(token, asked), fields: async () => { throw LIMIT; } });
    expect(await code(sync)).toBe('onepassword_rate_limited');
    expect(await vault.all()).toEqual(before);
  });
  test('an item that takes over a key waits: the key stays in use until then', async () => {
    const old = many(13); await start(); await sync(); passes(HOUR);
    for (const item of old) fake.drop(item);
    for (const item of many(13)) { item.id = `new-${item.id}`; item.fields[0]!.value += '-new'; }
    for (let i = 0; i < 400; i++) noteAsked(vault.path, { requests: 1 }, fake.now);
    const keys = async () => (await saved()).map(entry => entry.secret.token);
    const rows = await sync();
    expect(rows.filter(row => row.reason === 'paused')).toHaveLength(3);
    expect(await keys()).toHaveLength(13);
    expect((await keys()).filter(token => token!.endsWith('-new'))).toHaveLength(10);
    passes(HOUR); await sync(); passes(HOUR); await sync();
    expect((await keys()).filter(token => token!.endsWith('-new'))).toHaveLength(13);
  });
  for (const picked of [false, true]) test(`a tag that changes meanwhile: the key goes straight to its new name${picked ? ', also a picked one' : ''}`, async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1); await start(); if (picked) await op.pick(deps, [ID], true); many(500); await sync(); passes(HOUR);
    fake.edit(item, { tags: ['gbrain/openai/work'] });
    expect(of(await hourly(), 'openai:work')).toEqual([['new', null]]);
    expect([await key(), await key('openai:work')]).toEqual([null, K1]);
    expect(writes()).toEqual([]);
  });
  for (const picked of [false, true]) test(`more tags change than fit: each key stays in use under its old name until the new one has it${picked ? ', also picked ones' : ''}`, async () => {
    const all = many(13); await start(); if (picked) await op.pick(deps, (await saved()).map(entry => entry.id), true); await sync(); passes(HOUR);
    for (const item of all) fake.edit(item, { tags: [item.tags[0]!.replace('bulk', 'next')] });
    passes(HOUR);
    for (let i = 0; i < 400; i++) noteAsked(vault.path, { requests: 1 }, fake.now);
    const keys = async () => [...await saved(), ...await saved('next')].map(entry => entry.secret.token).sort(), before = await keys();
    const rows = await sync();
    expect([(await saved()).length, (await saved('next')).length]).toEqual([3, 10]);
    expect(await keys()).toEqual(before);
    expect(rows.filter(row => row.reason === 'paused').map(row => row.message)).toEqual(Array(3).fill(expect.stringContaining('Until then GBrain keeps the key it had.')));
    passes(HOUR); await sync();
    expect([(await saved()).length, (await saved('next')).length]).toEqual([0, 13]);
    expect(await keys()).toEqual(before);
    expect(writes()).toEqual([]);
  });
  test('a name that goes from one item to another while the first one waits: both keys are kept', async () => {
    const all = many(13); await start(); await sync(); passes(HOUR);
    for (const item of all) fake.edit(item, { tags: [item.tags[0]!.replace('bulk', 'next')] });
    fake.add('Newcomer', 'gbrain/bulk-12', K2); passes(HOUR);
    for (let i = 0; i < 400; i++) noteAsked(vault.path, { requests: 1 }, fake.now);
    for (let i = 0; i < 3; i++) { await sync(); passes(HOUR); }
    expect([await key('bulk-12:default'), await key('next-12:default'), (await saved('next')).length]).toEqual([K2, 'bulk-key-bulk-12', 13]);
  });
  for (const from of ['1password', 'gbrain'] as const) test(`what the owner decides goes first: keep --from ${from}`, async () => {
    fake.add('Exa', 'gbrain/exa', K1); await start(); await op.pick(deps, ['exa:default'], true); await sync(); passes(HOUR);
    await set(K3, 'exa:default'); fake.edit(fake.items[0]!, { value: K2 }); passes(HOUR);
    expect(of(await sync(), 'exa:default')).toEqual([['conflict', 'differ']]);
    many(500); await sync(); passes(HOUR);
    const rows = await op.sync(deps, { keep: { id: 'exa:default', from } });
    expect(of(rows, 'exa:default')).toEqual([[from === 'gbrain' ? 'sent' : 'changed', null]]);
    const kept = from === 'gbrain' ? K3 : K2;
    expect([await key('exa:default'), fake.items[0]!.fields[0]!.value]).toEqual([kept, kept]);
  });
  test('sending many keys keeps to what 1Password allows in an hour, and each gets one item', async () => {
    await start();
    const ids = Array.from({ length: 130 }, (_, i) => `mine-${i}:default`);
    for (const id of ids) await set(`bulk-key-${id}`, id);
    await op.pick(deps, ids, true);
    const rows = await sync();
    expect(writes()).toHaveLength(80);
    expect(rows.filter(row => row.reason === 'paused')).toHaveLength(50);
    for (let i = 0; i < 24 && writes().length < 130; i++) await hourly();
    expect(writes()).toHaveLength(130); expect(new Set(writes()).size).toBe(130);
    expect(fake.items.filter(item => item.tags[0]!.startsWith('gbrain/mine-'))).toHaveLength(130);
  });
});

describe('what gave no key', () => {
  const readsIn = async (hours: number) => { fake.calls = []; for (let i = 0; i < hours; i++) await hourly(); return opened().length; };
  test('a refused one is tried again after 1, 2, 4 hours and so on, then once a day; by hand at once', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); answers[K1] = 'refused'; await op.connect(deps, TOKEN);
    expect(of(await sync())).toEqual([['skipped', 'refused']]);
    expect(await readsIn(24)).toBe(4);
    expect(await readsIn(7 * 24)).toBeLessThanOrEqual(8);
    expect(of(readSyncState(vault.path).rows)).toEqual([['skipped', 'refused']]);
    answers[K1] = 'accepted';
    expect(of(await sync())).toEqual([['new', null]]);
  });
  test('a service that is down is asked again at least every six hours', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); answers[K1] = 'unreachable'; await op.connect(deps, TOKEN); await sync();
    await readsIn(48); answers[K1] = 'accepted';
    expect(await readsIn(6)).toBe(1);
    expect(await key()).toBe(K1);
  });
  test('a changed item is read at the next sync, however long the wait was', async () => {
    const item = fake.add('OpenAI', 'gbrain/openai', K1); answers[K1] = 'refused'; await op.connect(deps, TOKEN); await sync(); await readsIn(40);
    fake.edit(item, { value: K2 });
    expect(of(await hourly())).toEqual([['new', null]]);
  });
  test('200 refused keys don\'t use up the day, and a good one still comes in', async () => {
    for (const item of many(200)) answers[item.fields[0]!.value] = 'refused';
    await op.connect(deps, TOKEN); await sync();
    let most = 0;
    for (let i = 0; i < 48; i++) { await hourly(); most = Math.max(most, used()); }
    expect(most).toBeLessThan(650);
    passes(DAY); fake.add('OpenAI', 'gbrain/openai', K1);
    expect(of(await sync())).toEqual([['new', null]]);
  });
});

describe('a picked key', () => {
  const differs = async () => { await start(); const item = fake.add('OpenAI', 'gbrain/openai', K2); await set(K1); await op.pick(deps, [ID], true); await sync(); passes(HOUR); return item; };
  test('with another key on each side is opened once, not each hour; a change on either side is seen', async () => {
    const item = await differs(); await hourly(); fake.calls = [];
    for (let i = 0; i < 5; i++) expect(of(await hourly())).toEqual([['conflict', 'differ']]);
    expect(opened()).toEqual([]);
    await set(K2);
    expect(of(await hourly())).toEqual([['unchanged', null]]);
    passes(HOUR); await set(K1); fake.edit(item, { value: K3 });
    expect(of(await hourly())).toEqual([['conflict', 'differ']]);
    expect(opened().length).toBeGreaterThan(0);
  });
  test('whose token may only read isn\'t tried each hour; by hand it is', async () => {
    await start(); await set(K1); await op.pick(deps, [ID], true);
    fake.writeFails = new Error('the service account doesn\'t have permission to perform this action'); await sync();
    const readOnly = (await status()).send.can_write;
    fake.calls = []; await hourly(); await hourly();
    if (readOnly === false) expect(writes()).toEqual([]);
    expect(readOnly).toBe(false);
    fake.writeFails = null;
    expect(of(await sync())).toEqual([['sent', null]]);
  });
});

describe('three things a user reported', () => {
  test('a key set here as another kind than its item stays the owner\'s own once it is no longer sent', async () => {
    await start(); await set(K1); await op.pick(deps, [ID], true); await sync(); passes(HOUR);
    const item = fake.items.find(i => i.tags.includes('gbrain/openai'))!;
    item.fields.push({ id: 'type', value: 'bearer' }); fake.edit(item, {}); await sync(); passes(HOUR);
    expect(await key()).toBe(K1);
    await op.pick(deps, [ID], false); fake.drop(item); await sync();
    expect(await key()).toBe(K1);
  });
  const late = async (act: (arrive: () => void) => Promise<void>) => {
    await start(); await set(K1); await op.pick(deps, [ID], true); await sync(); passes(HOUR); await sync(); passes(HOUR);
    const item = fake.items.find(i => i.tags.includes('gbrain/openai'))!, connect = fake.connect;
    await set(K2);
    deps.connect = async (token, asked) => ({ ...await connect(token, asked), change: async () => { throw new Error('no answer in 30 seconds'); } });
    await sync(); deps.connect = connect; passes(HOUR);
    await act(() => fake.edit(item, { value: K2 }));
    return item;
  };
  test('a write without an answer that arrives during the next sync is known as GBrain\'s own', async () => {
    const item = await late(async arrive => {
      const connect = fake.connect;
      deps.connect = async (token, asked) => { const client = await connect(token, asked); return { ...client, change: async (...args) => { arrive(); return client.change(...args); } }; };
      await sync(); deps.connect = connect; passes(HOUR);
    });
    await set(K3);
    expect(of(await sync())).toEqual([['sent', null]]);
    expect([await key(), item.fields[0]!.value]).toEqual([K3, K3]);
  });
  test('a key set again after a lost answer goes there, and nobody is asked', async () => {
    const item = await late(async arrive => { arrive(); await set(K3); });
    expect(of(await sync())).toEqual([['sent', null]]);
    expect([await key(), item.fields[0]!.value]).toEqual([K3, K3]);
  });
  test('but one that somebody else put there is never written over', async () => {
    const item = await late(async () => { await set(K3); });
    fake.edit(item, { value: K1 }); passes(HOUR);
    expect(of(await sync())).toEqual([['conflict', 'differ']]);
    expect([await key(), item.fields[0]!.value]).toEqual([K3, K1]);
  });
});

describe('going over to another vault or account', () => {
  const B = 'vault-2';
  let other: FakeItem[];
  const inB = (title: string, tag: string, value: string): FakeItem => { const item: FakeItem = { id: `b-${title.toLowerCase().replace(/ /g, '-')}`, title, category: 'ApiCredentials', tags: [tag], updated_at: new Date(fake.now).toISOString(), fields: [{ id: 'credential', value }] }; other.push(item); return item; };
  const move = () => op.connect(deps, TOKEN2, undefined, true);
  beforeEach(async () => {
    other = []; fake.vaults.push({ id: B, name: 'New', items: other }); fake.tokens = { [TOKEN]: ['vault-1'], [TOKEN2]: [B] };
    fake.add('OpenAI', 'gbrain/openai', K1); await start();
  });
  const refused = async () => code(() => op.connect(deps, TOKEN2));

  test('needs --move; then every key stays in use and nothing runs by itself before the first sync by hand', async () => {
    expect(await refused()).toBe('onepassword_vault_other');
    expect(await move()).toMatchObject({ vault: { id: B }, moved: true, started: false });
    expect(await key()).toBe(K1);
    expect(await hourly()).toBeNull();
    expect(of(await sync())).toEqual([['unchanged', 'other_vault']]);
    for (let i = 0; i < 3; i++) expect(of(await hourly())).toEqual([['unchanged', 'other_vault']]);
    expect(await key()).toBe(K1); expect(writes()).toEqual([]);
  });
  test('an item there with the same key: it follows that one from now on', async () => {
    const item = inB('OpenAI', 'gbrain/openai', K1); await move();
    expect(of(await sync())).toEqual([['unchanged', null]]);
    passes(HOUR); fake.edit(item, { value: K2 });
    expect(of(await hourly())).toEqual([['changed', null]]);
    expect(await key()).toBe(K2);
  });
  test('an item there with another key: nothing is replaced until the owner chooses, and his key that loses is kept', async () => {
    inB('OpenAI', 'gbrain/openai', K2); await move();
    for (let i = 0; i < 2; i++) { expect(of(await sync())).toEqual([['conflict', 'differ']]); expect(await key()).toBe(K1); passes(HOUR); }
    expect(of(await sync({ keep: { id: ID, from: '1password' } }))).toEqual([['changed', null]]);
    expect(await key()).toBe(K2);
    expect(Object.values(await vault.all()).filter(entry => entry.meta.onepassword_removed).map(entry => entry.secret.token)).toEqual([K1]);
  });
  test('and the owner names GBrain: his key stays and nothing is written', async () => {
    inB('OpenAI', 'gbrain/openai', K2); await move(); await sync();
    await sync({ keep: { id: ID, from: 'gbrain' } }); passes(HOUR); await sync();
    expect([await key(), other[0]!.fields[0]!.value, writes()]).toEqual([K1, K2, []]);
  });
  test('two items there for it: GBrain chooses none', async () => {
    inB('One', 'gbrain/openai', K1); inB('Two', 'gbrain/openai', K2); await move();
    expect(of(await sync())).toEqual([['conflict', 'two_items'], ['conflict', 'two_items']]);
    expect(await key()).toBe(K1);
  });
  test('a picked key gets one item there, or takes the one with the same key', async () => {
    await op.pick(deps, [ID], true); await set(K3, 'exa:default'); await op.pick(deps, ['exa:default'], true); await sync(); passes(HOUR);
    inB('Exa', 'gbrain/exa', K3); await move(); fake.calls = [];
    const rows = await sync();
    expect([of(rows), of(rows, 'exa:default')]).toEqual([[['sent', null]], [['unchanged', null]]]);
    for (let i = 0; i < 3; i++) await hourly();
    expect(writes()).toHaveLength(1); expect(other).toHaveLength(2);
    expect([await key(), await key('exa:default')]).toEqual([K1, K3]);
    expect(fake.items.map(item => item.tags[0])).toEqual(['gbrain/openai', 'gbrain/exa']);
  });
  test.each(['send --stop', 'disconnect'])('the owner\'s own key that was picked before the move and is no longer sent (%s) follows no item', async how => {
    await vault.delete(ID); fake.items.length = 0; await set(K1); await op.pick(deps, [ID], true); await sync({ vault_is_empty: true }); passes(HOUR);
    expect((await vault.get(ID))!.meta.onepassword).toBeDefined();
    await move();
    if (how === 'disconnect') { await op.disconnect(deps); await op.connect(deps, TOKEN2); } else await op.pick(deps, [ID], false);
    await sync(); passes(HOUR);
    const item = inB('OpenAI', 'gbrain/openai', K1); await sync(); passes(HOUR);
    fake.edit(item, { value: K2 }); await sync(); expect(await key()).toBe(K1); passes(HOUR);
    other.length = 0; await sync({ vault_is_empty: true }); expect(await key()).toBe(K1);
  });
  test('a move the token can\'t make changes nothing', async () => {
    const before = await vault.all(); fake.tokens[TOKEN2] = [];
    expect(await code(move)).toBe('onepassword_vault_missing');
    expect(await vault.all()).toEqual(before);
  });
  test('with --move, the same vault is only connected again', async () => {
    expect(await op.connect(deps, TOKEN, undefined, true)).toMatchObject({ moved: false, started: true });
  });
});
