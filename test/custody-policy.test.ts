/** The policy file, the SDK, and what the owner's commands say about access. */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openCredentials, type CredentialError } from '../src/core/custody/sdk.ts';
import { openVault } from '../src/core/creds/vault.ts';
import { __trustFoldersAboveForTest } from '../src/core/custody/native.ts';
import { __setAdministratorFolderForTest, readPolicy } from '../src/core/custody/policy.ts';
import { bundleOf, cleanMachines, findLeaks, machine, owner, piped, tree, type Answer, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const extra: string[] = [];
afterEach(() => { __trustFoldersAboveForTest(null); __setAdministratorFolderForTest(null); cleanMachines(); for (const path of extra.splice(0)) rmSync(path, { recursive: true, force: true }); });

const VALUE = 'synthetic value for a policy test';
async function ready(): Promise<{ m: Machine; key: string; file: string; policy: string }> {
  const m = machine(); __trustFoldersAboveForTest(m.root);
  const { key } = await m.init(), file = join(m.home, 'keys', 'one');
  mkdirSync(dirname(file), { mode: 0o700 }); writeFileSync(file, VALUE, { mode: 0o600 });
  return { m, key, file, policy: join(m.gbrain, 'custody-policy.yaml') };
}
const put = (m: Machine, id: string, value: string, more: string[] = []): Promise<Answer> => m.run(['put', id, '--type', 'secret_file', '--stdin', ...more], piped(value));
const GRANT = (id = 'one', path = '~/keys/one', actions = 'metadata, reference', principal = 'sdk:demo'): string => `  - principal: ${principal}\n    credentials:\n      - { id: ${id}, type: secret_file, source: { path: ${path} } }\n    actions: [${actions}]\n`;
const write = (path: string, ...grants: string[]): void => writeFileSync(path, `version: 1\ngrants:\n${grants.join('')}`, { mode: 0o600 });
const apply = async (m: Machine, args: string[], deps = {}): Promise<Answer> => { const plan = await m.run(args, deps); return plan.exit === 0 ? m.run([...args, '--apply', '--expect', plan.json.hash], deps) : plan; };

type Sdk = 'list' | 'status' | 'reference' | 'reload';
/** One SDK request as the program sees it: the answer, or the error's fields. */
const sdk = (m: Machine, what: Sdk, id = 'one', principal = 'sdk:demo'): Promise<any> => withEnv(m.env, async () => {
  try { const open = openCredentials({ principal: principal as 'sdk:demo' }); return await (what === 'list' || what === 'reload' ? open[what]() : open[what](id)); }
  catch (error) { const { name, code, message, why, fix, state } = error as CredentialError; return { name, code, message, why, fix, ...(state ? { state } : {}) }; }
});
const audit = (m: Machine): any[] => { const folder = join(m.gbrain, 'audit'); return (existsSync(folder) ? readdirSync(folder) : []).filter(name => name.startsWith('custody-')).flatMap(name => readFileSync(join(folder, name), 'utf8').trim().split('\n').map(line => JSON.parse(line))).filter(line => 'outcome' in line); };

describe('the policy file', () => {
  test('one mistake anywhere denies everything, and doctor names the line without repeating the text', async () => {
    const { m, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', join(m.home, 'keys', 'one')]);
    const good = `version: 1\ngrants:\n${GRANT()}`;
    writeFileSync(policy, good, { mode: 0o600 });
    expect(await sdk(m, 'list')).toEqual([{ id: 'one', type: 'secret_file', state: 'ready' }]);
    const wrong: Array<[string, string, number | null]> = [
      ['version: 2\n', 'unsupported_version', 1], ['', 'bad_yaml', 1], ['grants: []\n', 'unsupported_version', 1], ['- canary\n', 'bad_yaml', 1], [`${good}canary: 1\n`, 'unknown_field', 1],
      [good.replace('sdk:demo', '"*"'), 'wildcard', 3], [good.replace('sdk:demo', 'mcp:oauth_client:*'), 'wildcard', 3], [good.replace('sdk:demo', 'canary'), 'bad_principal', 3], [good.replace('sdk:demo', 'mcp:session:x'), 'bad_principal', 3],
      [good.replace('sdk:demo', 'mcp-stdio'), 'action_not_allowed', 6], [good.replace('sdk:demo', 'mcp:oauth_client:x'), 'action_not_allowed', 6], [good.replace('metadata, reference', '"*"'), 'wildcard', 6], [good.replace('metadata, reference', ''), 'action_not_allowed', 6], [good.replace('reference', 'release'), 'action_not_allowed', 6],
      [`version: 1\ngrants:\n  - principal: sdk:demo\n    credentials: ['*']\n    actions: [metadata]\n`, 'wildcard', 4], [good.replace('id: one', 'id: "*"'), 'wildcard', 5], [good.replace('id: one', 'id: Canary'), 'bad_credential', 5], [good.replace('secret_file', 'canary'), 'bad_credential', 5],
      [good.replace('~/keys/one', '~canary/keys/one'), 'bad_credential', 5], [good.replace('~/keys/one', '~/keys/../one'), 'bad_credential', 5], [good.replace('~/keys/one', 'keys/one'), 'bad_credential', 5], [good.replace('{ path: ~/keys/one }', '{ path: ~/keys/one, remote: canary }'), 'unknown_field', 5], [good.replace(', source: { path: ~/keys/one }', ''), 'bad_credential', 5],
      [`${good}    canary: 1\n`, 'unknown_field', 3], [`${good}    expires_at: 2027-01-31\n`, 'bad_expiry', 3], [`${good}    expires_at: 2027-13-31T00:00:00Z\n`, 'bad_expiry', 3], [`${good}    expires_at: 2027-02-29T00:00:00Z\n`, 'bad_expiry', 3], [`${good}    expires_at: 2027-01-31T00:00:00\n`, 'bad_expiry', 3],
      [`${good}creds_dir: ~/canary\n`, 'other_credentials_folder', 1], [`${good}  - principal: [unclosed\n`, 'bad_yaml', null], [good.replace('version: 1', 'version: 1\nversion: 1'), 'bad_yaml', null], [`x: &a [1]\n${good}`, 'unknown_field', 1],
      [`${good}${GRANT('two', '~/keys/two', 'canary')}`, 'action_not_allowed', 10], [`${good}#${'x'.repeat(1024 * 1024)}`, 'too_large', null],
    ];
    for (const [text, reason, line] of wrong) {
      writeFileSync(policy, text);
      const view = await withEnv(m.env, () => readPolicy());
      expect([text.slice(0, 300), view.problem?.reason, view.grants]).toEqual([text.slice(0, 300), reason as never, []]);
      if (line !== null) expect([reason, view.problem!.line]).toEqual([reason as never, line]);
      expect([await sdk(m, 'list'), (await sdk(m, 'reference')).code]).toEqual([[], 'credential_unavailable']);
      const { exit, json, out } = await m.run(['doctor']), found = json.findings.find((item: any) => item.code === 'custody_policy_invalid');
      expect([exit, found?.path, found?.line, /canary/i.test(out)]).toEqual([1, policy, view.problem!.line, false]);
      expect((await m.run(['list'])).json.credentials[0]).toMatchObject({ id: 'one', state: 'ready' });
    }
    writeFileSync(policy, `${good}creds_dir: ~/.gbrain/creds\n`);
    expect(await sdk(m, 'list')).toHaveLength(1);
  }, 120_000);

  test('a file that others can write, a link, another kind of file and an unreadable one count as wrong', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]);
    write(policy, GRANT());
    const real = join(m.gbrain, 'elsewhere.yaml');
    const broken: Array<[string, () => void, () => void]> = [
      ['unsafe_file', () => chmodSync(policy, 0o620), () => chmodSync(policy, 0o600)], ['unsafe_file', () => chmodSync(policy, 0o602), () => chmodSync(policy, 0o600)],
      ['unsafe_file', () => { renameSync(policy, real); symlinkSync(real, policy); }, () => { rmSync(policy); renameSync(real, policy); }],
      ['unsafe_file', () => { renameSync(policy, real); mkdirSync(policy); }, () => { rmSync(policy, { recursive: true }); renameSync(real, policy); }],
      ...(process.geteuid!() === 0 ? [] : [['unreadable', () => chmodSync(policy, 0), () => chmodSync(policy, 0o600)] as [string, () => void, () => void]]),
      ['missing', () => renameSync(policy, real), () => renameSync(real, policy)],
    ];
    for (const [reason, harm, mend] of broken) {
      harm();
      expect([(await withEnv(m.env, () => readPolicy())).problem?.reason, await sdk(m, 'list')]).toEqual([reason as never, []]);
      mend();
      expect(await sdk(m, 'list')).toHaveLength(1);
    }
    chmodSync(policy, 0o644);
    expect(await sdk(m, 'list')).toHaveLength(1);
  });

  test('where an administrator keeps the policy, nothing that the owner writes counts', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); await put(m, 'two', 'the second value', []);
    write(policy, GRANT());
    const folder = mkdtempSync(join(tmpdir(), 'custody-admin-')), theirs = join(folder, 'policy.yaml'); extra.push(folder); chmodSync(folder, 0o755);
    __setAdministratorFolderForTest({ path: folder, owner: process.geteuid!() });
    const now = async () => { const { json } = await m.run(['doctor']); return [json.policy_mode, json.findings.filter((item: any) => item.code === 'custody_policy_invalid').map((item: any) => item.path), await sdk(m, 'list')]; };
    expect(await now()).toEqual(['administrator-managed', [theirs], []]);
    writeFileSync(theirs, 'canary', { mode: 0o644 });
    expect(await now()).toEqual(['administrator-managed', [theirs], []]);
    write(theirs, GRANT('one', '~/keys/one', 'metadata')); chmodSync(theirs, 0o644);
    const narrow = ['administrator-managed', [], [{ id: 'one', type: 'secret_file', state: 'ready' }]];
    for (const change of [() => {}, () => write(policy, GRANT(), GRANT('one', '~/keys/one', 'metadata, reference', 'sdk:other')), () => writeFileSync(policy, 'canary'), () => rmSync(policy)]) {
      change();
      expect(await now()).toEqual(narrow);
      expect([(await sdk(m, 'reference')).code, await sdk(m, 'list', '', 'sdk:other')]).toEqual(['credential_unavailable', []]);
    }
    chmodSync(theirs, 0o666); expect((await now())[2]).toEqual([]); chmodSync(theirs, 0o644);
    chmodSync(folder, 0o777); expect(await now()).toEqual(['administrator-managed', [folder], []]); chmodSync(folder, 0o755);
    __setAdministratorFolderForTest({ path: folder, owner: process.geteuid!() + 1 }); expect((await now()).slice(0, 1).concat((await now())[2])).toEqual(['administrator-managed']);
    if (process.geteuid!() !== 0) {
      __setAdministratorFolderForTest({ path: folder, owner: process.geteuid!() });
      chmodSync(folder, 0); expect((await now()).slice(0, 1).concat((await now())[2])).toEqual(['administrator-managed']);
      // A folder that gbrain can't look into may hold the administrator's.
      __setAdministratorFolderForTest({ path: join(folder, 'inside'), owner: process.geteuid!() }); write(policy, GRANT());
      expect((await now()).slice(0, 1).concat((await now())[2])).toEqual(['administrator-managed']);
      chmodSync(folder, 0o755); expect((await now())[0]).toBe('owner-managed');
    }
    __setAdministratorFolderForTest(null);
    expect((await m.run(['status'])).json.policy_mode).toBe('owner-managed');
  }, 60_000);

  test('a grant follows the type and the file, not the name', async () => {
    const { m, file, policy } = await ready();
    const other = join(m.home, 'keys', 'other'); writeFileSync(other, VALUE, { mode: 0o600 });
    symlinkSync(join(m.home, 'keys'), join(m.home, 'same'));
    await put(m, 'one', VALUE, ['--source', file]);
    for (const [path, count] of [['~/keys/one', 1], [file, 1], ['~/same/one', 1], ['~/keys//one', 1], ['~/keys/other', 0], ['~/keys', 0]] as const) {
      write(policy, GRANT('one', path));
      expect([path, (await sdk(m, 'list')).length]).toEqual([path, count]);
    }
    writeFileSync(policy, `version: 1\ngrants:\n${GRANT().replace('secret_file', 'ssh_private_key')}`);
    expect(await sdk(m, 'list')).toEqual([]);
    const { json } = await m.run(['doctor']), differs = json.findings.find((item: any) => item.code === 'custody_grant_differs');
    expect(differs).toMatchObject({ id: 'one', path: policy });
    writeFileSync(policy, `version: 1\ngrants:\n${differs.snippet}\n`);
    expect(await sdk(m, 'list')).toHaveLength(1);

    // A new value in the same file keeps the grant. Another file under the same name loses it.
    writeFileSync(file, 'the rotated value');
    expect((await put(m, 'one', 'the rotated value', ['--replace', '--accept-loss'])).exit).toBe(0);
    expect(await sdk(m, 'list')).toHaveLength(1);
    await apply(m, ['remove', 'one', '--accept-loss']);
    expect(await sdk(m, 'list')).toEqual([]);
    await put(m, 'one', VALUE, ['--source', other]);
    expect(await sdk(m, 'list')).toEqual([]);
  });
});

