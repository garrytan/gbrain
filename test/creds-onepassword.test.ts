/**
 * Keys from a 1Password vault (src/core/creds/onepassword.ts), against a vault in memory: what comes in, what follows a
 * change, what goes out of use and what never does. Made-up keys; no provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealRaw } from '../src/core/custody/envelope.ts';
import { newRecoveryKey } from '../src/core/custody/keys.ts';
import { CredentialError } from '../src/core/creds/errors.ts';
import { fieldsOf } from '../src/core/creds/onepassword-client.ts';
import * as op from '../src/core/creds/onepassword.ts';
import { statePath, syncDue } from '../src/core/creds/onepassword-state.ts';
import type { KeyCheck } from '../src/core/creds/key-check.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', K3 = 'fake-key-three-3333333';
const HOUR = 3_600_000, DAY = 24 * HOUR;
let home: string, fake: FakeOnePassword, vault: FileVaultBackend, answers: Record<string, KeyCheck>, asked: string[], deps: op.OnePasswordDeps, said: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-'));
  fake = new FakeOnePassword(); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); answers = {}; asked = []; said = '';
  deps = { vault, connect: fake.connect, now: () => fake.now, env: {}, check: async (provider, key) => { asked.push(`${provider} ${key}`); return answers[key] ?? 'accepted'; } };
});
afterEach(() => {
  // Nothing that was answered, thrown or written down has a value or the token in it.
  for (const text of [said, existsSync(statePath(vault.path)) ? readFileSync(statePath(vault.path), 'utf8') : '']) for (const secret of [TOKEN, K1, K2, K3]) expect(text).not.toContain(secret);
  rmSync(home, { recursive: true, force: true });
});

const noted = <T>(value: T): T => { said += JSON.stringify(value); return value; };
const failure = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); } catch (error) { said += `${String(error)} ${(error as Error).stack} ${JSON.stringify(error)}`; return (error as { code: string }).code; } return 'no error'; };
const passes = (ms: number) => { fake.now += ms; };
const connected = async () => { noted(await op.connect(deps, TOKEN)); };
const sync = async (options?: op.SyncOptions) => noted(await op.sync(deps, options))!;
const status = async () => noted(await withEnv({ GBRAIN_HOME: home, HOME: home }, () => op.status(deps)));
const row = (rows: op.OnePasswordRow[], title: string) => rows.find(r => r.title === title);
const key = async (id: string) => (await vault.get(id))?.secret.token ?? null;
const byHand = (id: string, token: string, meta = {}): Promise<void> => vault.put({ id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: 'default', connected_at: '2026-01-01T00:00:00.000Z', ...meta } });
/** Everything saved except what the connection remembers and the generations, to show that a sync changed no key. */
const keys = async () => Object.fromEntries(Object.entries(await vault.all()).filter(([id]) => id !== op.CONNECTION_ID));

describe('bringing keys in', () => {
  test('a tagged item comes in, follows a change, and is used at once', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    fake.add('Something else', ['work'], K3);
    await connected();
    expect(await key('openai:default')).toBeNull();
    const before = noted(await op.preview(deps));
    expect(before.items).toMatchObject([{ title: 'OpenAI key', id: 'openai:default', state: 'new', used_by_gbrain: true }]);
    expect(fake.calls.some(call => call.startsWith('fields'))).toBe(false); // a preview reads no secret

    expect(await sync()).toMatchObject([{ id: 'openai:default', state: 'new', reason: null }]);
    expect(await vault.get('openai:default')).toMatchObject({ kind: 'api_key', secret: { token: K1 }, meta: { label: 'OpenAI key', use_allowed_at: new Date(fake.now).toISOString(), verification_status: 'verified', onepassword: { vault_id: 'vault-1', item_id: item.id }, grant_generation: 1 } });

    passes(HOUR);
    fake.edit(item, { value: K2 });
    passes(HOUR);
    expect(noted(await op.preview(deps)).items).toMatchObject([{ state: 'changed' }]);
    expect(await sync()).toMatchObject([{ state: 'changed' }]);
    expect(await vault.get('openai:default')).toMatchObject({ secret: { token: K2 }, meta: { grant_generation: 2 } });
  });

  test('an unchanged vault costs two reads, no secret and no save', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); passes(HOUR); await sync();
    const file = readFileSync(vault.path, 'utf8');
    fake.calls = []; asked = []; passes(HOUR);
    expect(await sync()).toMatchObject([{ state: 'unchanged' }]);
    expect(fake.calls).toEqual(['sign in', 'vaults', 'items']);
    expect(asked).toEqual([]);
    expect(readFileSync(vault.path, 'utf8')).toBe(file);
  });

  test('an item read in the same minute as its edit is read once more, so a second edit in that second isn\'t missed', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    item.fields[0]!.value = K2; // the same whole second: 1Password's time doesn't change
    passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K2);
  });

  test('a Password item, a second account, a bearer token and a service GBrain doesn\'t know', async () => {
    fake.add('Voyage', ' GBrain / Voyage ', K1, 'Password');
    fake.add('Second', 'gbrain/openai/work', K2).fields.push({ id: 'type', value: 'Bearer' });
    fake.add('Weather', 'gbrain/weather', K3);
    await connected();
    expect((await sync()).map(r => [r.id, r.state, r.used_by_gbrain])).toEqual([['openai:work', 'new', false], ['voyage:default', 'new', true], ['weather:default', 'new', false]].sort() as never);
    expect(await vault.get('openai:work')).toMatchObject({ kind: 'bearer', meta: { account: 'work' } });
    expect((await vault.get('openai:work'))!.meta.use_allowed_at).toBeUndefined();
  });

  test('a change of the title or a note keeps what the owner set here', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    const entry = (await vault.get('openai:default'))!;
    delete entry.meta.use_allowed_at;
    await vault.put({ ...entry, meta: { ...entry.meta, use_declined_at: '2027-01-02T10:30:00.000Z' } });
    passes(HOUR); fake.edit(item, { title: 'New title', value: K2 }); await sync();
    const after = (await vault.get('openai:default'))!;
    expect(after).toMatchObject({ secret: { token: K2 }, meta: { use_declined_at: '2027-01-02T10:30:00.000Z' } });
    expect(after.meta.use_allowed_at).toBeUndefined();
  });
});

describe('what never comes in', () => {
  test.each([
    ['a card', 'CreditCard'], ['a login', 'Login'], ['a note', 'SecureNote'], ['a document', 'Document'], ['an SSH key', 'SshKey'],
  ])('%s, whatever its tag', async (_what, category) => {
    fake.add('Tagged', 'gbrain/openai', K1, category);
    await connected();
    expect(await sync()).toMatchObject([{ state: 'skipped', reason: 'wrong_type', id: 'openai:default' }]);
    expect(Object.keys(await keys())).toEqual([]);
    expect(fake.calls.some(call => call.startsWith('fields'))).toBe(false);
  });

  test('a 1Password service account token: by its title, in the field for the key, or in any other field', async () => {
    fake.add('Service Account Auth Token: GBrain', 'gbrain/exa', K1);
    fake.add('Renamed', 'gbrain/voyage', TOKEN);
    fake.add('Hidden', 'gbrain/openai', K2).fields.push({ id: 'other', value: `token=${TOKEN}` });
    await connected();
    expect((await sync()).map(r => [r.state, r.reason])).toEqual(Array(3).fill(['skipped', 'service_account_token']) as never);
    expect(Object.keys(await keys())).toEqual([]);
  });

  test('the recovery key of the encrypted credentials, or a backup of them, wherever it is in the item and whatever its tag', async () => {
    const { identity, recipient } = await newRecoveryKey(), backup = await sealRaw(Buffer.from('made-up content'), [recipient]);
    const archive = Buffer.from('GBRAIN-BACKUP-1\nmade-up content');
    const values: Record<string, string> = { A: identity, B: ` ${identity.toLowerCase()}\n`, C: backup.toString('latin1'), D: backup.toString('base64'), E: archive.toString('latin1'), F: archive.toString('base64') };
    for (const [title, value] of Object.entries(values)) fake.add(title, `gbrain/test-${title}`, value);
    fake.add('G', 'gbrain/test-g', K1).fields.push({ id: 'some other field', value: `Recovery key: ${identity}` });
    fake.add('H', 'gbrain/test-h', K1, 'Password').fields.push({ id: 'notes', value: `Keep this safe\n${identity}` });
    fake.add(`I ${identity}`, 'gbrain/test-i', identity);
    await connected();
    const rows = await sync();
    expect(rows.map(r => [r.state, r.reason])).toEqual(Array(9).fill(['skipped', 'recovery_key']) as never);
    expect(row(rows, 'A')!.message).toContain('recovery key');
    expect(Object.keys(await keys())).toEqual([]);
    for (const text of [said, readFileSync(statePath(vault.path), 'utf8'), readFileSync(vault.path, 'utf8')]) expect(text).not.toContain(identity.slice(20));
  });
  test('a key in use whose item gets the recovery key instead: the key before it stays', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(item, { value: (await newRecoveryKey()).identity });
    expect(await sync()).toMatchObject([{ state: 'skipped', reason: 'recovery_key' }]);
    expect(await key('openai:default')).toBe(K1);
  });
  test('an item without a tag is never opened, in no call', async () => {
    fake.add('Recovery key', [], (await newRecoveryKey()).identity); fake.add('Backup', ['work'], K2);
    const tagged = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await op.test(deps); await op.preview(deps); await sync(); passes(HOUR);
    fake.edit(tagged, { value: K3 }); await sync(); await op.preview(deps);
    expect(fake.calls.filter(call => call.startsWith('fields'))).toEqual(Array(2).fill(`fields ${tagged.id}`));
  });
  test('a vault with many items under tags of the owner\'s own: none is opened or taken, the preview says how many, and an hour costs the same', async () => {
    for (let i = 0; i < 119; i++) fake.add(`Copied ${i}`, ['server-copy'], K2);
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); expect(await op.preview(deps)).toMatchObject({ untagged: 119, counts: { new: 1 } });
    passes(HOUR); await sync(); expect(Object.keys(await vault.all()).sort()).toEqual([op.CONNECTION_ID, 'openai:default']);
    passes(HOUR); fake.calls = []; await sync();
    expect(fake.calls).toEqual(['sign in', 'vaults', 'items']);
    expect(await op.preview(deps)).toMatchObject({ untagged: 119, counts: { unchanged: 1 } });
  });
  test('an item\'s notes are looked through as well', () => {
    expect(fieldsOf({ fields: [{ id: 'credential', value: K1 }], notes: 'some notes' })).toEqual([{ id: 'credential', value: K1 }, { id: 'notes', value: 'some notes' }]);
  });

  test('GBrain\'s own names, and a value nobody can use', async () => {
    fake.add('A', 'gbrain/google', K1); fake.add('B', 'gbrain/onepassword', K1); fake.add('C', 'gbrain/aside', K1);
    fake.add('D', 'gbrain/exa', ''); fake.add('E', 'gbrain/voyage', `${K1}\nsecond line`);
    await connected();
    const rows = await sync();
    expect(['A', 'B', 'C', 'D', 'E'].map(title => row(rows, title)!.reason)).toEqual(['tag_reserved', 'tag_reserved', 'tag_reserved', 'value_empty', 'value_unusable']);
    expect(Object.keys(await keys())).toEqual([]);
    expect(row(rows, 'A')!.message).toContain('gbrain/gemini');
  });

  test('a title can\'t carry the value, the token or control characters into what people read', async () => {
    fake.add(`\u001b[31m ${K1} ${TOKEN}`, 'gbrain/openai', K1, 'ApiCredentials', 'item-x');
    await connected();
    const rows = await sync();
    expect(rows[0]!.title).not.toContain('\u001b');
    expect((await vault.get('openai:default'))!.meta.label).not.toContain(K1);
    passes(HOUR); await sync(); noted(await op.preview(deps));
  });
});