describe('gbrain/credentials', () => {
  test('gives the place of a file that is ready, the state of any other, and nothing about what is not granted', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); await put(m, 'gone', 'the second value', ['--source', join(m.home, 'keys', 'gone')]); await put(m, 'no-file', 'the third value'); await put(m, 'hidden', 'the fourth value');
    write(policy, GRANT('one', '~/keys/one', 'metadata'));
    expect(await sdk(m, 'reference')).toMatchObject({ name: 'CredentialError', code: 'credential_unavailable' });
    write(policy, GRANT(), GRANT('gone', '~/keys/gone'), GRANT('hidden', '~/keys/hidden'));
    expect(await sdk(m, 'list')).toEqual([{ id: 'gone', type: 'secret_file', state: 'missing' }, { id: 'one', type: 'secret_file', state: 'ready' }]);
    expect(await sdk(m, 'reference')).toEqual({ kind: 'file', type: 'secret_file', path: file });
    expect(await sdk(m, 'status', 'gone')).toEqual({ id: 'gone', type: 'secret_file', state: 'missing' });
    const notReady = await sdk(m, 'reference', 'gone');
    expect(notReady).toMatchObject({ code: 'credential_not_ready', state: 'missing' });
    expect(notReady.fix).toContain('gbrain custody get gone --out');
    const refused = [];
    for (const id of ['hidden', 'no-file', 'never-stored', 'NOT an id', '../one', '']) for (const what of ['status', 'reference'] as const) refused.push(JSON.stringify(await sdk(m, what, id)));
    expect(new Set(refused).size).toBe(1);
    for (const item of [notReady, JSON.parse(refused[0]!)]) for (const field of ['code', 'why', 'fix', 'message']) expect([field, typeof item[field] === 'string' && item[field].length > 10]).toEqual([field, true]);
    expect(await sdk(m, 'reload')).toBeUndefined();
    expect(await sdk(m, 'list', '', 'sdk:other')).toEqual([]);
    for (const what of [await sdk(m, 'list'), await sdk(m, 'reference'), notReady]) expect(JSON.stringify(what)).not.toContain(VALUE);
  });

  test('taking a grant out, or its end, works on the next request of an open handle', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]);
    write(policy, GRANT());
    await withEnv(m.env, async () => {
      const open = openCredentials({ principal: 'sdk:demo' });
      expect(await open.list()).toHaveLength(1);
      write(policy, GRANT('two', '~/keys/two'));
      expect(await open.list()).toEqual([]);
      write(policy, `${GRANT()}    expires_at: ${new Date(Date.now() + 1_200).toISOString()}\n`);
      expect(await open.list()).toHaveLength(1);
      await Bun.sleep(1_300);
      expect(await open.list()).toEqual([]);
      await expect(open.reference('one')).rejects.toMatchObject({ code: 'credential_unavailable' });
      write(policy, `${GRANT()}    expires_at: 2999-01-31T00:00:00+02:00\n`);
      expect(await open.list()).toHaveLength(1);
      rmSync(policy);
      expect(await open.list()).toEqual([]);
    });
  });

  test('a link on the way counts only where nobody else can change it', async () => {
    const { m, file, policy } = await ready(), keys = dirname(file), shared = join(m.home, 'shared'), own = join(m.home, 'own');
    for (const folder of [shared, own]) mkdirSync(folder);
    symlinkSync(keys, join(shared, 'link')); symlinkSync(keys, join(own, 'link')); symlinkSync('../shared/link/', join(own, 'around')); symlinkSync(shared, join(own, 'up')); symlinkSync('up/../keys', join(own, 'back'));
    for (const [mode, open] of [[0o755, false], [0o777, true], [0o1777, true]] as const) {
      chmodSync(shared, mode);
      for (const [way, through] of [['shared/link', true], ['own/link', false], ['own/around', true], ['own/up/link', true], ['own//up//link/', true], ['own/back', true]] as const) {
        const path = `${m.home}/${way}/one`, name = `${way.replaceAll(/\W+/g, '-')}-${mode.toString(8)}${through}`.replace(/-+$/, ''), refused = open && through;
        const stored = await put(m, name, VALUE, ['--source', path]);
        expect([way, mode, stored.json.reason]).toEqual([way, mode, refused ? 'unsafe_permissions' : undefined]);
        if (!refused) { write(policy, GRANT(name, path)); expect((await sdk(m, 'list')).map((item: any) => item.state)).toEqual(['ready']); }
      }
    }
    // Stored while the way was safe. Another user could point the link somewhere else from now on.
    write(policy, GRANT('shared-link-755true', join(shared, 'link', 'one')));
    expect([(await sdk(m, 'list'))[0].state, (await sdk(m, 'reference', 'shared-link-755true')).code, (await m.run(['doctor'])).json.findings.find((item: any) => item.id === 'shared-link-755true')?.fix.includes(`The one to look at is ${shared},`)]).toEqual(['invalid', 'credential_not_ready', true]);
  }, 60_000);

  // The access time moves when a file is read, so an unmoved one shows that it wasn't.
  test('a file that breaks a rule is granted and invalid, and is never opened', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); write(policy, GRANT());
    const folder = dirname(file), aside = join(m.home, 'aside');
    const back = () => { rmSync(file, { recursive: true, force: true }); writeFileSync(file, VALUE, { mode: 0o600 }); };
    const harms: Array<[string, () => void, () => void]> = [
      ['unsafe_permissions', () => chmodSync(file, 0o622), back], ['unsafe_permissions', () => chmodSync(file, 0o640), back], ['unsafe_permissions', () => chmodSync(folder, 0o770), () => chmodSync(folder, 0o700)],
      ['unsafe_path', () => linkSync(file, aside), () => rmSync(aside)], ['unsafe_path', () => { renameSync(file, aside); symlinkSync(aside, file); }, () => { rmSync(aside); back(); }], ['unsafe_path', () => { rmSync(file); mkdirSync(file); }, back],
      ['too_large', () => writeFileSync(file, Buffer.alloc(2 * 1024 * 1024)), back], ['wrong_content', () => writeFileSync(file, ''), back],
      ['reserved_path', () => { renameSync(folder, `${folder}-x`); symlinkSync(m.keys, folder); renameSync(`${folder}-x/one`, join(m.keys, 'one')); }, () => { rmSync(join(m.keys, 'one')); rmSync(folder); mkdirSync(folder, { mode: 0o700 }); rmSync(`${folder}-x`, { recursive: true }); back(); }],
    ];
    for (const [reason, harm, mend] of harms) {
      harm();
      const mark = existsSync(file) ? readFileAtime(file) : null;
      expect([reason, await sdk(m, 'list'), (await sdk(m, 'reference')).code]).toEqual([reason, [{ id: 'one', type: 'secret_file', state: 'invalid' }], 'credential_not_ready']);
      if (mark !== null && !['too_large', 'wrong_content'].includes(reason)) expect([reason, readFileAtime(file)]).toEqual([reason, mark]);
      expect([reason, (await m.run(['status', 'one'])).json.reason, (await m.run(['doctor'])).json.findings.find((item: any) => item.id === 'one' && item.code === 'custody_not_ready')?.fix.length > 20]).toEqual([reason, reason, true]);
      mend();
      expect([reason, (await sdk(m, 'list'))[0].state]).toEqual([reason, 'ready']);
    }
    rmSync(m.keys, { recursive: true });
    expect([(await sdk(m, 'list'))[0].state, (await m.run(['status', 'one'])).json.reason]).toEqual(['invalid', 'machine_key_missing']);
  }, 60_000);

  test('the encrypted file decides what a name means, not the record beside it', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); await put(m, 'two', 'the second value', ['--source', join(m.home, 'keys', 'two')]);
    write(policy, GRANT('one', '~/keys/two'));
    const record = join(m.custody, 'state.json'), state = m.state(), one = state.credentials.find((item: any) => item.id === 'one');
    one.current.described_path = '~/keys/two'; writeFileSync(record, JSON.stringify(state));
    expect(await sdk(m, 'list')).toEqual([]);
    write(policy, GRANT());
    expect(await sdk(m, 'reference')).toEqual({ kind: 'file', type: 'secret_file', path: file });
    writeFileSync(join(m.creds, 'one.yaml.age'), readFileSync(join(m.creds, 'two.yaml.age')));
    expect([await sdk(m, 'list'), (await sdk(m, 'status')).code]).toEqual([[], 'credential_unavailable']);
  });

  test('a sign-in and a harness grant are named and never opened', async () => {
    const key = (await machine().init()).key, m = machine(); __trustFoldersAboveForTest(m.root);
    const made = await bundleOf(key, [{ id: 'mail', value: '', version: 'cu_0000000000000001', type: 'vault_ref' }, { id: 'bot', value: '', version: 'cu_0000000000000002', type: 'harness_grant' }]), bundle = join(m.root, 'b.age');
    writeFileSync(bundle, made.bytes);
    await apply(m, ['restore', bundle, '--recovery-key-stdin'], piped(key)); await apply(m, ['accept', 'mail', 'bot', '--owner-checked'], owner);
    writeFileSync(join(m.gbrain, 'custody-policy.yaml'), 'version: 1\ngrants:\n  - principal: sdk:demo\n    credentials:\n      - { id: mail, type: vault_ref, source: { vault: synthetic } }\n      - { id: bot, type: harness_grant, source: { harness: openclaw, grant: synthetic } }\n    actions: [metadata, reference]\n');
    expect(await sdk(m, 'list')).toEqual([{ id: 'bot', type: 'harness_grant', state: 'external' }, { id: 'mail', type: 'vault_ref', state: 'missing' }]);
    expect(await sdk(m, 'reference', 'bot')).toEqual({ kind: 'harness', harness: 'openclaw', grant: 'synthetic', state: 'external' });
    const entry = (expiry?: string) => ({ id: 'synthetic', provider: 'synthetic', kind: 'api_key', client_ref: { client_id: '', client_id_type: 'synthetic' }, secret: { api_key: 'synthetic-sign-in-value', ...(expiry ? { expiry } : {}) }, meta: { connected_at: '2026-01-01T00:00:00Z' } });
    for (const [expiry, state] of [['2020-01-01T00:00:00Z', 'expired'], [undefined, 'ready']] as const) {
      await withEnv(m.env, () => openVault().put(entry(expiry) as never));
      expect(await sdk(m, 'status', 'mail')).toMatchObject({ state });
      expect((await m.run(['list'])).json.credentials.map((row: any) => [row.id, row.state])).toEqual([['bot', 'external'], ['mail', state]]);
      expect((await sdk(m, 'reference', 'mail'))[state === 'ready' ? 'credential_id' : 'code']).toBe(state === 'ready' ? 'synthetic' : 'credential_not_ready');
    }
    expect(findLeaks(join(m.gbrain, 'audit'), [Buffer.from('synthetic-sign-in-value')])).toEqual([]);
  });

  test('each request is written down first, with nothing that a program typed', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); write(policy, GRANT());
    await sdk(m, 'list'); await sdk(m, 'status'); await sdk(m, 'reference'); await sdk(m, 'status', 'typed-canary'); await sdk(m, 'reference', `AGE-SECRET-KEY-1${'X'.repeat(50)}`); await sdk(m, 'reload'); await sdk(m, 'list', '', 'sdk:other');
    for (const name of ['sdk:Typed Canary\n', 'mcp-stdio', 'sdk:', `sdk:${'x'.repeat(1_000_000)}`, null, 7]) expect((await sdk(m, 'list', '', name as string)).code).toBe('custody_input_invalid');
    const lines = audit(m);
    expect(lines.map(line => [line.principal, line.action, line.id, line.outcome])).toEqual([
      ['sdk:demo', 'metadata', null, 'allowed'], ['sdk:demo', 'metadata', 'one', 'allowed'], ['sdk:demo', 'reference', 'one', 'allowed'], ['sdk:demo', 'metadata', 'unknown', 'denied'], ['sdk:demo', 'reference', 'unknown', 'denied'], ['sdk:demo', 'reload', null, 'allowed'], ['sdk:other', 'metadata', null, 'denied'],
      ...Array(6).fill(['sdk:unknown', 'open', null, 'denied']),
    ]);
    const folder = join(m.gbrain, 'audit'), aside = join(m.gbrain, 'audit-aside');
    renameSync(folder, aside); writeFileSync(folder, '');
    expect([(await sdk(m, 'list')).code, (await sdk(m, 'reference')).code, (await sdk(m, 'list', '', 'bad')).code]).toEqual(Array(3).fill('custody_audit_unavailable'));
    rmSync(folder); renameSync(aside, folder);
    expect(await sdk(m, 'reference')).toMatchObject({ kind: 'file' });
  });
});