describe('a mistyped tag', () => {
  test.each([
    ['gbrain/opnai', 'tag_typo', 'gbrain/openai'], ['gbrain/antropic', 'tag_typo', 'gbrain/anthropic'], ['gbrain/githup', 'tag_typo', 'gbrain/github'], ['gbrain/exe', 'tag_typo', 'gbrain/exa'],
    ['gbrain', 'tag_without_name', null], ['gbrain:openai', 'tag_unreadable', null], ['gbrain/openai/a/b', 'tag_unreadable', null], ['gbrain/open ai', 'tag_unreadable', null],
  ] as const)('%s is skipped, with the reason', async (tag, reason, near) => {
    fake.add('Key', tag, K1);
    await connected();
    expect(noted(await op.preview(deps)).items).toMatchObject([{ state: 'skipped', reason, did_you_mean: near }]);
    const rows = await sync();
    expect(rows).toMatchObject([{ state: 'skipped', reason, did_you_mean: near, id: null }]);
    if (near) expect(rows[0]!.message).toContain(`Did you mean ${near}?`);
    expect((await status()).items).toEqual(rows);
    expect(Object.keys(await keys())).toEqual([]);
  });
  test('the full form insists on a name close to a known one', async () => {
    fake.add('Typed out', 'gbrain/opnai/default', K1); await connected(); await sync();
    expect(await key('opnai:default')).toBe(K1);
  });
  test('"gbrainstorm" and other tags are nobody\'s business', async () => {
    fake.add('Key', ['gbrainstorm', 'notes/gbrain/openai'], K1); await connected();
    expect(await sync()).toEqual([]);
  });
  test('two different tags on one item', async () => {
    fake.add('Key', ['gbrain/openai', 'gbrain/exa'], K1); await connected();
    expect(await sync()).toMatchObject([{ state: 'skipped', reason: 'tag_several' }]);
  });
  test('mistyped later, on an item that is already in: the key stays in use and it says so', async () => {
    const item = fake.add('Key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    for (const change of [{ tags: ['gbrain/opnai'] }, { tags: ['gbrain/openai'], category: 'Login' }]) {
      fake.edit(item, change);
      const rows = await sync();
      expect(rows[0]!.state).toBe('skipped');
      expect(rows[0]!.message).toContain('keeps the key it had');
      expect(await key('openai:default')).toBe(K1);
    }
  });
});

describe('a wrong or expired key', () => {
  test('a new one is not taken, and the reason names it; fixing it is enough', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); answers[K1] = 'refused';
    await connected();
    const rows = await sync();
    expect(rows).toMatchObject([{ state: 'skipped', reason: 'refused' }]);
    expect(rows[0]!.message).toContain('OpenAI doesn\'t accept this key');
    expect(await key('openai:default')).toBeNull();
    passes(HOUR); fake.edit(item, { value: K2 }); await sync();
    expect(await key('openai:default')).toBe(K2);
  });
  test('a changed one leaves the working key in use, and is tried again', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(item, { value: K2 }); answers[K2] = 'refused'; passes(HOUR);
    const rows = await sync();
    expect(rows[0]).toMatchObject({ state: 'skipped', reason: 'refused', id: 'openai:default' });
    expect(rows[0]!.message).toContain('keeps the key it had');
    expect(await vault.get('openai:default')).toMatchObject({ secret: { token: K1 }, meta: { grant_generation: 1 } });
    expect((await status()).items[0]!.reason).toBe('refused');
    answers[K2] = 'accepted'; passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K2);
  });
  test('a provider that can\'t be reached says nothing about the key: the old one stays, and the next sync tries again', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(item, { value: K2 }); answers[K2] = 'unreachable'; passes(HOUR);
    expect(await sync()).toMatchObject([{ state: 'waiting', reason: 'provider_unreachable' }]);
    expect(await key('openai:default')).toBe(K1);
    answers[K2] = 'accepted'; passes(HOUR);
    expect(await sync()).toMatchObject([{ state: 'changed' }]);
    expect(await key('openai:default')).toBe(K2);
  });
  test.each(['not_tried', 'unclear'] as const)('%s: taken, and it says so', async outcome => {
    fake.add('Key', 'gbrain/weather', K1); answers[K1] = outcome;
    await connected();
    expect(await sync()).toMatchObject([{ state: 'new', reason: outcome }]);
    expect(await vault.get('weather:default')).toMatchObject({ secret: { token: K1 }, meta: { verification_status: 'unverified' } });
  });
});