/** A read moves the access time only when it is older than the last change, so put it there first. */
function readFileAtime(path: string): number { utimesSync(path, 1, 2_000_000_000); return statSync(path).atimeMs; }

describe('what the owner sees and decides', () => {
  test('put --source names a file that programs read, and never changes it', async () => {
    const { m, file } = await ready();
    const before = tree(dirname(file));
    expect((await put(m, 'one', VALUE, ['--source', file])).exit).toBe(0);
    expect((await m.run(['list'])).json.credentials[0]).toMatchObject({ source: '~/keys/one', state: 'ready', live: 'plaintext' });
    const other = await put(m, 'two', 'another value here', ['--source', file]);
    expect([other.json.code, other.json.reason]).toEqual(['custody_input_invalid', 'value_differs']);
    for (const source of [m.keys, join(m.gbrain, 'x'), join(m.root, 'recovery.key')]) expect([source, (await put(m, 'two', 'another value here', ['--source', source])).json.reason]).toEqual([source, 'reserved_path']);
    chmodSync(file, 0o644); expect((await put(m, 'two', VALUE, ['--source', file])).json.reason).toBe('unsafe_permissions'); chmodSync(file, 0o600);
    // A replacement keeps the file it was stored for, and waits until that file holds the new value.
    expect((await put(m, 'one', 'the new value here', ['--replace', '--accept-loss'])).json.reason).toBe('value_differs');
    expect((await put(m, 'one', VALUE, ['--replace', '--accept-loss', '--source', '~/keys/two'])).json.field).toBe('source');
    expect(m.state().credentials.map((entry: any) => [entry.id, entry.previous.length])).toEqual([['one', 0]]);
    expect(tree(dirname(file))).toBe(before);
    writeFileSync(file, 'the new value here');
    expect((await put(m, 'one', 'the new value here', ['--replace', '--accept-loss'])).exit).toBe(0);
    expect((await put(m, 'later', 'not there yet', ['--source', '~/keys/later'])).exit).toBe(0);
    expect((await m.run(['status', 'later'])).json.state).toBe('missing');
    expect(existsSync(join(m.home, 'keys', 'later'))).toBe(false);
  });

  test('the first credential with a file is checked against the folders of pages like every later one', async () => {
    const { m } = await ready(), pages = join(m.home, 'pages'), file = join(pages, 'one');
    mkdirSync(pages, { mode: 0o700 }); writeFileSync(file, VALUE, { mode: 0o600 });
    writeFileSync(join(m.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(m.gbrain, 'brain') }), { mode: 0o600 });
    const args = ['--type', 'secret_file', '--stdin', '--source', file];
    const at = (paths: () => Array<{ local_path: string }>) => ({ ...piped(VALUE), openEngine: async () => ({ executeRaw: async () => paths(), disconnect: async () => {} }) as never });
    for (const id of ['one', 'two']) {
      const done = await m.run(['put', id, ...args], at(() => [{ local_path: pages }]));
      expect([id, done.exit, done.json.reason]).toEqual([id, 2, 'reserved_path']);
    }
    expect(m.state().credentials).toEqual([]);
    const unknown = await m.run(['put', 'one', ...args], at(() => { throw new Error('no answer'); }));
    expect([unknown.exit, unknown.json.reason]).toEqual([0, undefined]);
    expect(unknown.json.notices.map((notice: { code: string }) => notice.code)).toContain('custody_sources_unknown');
  });

  test('doctor prints a grant that works as it stands', async () => {
    const { m, file, policy } = await ready();
    await put(m, 'one', VALUE, ['--source', file]); await put(m, 'no-file', 'the second value');
    const before = tree(m.gbrain);
    const done = await m.run(['doctor', '--grant', 'one', '--principal', 'sdk:demo']);
    expect(done.json).toMatchObject({ ok: true, policy_mode: 'owner-managed', policy_path: policy });
    expect(tree(m.gbrain)).toBe(before);
    writeFileSync(policy, `version: 1\ngrants:\n${done.json.snippet}\n`);
    expect(await sdk(m, 'reference')).toMatchObject({ kind: 'file', path: file });
    for (const [args, field] of [[['--grant', 'one'], 'principal'], [['--principal', 'sdk:demo'], 'grant'], [['--grant', 'one', '--principal', 'typed-canary'], 'principal'], [['--grant', 'no-file', '--principal', 'sdk:demo'], 'grant']] as const) {
      const wrong = await m.run(['doctor', ...args]);
      expect([wrong.json.code, wrong.json.field, wrong.out.includes('typed-canary')]).toEqual(['custody_input_invalid', field, false]);
    }
    expect((await m.run(['doctor', '--grant', 'other', '--principal', 'mcp-stdio'])).json.code).toBe('custody_not_found');
  });

  test('a restored credential that the policy already grants opens only when the owner says so', async () => {
    const key = (await machine().init()).key, made = await bundleOf(key, [{ id: 'one', value: VALUE, version: 'cu_0000000000000001', path: '~/keys/one' }, { id: 'two', value: 'the second value', version: 'cu_0000000000000002' }]);
    const fresh = async () => {
      const m = machine(); __trustFoldersAboveForTest(m.root);
      const bundle = join(m.root, 'b.age'), policy = join(m.gbrain, 'custody-policy.yaml'); writeFileSync(bundle, made.bytes); mkdirSync(m.gbrain, { mode: 0o700 });
      return { m, bundle, policy };
    };
    const none = await fresh();
    expect((await none.m.run(['restore', none.bundle, '--recovery-key-stdin'], piped(key))).json.granted).toEqual([]);
    await apply(none.m, ['restore', none.bundle, '--recovery-key-stdin'], piped(key));
    expect(await sdk(none.m, 'list')).toEqual([]);
    await apply(none.m, ['accept', 'one', '--owner-checked'], owner);
    expect(await sdk(none.m, 'list')).toEqual([]);

    const { m, bundle, policy } = await fresh(); write(policy, GRANT());
    const restore = ['restore', bundle, '--recovery-key-stdin'], plan = await m.run(restore, piped(key));
    expect([plan.json.granted, plan.json.notices.map((item: any) => item.code).includes('custody_already_granted')]).toEqual([['one'], true]);
    expect((await m.run([...restore, '--apply', '--expect', plan.json.hash], piped(key))).exit).toBe(0);
    expect(await sdk(m, 'list')).toEqual([]);
    const accept = ['accept', 'one', 'two', '--owner-checked'], shown = await m.run(accept);
    expect(shown.json.credentials.map((row: any) => row.existing_grant)).toEqual([['sdk:demo metadata,reference'], null]);
    expect((await m.text(accept)).out).toContain('opens it at once to: sdk:demo metadata,reference');
    let asked = 0;
    const refused = await m.run([...accept, '--apply', '--expect', shown.json.hash], { person: true, ask: async () => { asked++; return 'yes'; } });
    expect([refused.json.code, refused.json.reason, asked, m.state().credentials]).toEqual(['custody_input_invalid', 'existing_grant', 0, []]);
    const allow = [...accept, '--allow-existing-grant'];
    expect((await m.run([...allow, '--apply', '--expect', shown.json.hash], owner)).json.code).toBe('custody_preview_changed');

    // The yes is for these programs only. One more in the file takes it back.
    const second = (await m.run(allow)).json.hash, wide = [GRANT(), GRANT('one', '~/keys/one', 'metadata', 'mcp-stdio')];
    let question = '';
    const changed = await m.run([...allow, '--apply', '--expect', second], { person: true, ask: async text => { question = text; write(policy, ...wide); return 'yes'; } });
    expect([changed.json.code, m.state().credentials, await sdk(m, 'list')]).toEqual(['custody_preview_changed', [], []]);
    expect(question).toContain('This opens it at once to: sdk:demo metadata,reference');
    writeFileSync(policy, 'canary');
    expect([(await m.run(allow)).json.code, (await m.run(accept)).json.code]).toEqual(['custody_policy_invalid', 'custody_policy_invalid']);
    write(policy, GRANT());
    expect((await apply(m, allow, owner)).exit).toBe(0);
    expect(await sdk(m, 'status')).toMatchObject({ state: 'missing' });
  }, 60_000);
});