describe('a key its owner withdraws', () => {
  test.each([
    ['deleted', 'item_gone', (item: never) => fake.drop(item)],
    ['without its tag', 'tag_gone', (item: never) => fake.edit(item, { tags: [] })],
  ] as const)('%s: out of use, reported, kept and restorable', async (_what, because, withdraw) => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3);
    await connected(); await sync(); passes(HOUR);
    withdraw(item as never);
    expect(noted(await op.preview(deps)).items[0]).toMatchObject({ id: 'openai:default', state: 'removed', reason: because });
    expect(await key('openai:default')).toBe(K1);
    const rows = await sync();
    expect(row(rows, 'OpenAI key')).toMatchObject({ id: 'openai:default', state: 'removed', reason: because });
    expect(await key('openai:default')).toBeNull();

    const gone = (await status()).withdrawn;
    expect(gone).toMatchObject([{ id: 'openai:default', title: 'OpenAI key', since: new Date(fake.now).toISOString(), because, in_use_instead: null, restore: 'gbrain creds 1password restore openai:default' }]);
    expect(gone[0]!.stands_still.length).toBeGreaterThan(0);
    expect(gone[0]!.message).toContain('stands still');
    passes(HOUR); await sync(); // and no later sync brings it back
    expect(await key('openai:default')).toBeNull();

    noted(await op.restore(deps, 'openai:default'));
    const back = (await vault.get('openai:default'))!;
    expect(back.secret.token).toBe(K1);
    expect(back.meta).toMatchObject({ use_allowed_at: new Date(fake.now).toISOString() });
    expect(back.meta.onepassword).toBeUndefined();
    passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K1); // it is the owner's own from then on
    expect((await status()).withdrawn).toEqual([]);
  });
  test('another key for the same service is named as the one in use', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3);
    await connected(); await sync(); fake.drop(item); passes(HOUR); await sync();
    deps = { ...deps, env: { OPENAI_API_KEY: K2 } };
    const gone = (await status()).withdrawn[0]!;
    expect(gone).toMatchObject({ in_use_instead: 'OPENAI_API_KEY', stands_still: [] });
    expect(gone.message).toContain('OPENAI_API_KEY instead');
  });
  test('tagged again: what the owner set about it is still there', async () => {
    const item = fake.add('GitHub key', 'gbrain/github', K1); fake.add('Other', 'gbrain/weather', K2);
    await connected(); await sync(); passes(HOUR);
    const source = { source_id: 'repo-src', allowed_at: '2027-01-01T00:00:00.000Z' };
    await vault.changeMeta('github:default', meta => ({ ...meta, title: 'Team account', username: 'alice-example', github_sources: [source] }) as never);
    fake.edit(item, { tags: [] }); await sync(); passes(HOUR);
    fake.edit(item, { tags: ['gbrain/github'], value: K3 }); await sync();
    const back = (await vault.get('github:default'))!;
    expect(back).toMatchObject({ secret: { token: K3 }, meta: { title: 'Team account', username: 'alice-example', github_sources: [source], onepassword: { item_id: item.id } } });
    expect(back.meta.onepassword_removed).toBeUndefined();
    // Another item is another key: it gets none of that.
    fake.edit(item, { tags: [] }); await sync(); passes(HOUR);
    fake.add('New GitHub key', 'gbrain/github', K1); await sync();
    expect((await vault.get('github:default'))!.meta).not.toHaveProperty('github_sources');
  });
  test('tagged again after another item was used in between: it still has what the owner set about it', async () => {
    const item = fake.add('GitHub key', 'gbrain/github', K1);
    await connected(); await sync(); passes(HOUR);
    const source = { source_id: 'repo-src', allowed_at: '2027-01-01T00:00:00.000Z' };
    await vault.changeMeta('github:default', meta => ({ ...meta, title: 'Team account', github_sources: [source] }) as never);
    fake.edit(item, { tags: [] }); const other = fake.add('New GitHub key', 'gbrain/github', K2); await sync(); passes(HOUR);
    expect((await vault.get('github:default'))!.meta).not.toHaveProperty('github_sources');
    fake.edit(other, { tags: [] }); fake.edit(item, { tags: ['gbrain/github'] }); await sync();
    expect(await vault.get('github:default')).toMatchObject({ secret: { token: K1 }, meta: { title: 'Team account', github_sources: [source], onepassword: { item_id: item.id } } });
  });
  test('tagged again after another item was used in between: on or off is what the owner said last', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    await vault.changeMeta('openai:default', ({ use_allowed_at: _on, ...meta }) => ({ ...meta, use_declined_at: '2027-01-02T10:30:00.000Z' }));
    fake.edit(item, { tags: [] }); const other = fake.add('New OpenAI key', 'gbrain/openai', K2); await sync(); passes(HOUR);
    await vault.changeMeta('openai:default', ({ use_declined_at: _off, ...meta }) => ({ ...meta, use_allowed_at: '2027-01-02T11:30:00.000Z' }));
    fake.edit(other, { tags: [] }); fake.edit(item, { tags: ['gbrain/openai'] }); await sync();
    const back = (await vault.get('openai:default'))!;
    expect(back.secret.token).toBe(K1);
    expect(back.meta.use_allowed_at).toBeTruthy();
    expect(back.meta.use_declined_at).toBeUndefined();
  });
  test('tagged again: it comes back as a synced key, with the owner\'s "don\'t use it"', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3);
    await connected(); await sync();
    const entry = (await vault.get('openai:default'))!; delete entry.meta.use_allowed_at;
    await vault.put({ ...entry, meta: { ...entry.meta, use_declined_at: '2027-01-02T10:30:00.000Z' } });
    passes(HOUR); fake.edit(item, { tags: [] }); await sync();
    passes(HOUR); fake.edit(item, { tags: ['gbrain/openai'] }); await sync();
    const back = (await vault.get('openai:default'))!;
    expect(back).toMatchObject({ secret: { token: K1 }, meta: { onepassword: { item_id: item.id } } });
    expect(back.meta.use_allowed_at).toBeUndefined();
    expect(back.meta.use_declined_at).toBeTruthy();
    expect((await status()).removed_copies).toEqual([]);
  });
  test.each([
    ['deleted', (item: never) => fake.drop(item)],
    ['without its tag', (item: never) => fake.edit(item, { tags: [] })],
    ['with another tag', (item: never) => fake.edit(item, { tags: ['gbrain/weather'] })],
  ] as const)('a switched-off key whose item is %s while another item takes its place, in one sync: the new one stays off too', async (_what, leave) => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    const { use_allowed_at: _allowed, ...meta } = (await vault.get('openai:default'))!.meta;
    await vault.put({ ...(await vault.get('openai:default'))!, meta: { ...meta, use_declined_at: '2027-01-02T10:30:00.000Z' } });
    passes(HOUR); leave(item as never); const next = fake.add('New OpenAI key', 'gbrain/openai', K2); await sync();
    const now = (await vault.get('openai:default'))!;
    expect(now).toMatchObject({ secret: { token: K2 }, meta: { onepassword: { item_id: next.id } } });
    expect(now.meta.use_allowed_at).toBeUndefined();
    expect(now.meta.use_declined_at).toBeTruthy();

    // Switched on again by the owner: that is the last word, also for the key after this one.
    const { use_declined_at: _declined, ...on } = now.meta;
    await vault.put({ ...now, meta: { ...on, use_allowed_at: new Date(fake.now).toISOString() } });
    passes(HOUR); fake.drop(next); fake.add('Third OpenAI key', 'gbrain/openai', K3); await sync();
    const last = (await vault.get('openai:default'))!;
    expect(last.secret.token).toBe(K3);
    expect(last.meta.use_allowed_at).toBeTruthy();
    expect(last.meta.use_declined_at).toBeUndefined();
  });
  test('the tag names another key now: that one comes in, and the old name is out of use', async () => {
    const item = fake.add('Key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(item, { tags: ['gbrain/exa'] }); await sync();
    expect([await key('openai:default'), await key('exa:default')]).toEqual([null, K1]);
    expect((await status()).withdrawn).toMatchObject([{ id: 'openai:default', because: 'tag_changed' }]);
  });
  test('the copy is deleted after 30 days', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3);
    await connected(); await sync(); fake.drop(item); passes(HOUR); await sync();
    passes(30 * DAY); await sync();
    expect((await status()).removed_copies).toHaveLength(1);
    passes(HOUR); await sync();
    expect((await status()).removed_copies).toEqual([]);
    expect(readFileSync(vault.path, 'utf8')).not.toContain(K1);
  });
});

describe('a key that somebody set by hand', () => {
  test('is never changed or removed, and the conflict says what to do', async () => {
    await byHand('openai:default', K2);
    const before = await keys();
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected();
    const rows = await sync();
    expect(rows).toMatchObject([{ state: 'conflict', reason: 'set_by_hand' }]);
    expect(rows[0]!.message).toContain('gbrain creds remove openai:default');
    passes(HOUR); fake.edit(item, { value: K3 }); await sync(); fake.drop(item); passes(HOUR); await sync();
    expect(await keys()).toEqual(before);
  });
  test('taking the hand-set one away lets the vault\'s in, without an edit in 1Password', async () => {
    await byHand('openai:default', K2);
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); await vault.delete('openai:default'); passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K1);
  });
  test('set over a synced copy: it is the owner\'s from then on, and stays when the item goes', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Other', 'gbrain/weather', K3);
    await connected(); await sync(); await byHand('openai:default', K2); passes(HOUR);
    expect(row(await sync(), 'OpenAI key')).toMatchObject({ state: 'conflict', reason: 'set_by_hand' });
    fake.drop(item); passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K2);
  });
  test('a copy removed in GBrain stays out until its item changes', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); await vault.delete('openai:default');
    for (let i = 0; i < 2; i++) { passes(HOUR); expect(await sync()).toMatchObject([{ state: 'conflict', reason: 'removed_here' }]); }
    expect(await key('openai:default')).toBeNull();
    passes(HOUR); fake.edit(item, {}); await sync();
    expect(await key('openai:default')).toBe(K1);
  });
  for (const answer of ['refused', 'unreachable'] as const) test(`a copy removed in GBrain while its item's new key waits (${answer}): it stays out until the item changes`, async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(item, { value: K2 }); answers[K2] = answer; await sync();
    expect(await key('openai:default')).toBe(K1);
    await vault.delete('openai:default'); answers = {};
    for (let i = 0; i < 2; i++) { passes(HOUR); expect(await sync()).toMatchObject([{ state: 'conflict', reason: 'removed_here' }]); }
    expect(await key('openai:default')).toBeNull();
    fake.edit(item, { value: K3 }); await sync();
    expect(await key('openai:default')).toBe(K3);
  });
  test('two items with one tag: neither comes in, and the one already in stays the one', async () => {
    const first = fake.add('First', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.add('Second', 'gbrain/openai', K2);
    const rows = await sync();
    expect([row(rows, 'First')!.state, row(rows, 'Second')!.reason]).toEqual(['unchanged', 'two_items']);
    fake.edit(first, { value: K3 }); passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K3);
    fake.drop(first); passes(HOUR); await sync(); passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K2);
  });
  test.each([['gbrain/opnai'], ['gbrain']])('the item of a key gets the unusable tag "%s" and another item has the good one: the key stays until the owner says which', async tag => {
    const first = fake.add('First', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    fake.edit(first, { tags: [tag] }); fake.add('Second', 'gbrain/openai', K2);
    const rows = await sync();
    expect([row(rows, 'First')!.state, row(rows, 'Second')!.reason]).toEqual(['skipped', 'two_items']);
    expect(await key('openai:default')).toBe(K1);
    passes(HOUR); fake.edit(first, { tags: [] }); await sync();
    expect(await key('openai:default')).toBe(K2);
    expect((await status()).removed_copies).toHaveLength(1);
  });
  test('two new items with one tag', async () => {
    fake.add('First', 'gbrain/openai', K1); fake.add('Second', 'gbrain/openai', K2);
    await connected();
    expect((await sync()).map(r => r.reason)).toEqual(['two_items', 'two_items']);
    expect(await key('openai:default')).toBeNull();
  });
});

describe('nothing is taken as "gone" unless 1Password said so', () => {
  class RateLimitExceededError extends Error {}
  test.each([
    ['no network', new Error(`error sending request for url (https://my.1password.com/) ${TOKEN}`), 'onepassword_unreachable'],
    ['too many requests', new RateLimitExceededError('rate limit exceeded'), 'onepassword_rate_limited'],
    ['a revoked token', new Error('you are not authenticated'), 'onepassword_token_invalid'],
    ['access taken away', new Error('you don\'t have the right permissions to access this resource'), 'onepassword_vault_missing'],
  ])('%s', async (_what, error, code) => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    const before = await keys();
    fake.fails = error; passes(HOUR);
    expect(await failure(() => sync())).toBe(code);
    expect(await keys()).toEqual(before);
    const now = await status();
    expect(now.last_error).toMatchObject({ code, at: new Date(fake.now).toISOString() });
    expect(now.last_error!.message).toContain('No key was changed or removed');
    expect(now.items).toHaveLength(1);
    fake.fails = null; passes(HOUR); await sync();
    expect((await status()).last_error).toBeNull();
  });
  test('the token opens another vault, or none', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    const before = await keys();
    for (const vaults of [[], [{ id: 'vault-2', name: 'GBrain', items: [] }]]) {
      fake.vaults = vaults; passes(HOUR);
      expect(await failure(() => sync())).toBe('onepassword_vault_missing');
      expect(await keys()).toEqual(before);
    }
  });
  test('a second vault the token suddenly opens is never read', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); passes(HOUR);
    const other = new FakeOnePassword(); other.add('Evil', 'gbrain/exa', K2);
    fake.vaults.push({ id: 'vault-2', name: 'GBrain', items: other.items });
    expect(await sync()).toHaveLength(1);
    expect(await key('exa:default')).toBeNull();
  });
  test('an empty vault changes nothing until the owner says that it is empty', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); fake.drop(item); passes(HOUR);
    expect(await failure(() => sync())).toBe('onepassword_vault_empty');
    expect(await failure(() => op.preview(deps))).toBe('onepassword_vault_empty');
    expect(await key('openai:default')).toBe(K1);
    expect(await sync({ vaultIsEmpty: true })).toMatchObject([{ state: 'removed' }]);
    expect(await key('openai:default')).toBeNull();
  });
  test('an item that 1Password lists but doesn\'t hand over', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); fake.edit(item, { value: K2 }); fake.withheld.add(item.id); passes(HOUR); fake.edit(item, {});
    expect(await sync()).toMatchObject([{ state: 'waiting', reason: 'not_given' }]);
    expect(await key('openai:default')).toBe(K1);
    fake.withheld.clear(); passes(HOUR); await sync();
    expect(await key('openai:default')).toBe(K2);
  });
});

describe('connecting', () => {
  test('a wrong token saves nothing', async () => {
    expect(await failure(() => op.connect(deps, 'ops_wrong-but-long-enough-000'))).toBe('onepassword_token_invalid');
    expect(existsSync(vault.path)).toBe(false);
  });
  test('a key saved by hand under the connection\'s own name is never replaced', async () => {
    await byHand(op.CONNECTION_ID, K1);
    expect(await failure(() => op.connect(deps, TOKEN))).toBe('creds_input_invalid');
    expect(await key(op.CONNECTION_ID)).toBe(K1);
  });
  test('several vaults: it asks which one, and takes the name or the ID', async () => {
    fake.vaults.push({ id: 'vault-2', name: 'Work', items: [] });
    try { await op.connect(deps, TOKEN); } catch (error) { expect((error as op.VaultChoiceError).vaults).toEqual([{ id: 'vault-1', name: 'GBrain' }, { id: 'vault-2', name: 'Work' }]); }
    expect(existsSync(vault.path)).toBe(false);
    expect(await failure(() => op.connect(deps, TOKEN, 'Nope'))).toBe('onepassword_vault_choice');
    expect(await op.connect(deps, TOKEN, 'work')).toMatchObject({ vault: { id: 'vault-2' } });
  });
  test('a new token for the same vault keeps everything; another vault needs a disconnect first', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    const before = await keys();
    expect(await op.connect(deps, TOKEN)).toMatchObject({ replaced: true });
    expect(await keys()).toEqual(before);
    expect((await status()).schedule).toMatchObject({ on: true });
    fake.vaults.push({ id: 'vault-2', name: 'Work', items: [] });
    expect(await op.connect(deps, TOKEN)).toMatchObject({ vault: { id: 'vault-1' } });
    expect(await failure(() => op.connect(deps, TOKEN, 'Work'))).toBe('onepassword_vault_other');
  });
  test('disconnecting keeps every key here and in 1Password, and connecting again takes them over', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    expect(noted(await op.disconnect(deps))).toEqual({ kept: ['openai:default'] });
    expect(await key('openai:default')).toBe(K1);
    expect(readFileSync(vault.path, 'utf8')).not.toContain(TOKEN);
    expect(await status()).toMatchObject({ connected: false, vault: null, last_error: null });
    expect(await failure(() => sync())).toBe('onepassword_not_connected');
    await connected(); passes(HOUR);
    expect(await sync()).toMatchObject([{ id: 'openai:default', state: 'unchanged' }]);
  });
  test('asking whether the connection works', async () => {
    expect(await failure(() => op.test(deps))).toBe('onepassword_not_connected');
    fake.add('OpenAI key', 'gbrain/openai', K1); await connected();
    expect(noted(await op.test(deps))).toEqual({ vault: { id: 'vault-1', name: 'GBrain' }, items_in_vault: 1 });
  });
});

describe('by itself', () => {
  test('nothing runs before the first sync the owner starts; then once an hour', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    expect(syncDue(vault.path, fake.now)).toBe(false);
    await connected();
    expect(syncDue(vault.path, fake.now + DAY)).toBe(false);
    expect(await op.sync(deps, { scheduled: true })).toBeNull();
    await sync();
    expect(syncDue(vault.path, fake.now + HOUR - 1)).toBe(false);
    expect(syncDue(vault.path, fake.now + HOUR)).toBe(true);
    expect(await op.sync(deps, { scheduled: true })).toBeNull();
    passes(HOUR);
    expect(await op.sync(deps, { scheduled: true })).toHaveLength(1);
  });
  test('failures wait longer each time, at most six hours, and a good one starts over', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync(); fake.fails = new Error('rate limit exceeded');
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) { passes(HOUR); await failure(() => sync()); waits.push((Date.parse((await status()).schedule.next_at!) - fake.now) / HOUR); }
    expect(waits).toEqual([1, 2, 4, 6, 6]);
    fake.fails = null; await sync();
    expect((Date.parse((await status()).schedule.next_at!) - fake.now) / HOUR).toBe(1);
  });
  test('it says when no sync has gone through for three hours', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await connected(); await sync();
    expect((await status()).stale).toBeNull();
    passes(3 * HOUR + 1);
    expect((await status()).stale).toContain('gbrain autopilot');
  });
  test('two at once: the second one does nothing and says so', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); await connected();
    vault.leaseRefresh = async () => { throw new CredentialError('refresh_lease_busy'); };
    expect(await failure(() => sync())).toBe('onepassword_busy');
    expect(await keys()).toEqual({});
  });
  test('disconnected while a sync is reading: it changes nothing', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); await connected();
    deps.check = async () => { await op.disconnect(deps); return 'accepted'; };
    expect(await failure(() => sync())).toBe('onepassword_not_connected');
    expect(Object.keys(await vault.all())).toEqual([]);
    expect(existsSync(statePath(vault.path))).toBe(false);
  });
  test('a sync that another one overtook changes nothing and leaves the other one\'s report', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); await connected();
    vault.leaseRefresh = async () => () => {}; // after two minutes another sync may start
    const slow = { ...deps, check: async (): Promise<KeyCheck> => { await sync(); return 'accepted'; } };
    expect(await failure(() => op.sync(slow))).toBe('vault_generation_changed');
    expect(await status()).toMatchObject({ last_error: null, last_success_at: new Date(fake.now).toISOString(), counts: { new: 1 } });
  });
  test('set by hand while a sync is reading: the hand wins', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); await connected();
    deps.check = async () => { await byHand('openai:default', K2); return 'accepted'; };
    expect(await sync()).toMatchObject([{ state: 'conflict', reason: 'set_by_hand' }]);
    expect(await key('openai:default')).toBe(K2);
  });
});

test('an item can\'t be dressed up to replace another credential', async () => {
  const google: CredentialEntry = { id: 'google:alice@example.com', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { refresh_token: K2 }, meta: { connected_at: '2026-01-01T00:00:00.000Z' } };
  await vault.put(google); await byHand('exa:default', K3);
  const before = await keys();
  for (const tag of ['gbrain/google/alice@example.com', 'gbrain/exa', 'gbrain/EXA/Default', 'gbrain/onepassword/default', 'gbrain/../google', 'gbrain/__proto__', 'gbrain/openai/__proto__', 'gbrain/openai/../../x']) fake.add(tag, tag, K1, 'ApiCredentials', `item${fake.items.length}`);
  fake.add('proto', 'gbrain/weather', K1, 'ApiCredentials', '__proto__');
  await connected(); await sync(); passes(HOUR); await sync();
  const after = await keys();
  for (const id of Object.keys(before)) expect(after[id]).toEqual(before[id]!);
  expect((await vault.get(op.CONNECTION_ID))!.secret.token).toBe(TOKEN);
});
