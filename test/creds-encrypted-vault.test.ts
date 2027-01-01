/**
 * The encrypted `credentials.json`: moving there and back keeps every entry, an interrupted move loses nothing, and the
 * file opens again after a changed or lost machine key. Made-up keys, throwaway homes; no provider is called.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import * as atomic from '../src/core/atomic-write.ts';
import { savedKeyReason, savedKeysRevision, savedKeyStatuses, savedProviderKeys } from '../src/core/ai/saved-provider-keys.ts';
import { atomicStagingPath } from '../src/core/atomic-write.ts';
import * as seals from '../src/core/creds/vault-seal.ts';
import { parseSealedVault } from '../src/core/creds/vault-seal.ts';
import { readCredential } from '../src/core/custody/entries.ts';
import { newIdentity } from '../src/core/custody/envelope.ts';
import { custodyDirs, withStoreLock } from '../src/core/custody/state.ts';
import { savedKeysProblem } from '../src/core/creds/vault-custody.ts';
import { FileVaultBackend, parseVaultFile, withVaultLockAsync } from '../src/core/creds/vault.ts';
import { cleanMachines, machine, owner, piped, type Machine } from './helpers/custody-home.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = 'fake-encrypted-openai-key-000000';
const REFRESH = 'fake-encrypted-refresh-token-111111';
const at = '2026-01-01T00:00:00.000Z';
/** As an older gbrain left it: two kinds of entries, client records, generations of removed ones, unusual spacing. */
const OLD = JSON.stringify({
  version: 2,
  clients: [{ provider: 'google', client_id: 'fake-client', client_secret: 'fake-client-secret-222', account: 'alice@example.com' }],
  credentials: {
    'openai:default': { id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at, grant_generation: 4, use_allowed_at: at, label: 'Wörk "key" $1' } },
    'google:alice@example.com': { id: 'google:alice@example.com', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { access_token: 'fake-access-333', refresh_token: REFRESH, expiry: at }, meta: { connected_at: at, account: 'alice@example.com', client_id: 'fake-client', grant_generation: 2 } },
  },
  grant_generations: { 'openai:default': 4, 'google:alice@example.com': 2, 'exa:default': 7 },
}, null, 3) + '\n\n';

beforeEach(__resetMountedBrainForTests);
afterEach(cleanMachines);

const file = (m: Machine) => join(m.gbrain, 'credentials.json');
const raw = (m: Machine) => readFileSync(file(m), 'utf8');
const encrypted = (m: Machine) => parseSealedVault(raw(m)) !== null;
const vault = (m: Machine) => new FileVaultBackend(file(m));
function withOldFile(): Machine {
  const m = machine();
  mkdirSync(m.gbrain, { recursive: true, mode: 0o700 });
  writeFileSync(file(m), OLD, { mode: 0o600 });
  return m;
}
async function confirmed(m: Machine): Promise<string> {
  const { key, keyFile } = await m.init();
  rmSync(keyFile);
  const done = await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
  expect(done.json).toMatchObject({ ok: true, confirmed: true });
  return key;
}
async function creds(m: Machine, ...args: string[]): Promise<{ exit: number; out: string }> {
  let out = '';
  const exit = await withEnv(m.env, () => executeCreds(args, { vault: vault(m), stdout: text => { out += text; }, stderr: text => { out += text; } }));
  return { exit, out };
}
const inEnv = <T>(m: Machine, run: () => T | Promise<T>) => withEnv({ ...m.env, GBRAIN_BRAIN_ID: undefined }, async () => run());
const everything = async (m: Machine) => ({ entries: await Promise.all((await vault(m).list()).map(e => vault(m).get(e.id))), clients: await vault(m).listClients('google') });
/** No file under the gbrain folder may hold a saved value in the clear. */
function readable(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => { const path = join(folder, name); return statSync(path).isFile() && [KEY, REFRESH, 'fake-client-secret-222'].some(value => readFileSync(path).includes(value)); });
}

describe('moving to the encrypted file and back', () => {
  test('confirming the recovery key encrypts the file, and decrypt writes the same bytes back', async () => {
    const m = withOldFile();
    const before = await everything(m);
    const { key, keyFile } = await m.init();
    expect(raw(m)).toBe(OLD);
    expect((await creds(m, 'encrypt')).out).toContain('no recovery key is confirmed');
    expect(raw(m)).toBe(OLD);
    rmSync(keyFile);
    const done = await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    expect(done.json.notices.map((n: { code: string }) => n.code)).toContain('custody_saved_keys_encrypted');
    expect(JSON.parse(raw(m)).version).toBe(4);
    expect(statSync(file(m)).mode & 0o777).toBe(0o600);
    expect(readable(m.gbrain)).toEqual([]);
    expect(await everything(m)).toEqual(before);
    expect(() => parseVaultFile(raw(m))).toThrow('Unsupported credentials.json version: 4');

    writeFileSync(`${file(m)}.readable`, '{}'); // left by a decrypt that was stopped
    await creds(m, 'encrypt');
    expect(existsSync(`${file(m)}.readable`)).toBe(false);

    const back = await creds(m, 'decrypt');
    expect(back.exit).toBe(0);
    expect(raw(m)).toBe(OLD);
    expect(back.out).not.toContain(KEY);
  });

  test('a file that 0.60.875.0 wrote keeps everything saved about its 18 entries, through encryption and later saves', async () => {
    const m = machine();
    mkdirSync(m.gbrain, { recursive: true, mode: 0o700 });
    const old = readFileSync(join(import.meta.dir, 'fixtures', 'credentials-0.60.875.json'), 'utf8');
    writeFileSync(file(m), old, { mode: 0o600 });
    const entries: Array<{ id: string; meta: Record<string, unknown> }> = Object.values(JSON.parse(old).credentials);
    expect(entries.filter(entry => ['url', 'username', 'title', 'saved_as'].every(field => typeof entry.meta[field] === 'string'))).toHaveLength(18);
    const now = async () => Promise.all(entries.map(entry => vault(m).get(entry.id)));
    await confirmed(m);
    expect(encrypted(m)).toBe(true);
    expect(await now()).toEqual(entries as never);
    expect((await creds(m, 'decrypt')).exit).toBe(0);
    expect(raw(m)).toBe(old);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    await vault(m).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at } });
    expect(await now()).toEqual(entries as never);
    expect(await vault(m).delete('exa:default')).toBe(true);
    expect((await creds(m, 'decrypt')).exit).toBe(0);
    expect(JSON.parse(raw(m)).credentials).toEqual(JSON.parse(old).credentials);
  });

  test('stays unencrypted after decrypt until the owner asks again, also when a key is confirmed or saved', async () => {
    const m = withOldFile();
    const key = await confirmed(m);
    await creds(m, 'decrypt');
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key));
    await vault(m).upsertGrant({ entry: { ...(await vault(m).get('openai:default'))!, id: 'exa:default', provider: 'exa' } });
    expect(encrypted(m)).toBe(false);
    expect((await creds(m, 'encrypt', '--json')).out).toContain('"status": "encrypted"');
    expect(encrypted(m)).toBe(true);
  });

  test('every kind of write keeps the file encrypted and its generations counting', async () => {
    const m = withOldFile();
    await confirmed(m);
    const v = vault(m);
    const entry = (await v.get('openai:default'))!;
    expect((await v.upsertGrant({ entry: { ...entry, id: 'exa:default', provider: 'exa' } })).meta.grant_generation).toBe(8);
    expect((await v.upsertGrant({ entry, expectedGeneration: 4 })).meta.grant_generation).toBe(5);
    await expect(v.upsertGrant({ entry, expectedGeneration: 4 })).rejects.toMatchObject({ code: 'vault_generation_changed' });
    await v.casUpdateTokens('google:alice@example.com', 2, { secret: { access_token: 'fake-access-444' }, meta: {} });
    await v.setProviderKeyUse('openai:default', false);
    expect(await v.delete('exa:default')).toBe(true);
    await Promise.all(Array.from({ length: 8 }, (_, i) => vault(m).put({ ...entry, id: `extra-${i}:default`, provider: `extra-${i}` })));
    expect(encrypted(m)).toBe(true);
    expect(readable(m.gbrain)).toEqual([]);
    expect((await v.list()).length).toBe(10);
    expect((await v.get('google:alice@example.com'))!.secret).toEqual({ access_token: 'fake-access-444', refresh_token: REFRESH, expiry: at });
  });

  test('a service sign-in is never in the clear, and keeps the newest refresh token when two programs refresh it at once', async () => {
    const m = withOldFile();
    await confirmed(m);
    const id = 'linear:alice@example.com';
    const service = { service_url: 'https://mcp.example.com/mcp', token_endpoint: 'https://auth.example.com/token', token_endpoint_auth_methods: ['client_secret_post'], resource: 'https://mcp.example.com' };
    const entry = { id, provider: 'linear', kind: 'oauth2' as const, client_ref: 'byo' as const, secret: { access_token: 'fake-service-access-0', refresh_token: 'fake-service-refresh-0', expiry: at }, meta: { connected_at: at, account: 'alice@example.com', client_id: 'fake-registration', scopes: ['read'], service_login: service } };
    const saved = await vault(m).commitGrant({ entry, client: { provider: 'linear', client_id: 'fake-registration', client_secret: 'fake-service-secret', account: 'alice@example.com', created_at: at }, expectedGeneration: null });
    const inTheClear = () => ['fake-service-', 'service_login', 'auth.example.com', REFRESH].filter(value => raw(m).includes(value));
    expect(encrypted(m)).toBe(true);
    expect(inTheClear()).toEqual([]);
    expect(await vault(m).get(id)).toEqual(saved);
    expect((await vault(m).getClientById('linear', 'fake-registration', 'alice@example.com'))?.client_secret).toBe('fake-service-secret');

    // Every refresh token works once, as with a service that replaces it at each use.
    const program = join(m.gbrain, '..', 'refresh.ts');
    writeFileSync(program, `import { FileVaultBackend } from ${JSON.stringify(join(import.meta.dir, '../src/core/creds/vault.ts'))};
const v = new FileVaultBackend(${JSON.stringify(file(m))}), id = ${JSON.stringify(id)};
for (let i = 0; i < 5; i++) {
  const release = await v.leaseRefresh(id, ${saved.meta.grant_generation});
  try {
    const now = (await v.get(id)).secret.refresh_token, next = 'fake-service-refresh-' + (Number(now.split('-').pop()) + 1);
    await Bun.sleep(5);
    await v.casUpdateTokens(id, ${saved.meta.grant_generation}, { secret: { access_token: next.replace('refresh', 'access'), refresh_token: next }, meta: { last_refresh_ok_at: new Date().toISOString() } });
    console.log(now);
  } finally { release(); }
}
`);
    const runs = [0, 1].map(() => Bun.spawn(['bun', program], { env: { ...process.env, ...m.env } as Record<string, string>, stdout: 'pipe', stderr: 'pipe' }));
    const used = await Promise.all(runs.map(async run => { const [out, err, code] = [await new Response(run.stdout).text(), await new Response(run.stderr).text(), await run.exited]; expect({ code, err }).toEqual({ code: 0, err: '' }); return out.trim().split('\n'); }));
    expect(used.flat().sort()).toEqual(Array.from({ length: 10 }, (_, i) => `fake-service-refresh-${i}`));
    const after = (await vault(m).get(id))!;
    expect(after.secret).toEqual({ access_token: 'fake-service-access-10', refresh_token: 'fake-service-refresh-10', expiry: at });
    expect(after.meta).toMatchObject({ ...saved.meta, service_login: service });
    expect(inTheClear()).toEqual([]);

    expect(await vault(m).disconnectAccountWithEntry(id, 'linear', 'alice@example.com', true, saved.meta.grant_generation)).toMatchObject({ disconnected: true, purgedClient: true });
    expect(await vault(m).get(id)).toBeNull();
    expect((await vault(m).get('google:alice@example.com'))!.secret.refresh_token).toBe(REFRESH);
  }, 60_000);

  test('a first save after setup is encrypted from the start, and nothing changes without setup', async () => {
    const m = machine();
    await confirmed(m);
    await vault(m).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at } });
    expect(encrypted(m)).toBe(true);
    expect((await vault(m).get('exa:default'))!.secret.token).toBe(KEY);

    const plain = machine();
    await vault(plain).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at } });
    expect(JSON.parse(raw(plain)).version).toBe(1);
    await plain.init();
    await vault(plain).put({ id: 'exa:work', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at } });
    expect(JSON.parse(raw(plain)).version).toBe(1);
  });

  test('an interruption before the rename leaves the old file, and the next try finishes', async () => {
    const m = withOldFile();
    const { key, keyFile } = await m.init();
    rmSync(keyFile);
    const real = atomic.atomicWriteFileSync;
    const stop = spyOn(atomic, 'atomicWriteFileSync').mockImplementation(((path: string, ...rest: [string]) => {
      if (path === file(m)) throw new Error('the computer stopped here');
      return real(path, ...rest);
    }) as typeof real);
    try {
      const done = await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
      expect(done.json.notices.map((n: { code: string }) => n.code)).toContain('custody_saved_keys_not_encrypted');
    } finally { stop.mockRestore(); }
    expect(raw(m)).toBe(OLD);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    expect(encrypted(m)).toBe(true);
    await creds(m, 'decrypt');
    expect(raw(m)).toBe(OLD);
  });
});

describe('a change that lost the vault lock while the computer slept', () => {
  /** Lets another program take the lock and save, at the moment the change is about to replace the file. */
  async function overtaken(m: Machine, theirs: string, change: () => Promise<unknown>): Promise<unknown> {
    const real = atomic.atomicWriteFileSync;
    let slept = false;
    const pause = spyOn(atomic, 'atomicWriteFileSync').mockImplementation(((path: string, ...rest: [string]) => {
      if (path === file(m) && !slept) {
        slept = true;
        writeFileSync(`${file(m)}.lock`, JSON.stringify({ pid: process.pid, nonce: 'another-program', at: Date.now() }));
        writeFileSync(file(m), theirs, { mode: 0o600 });
      }
      return real(path, ...rest);
    }) as typeof real);
    try { return await change().then(() => 'saved', (error: { code?: string }) => error.code); } finally {
      pause.mockRestore();
      expect(slept).toBe(true);
      rmSync(`${file(m)}.lock`, { force: true });
    }
  }

  test('writes nothing over what was saved in between, encrypted or not', async () => {
    const m = withOldFile();
    const newer = OLD.replace(REFRESH, 'fake-newer-refresh');
    const { key, keyFile } = await m.init();
    rmSync(keyFile);
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    const before = raw(m);
    const entry = (await vault(m).get('google:alice@example.com'))!;
    await vault(m).put({ ...entry, secret: { refresh_token: 'fake-newer-refresh' } });
    const theirs = raw(m);
    writeFileSync(file(m), before);

    expect(await overtaken(m, theirs, () => inEnv(m, () => vault(m).put({ ...entry, id: 'google:bob@example.com' })))).toBe('vault_lock_busy');
    expect(raw(m)).toBe(theirs);
    writeFileSync(file(m), before);
    expect(await overtaken(m, theirs, () => inEnv(m, () => vault(m).decrypt()))).toBe('vault_lock_busy');
    expect(raw(m)).toBe(theirs);
    expect(existsSync(`${file(m)}.readable`)).toBe(false);

    expect((await creds(m, 'decrypt')).exit).toBe(0);
    writeFileSync(file(m), OLD);
    expect(await overtaken(m, newer, () => inEnv(m, () => vault(m).encrypt('asked')))).toBe('vault_lock_busy');
    expect(raw(m)).toBe(newer);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    expect((await vault(m).get('google:alice@example.com'))!.secret.refresh_token).toBe('fake-newer-refresh');
    expect(readdirSync(m.gbrain).filter(name => name.includes('.tmp.'))).toEqual([]);
  });

  /** Lets another program take the lock right after the change has read the file. */
  async function overtakenAfterReading(m: Machine, theirs: string, readableToo: boolean, change: () => Promise<unknown>): Promise<unknown> {
    const real = seals.parseSealedVault;
    let slept = false;
    const pause = spyOn(seals, 'parseSealedVault').mockImplementation(text => {
      const parsed = real(text);
      if (!slept) {
        slept = true;
        rmSync(`${file(m)}.lock`);
        writeFileSync(file(m), theirs, { mode: 0o600 });
        if (readableToo) writeFileSync(`${file(m)}.readable`, '{}');
        writeFileSync(`${file(m)}.tmp.00000000-0000-4000-8000-000000000000`, 'a save under way');
      }
      return parsed;
    });
    try { return await inEnv(m, change).then(done => done, (error: { code?: string }) => error.code); } finally { pause.mockRestore(); }
  }

  test('encrypt neither claims success nor undoes a decrypt that came in between', async () => {
    const m = withOldFile();
    await confirmed(m);
    const sealed = raw(m);
    const untouched = () => readdirSync(m.gbrain).filter(name => /\.(readable|tmp\.)/.test(name)).length;
    expect(await overtakenAfterReading(m, OLD, true, () => vault(m).encrypt('asked'))).toBe('vault_lock_busy');
    expect({ raw: raw(m), untouched: untouched() }).toEqual({ raw: OLD, untouched: 2 });
    expect(await overtakenAfterReading(m, OLD, true, () => vault(m).encrypt('asked'))).toBe('vault_lock_busy');
    expect({ raw: raw(m), untouched: untouched() }).toEqual({ raw: OLD, untouched: 2 });
    writeFileSync(file(m), '');
    expect(await overtakenAfterReading(m, OLD, true, () => vault(m).encrypt('asked'))).toBe('vault_lock_busy');
    expect(untouched()).toBe(2);
    expect(sealed).not.toBe(OLD);
  });

  test('a refreshed token is kept when the file was encrypted in between', async () => {
    const m = withOldFile();
    await confirmed(m);
    const sealed = raw(m);
    expect((await creds(m, 'decrypt')).exit).toBe(0);
    let slept = false;
    const meta = { get last_refresh_ok_at() {
      if (!slept) { slept = true; rmSync(`${file(m)}.lock`); writeFileSync(file(m), sealed); rmSync(`${file(m)}.readable`); }
      return at;
    } };
    await inEnv(m, () => vault(m).casUpdateTokens('google:alice@example.com', 2, { secret: { refresh_token: 'fake-rotated' }, meta }));
    expect(slept).toBe(true);
    expect(encrypted(m)).toBe(true);
    expect((await vault(m).get('google:alice@example.com'))!.secret.refresh_token).toBe('fake-rotated');
  });

  test('custody does not remove the key of a file that was encrypted in between', async () => {
    const m = withOldFile();
    await confirmed(m);
    expect((await creds(m, 'decrypt')).exit).toBe(0);
    const { hash } = (await m.run(['remove', 'saved-keys', '--accept-loss'])).json;
    let removing!: ReturnType<Machine['run']>;
    await inEnv(m, () => withStoreLock(custodyDirs(m.gbrain), async () => {
      removing = m.run(['remove', 'saved-keys', '--accept-loss', '--apply', '--expect', hash]);
      while (!existsSync(`${file(m)}.lock`)) await Bun.sleep(5);
      await Bun.sleep(300);
      rmSync(`${file(m)}.lock`);
      expect(await vault(m).encrypt('asked')).toBe('encrypted');
    }));
    expect((await removing).exit).not.toBe(0);
    expect(encrypted(m)).toBe(true);
    expect(m.state().credentials.map((entry: { id: string }) => entry.id)).toContain('saved-keys');
    expect((await creds(m, 'encrypt')).exit).toBe(0);
  });

  test('a refreshed token is saved on top of what was saved in between', async () => {
    const m = withOldFile();
    await confirmed(m);
    const before = raw(m);
    await vault(m).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: 'fake-in-between' }, meta: { connected_at: at } });
    const theirs = raw(m);
    writeFileSync(file(m), before);
    const change = async () => {
      const save = vault(m).casUpdateTokens('google:alice@example.com', 2, { secret: { refresh_token: 'fake-rotated' }, meta: {} });
      setTimeout(() => rmSync(`${file(m)}.lock`, { force: true }), 200);
      return save;
    };
    expect(await overtaken(m, theirs, () => inEnv(m, change))).toBe('saved');
    expect((await vault(m).get('google:alice@example.com'))!.secret.refresh_token).toBe('fake-rotated');
    expect((await vault(m).get('exa:default'))!.secret.token).toBe('fake-in-between');
    expect(encrypted(m)).toBe(true);
  });
});

test('a sign-in to a remote brain with that name is neither encrypted nor written over', async () => {
  const m = withOldFile();
  const theirs = JSON.stringify({ version: 1, mcp_url: 'https://brain.example.com/mcp', issuer_url: 'https://brain.example.com', client_id: 'fake-client', client_secret: 'fake-secret', clients: [], credentials: {} });
  writeFileSync(file(m), theirs);
  await confirmed(m);
  expect((await creds(m, 'encrypt')).exit).toBe(1);
  await expect(vault(m).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at } })).rejects.toThrow('remote brain');
  expect(raw(m)).toBe(theirs);
});

test('a stop after the key was stored is no choice for a readable file: the next save or confirmation finishes it', async () => {
  for (const finish of ['save', 'confirm'] as const) {
    const m = withOldFile();
    const { key, keyFile } = await m.init();
    rmSync(keyFile);
    const real = atomic.atomicWriteFileSync;
    const stop = spyOn(atomic, 'atomicWriteFileSync').mockImplementation(((path: string, ...rest: [string]) => {
      if (path === file(m)) throw new Error('the computer stopped here');
      return real(path, ...rest);
    }) as typeof real);
    try { await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key)); } finally { stop.mockRestore(); }
    expect(m.state().credentials.map((c: { id: string }) => c.id)).toEqual(['saved-keys']);
    expect(raw(m)).toBe(OLD);
    const codes = async () => (await m.run(['doctor'])).json.findings.map((item: { code: string }) => item.code);
    expect(await codes()).toContain('custody_saved_keys_unencrypted');
    if (finish === 'save') await vault(m).setProviderKeyUse('openai:default', false);
    else await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    expect(encrypted(m)).toBe(true);
    expect(await codes()).not.toContain('custody_saved_keys_unencrypted');
    await creds(m, 'decrypt');
    expect(await codes()).not.toContain('custody_saved_keys_unencrypted');
  }
});

test('readable copies that a killed write left are gone once the file is encrypted', async () => {
  const m = withOldFile();
  const own = atomicStagingPath(file(m)), moved = atomicStagingPath(join(m.root, 'elsewhere', 'credentials.json')).split('/').at(-1)!, other = atomicStagingPath(join(m.gbrain, 'config.json'));
  writeFileSync(own, OLD.slice(0, 900));
  writeFileSync(join(m.gbrain, moved), JSON.stringify(JSON.parse(OLD), null, 2).slice(0, 900)); // a part, from before the folder moved
  writeFileSync(`${file(m)}.tmp.${crypto.randomUUID()}`, OLD.slice(0, 900));
  writeFileSync(other, '{"engine":"pglite"}');
  await confirmed(m);
  expect(readable(m.gbrain)).toEqual([]);
  expect(existsSync(other)).toBe(true);
  writeFileSync(atomicStagingPath(file(m)), OLD);
  await vault(m).setProviderKeyUse('openai:default', false);
  expect(readable(m.gbrain)).toEqual([]);
});

test('decrypt never writes readable keys where Git would commit them', async () => {
  const m = withOldFile();
  await confirmed(m);
  const sealed = raw(m);
  for (const args of [['init', '-q'], ['add', '-f', '.gbrain/credentials.json']]) expect(Bun.spawnSync(['git', ...args], { cwd: m.home, env: { PATH: process.env.PATH!, HOME: m.home } }).exitCode).toBe(0);
  const done = await creds(m, 'decrypt');
  expect(done.exit).toBe(2);
  expect(done.out).toContain('Git');
  expect(raw(m)).toBe(sealed);
  expect(readable(m.gbrain)).toEqual([]);
});

test('a damaged store of encrypted credentials does not stop saves into a readable file', async () => {
  const m = withOldFile();
  await confirmed(m);
  await creds(m, 'decrypt');
  rmSync(`${file(m)}.readable`);
  writeFileSync(join(m.custody, 'state.json'), '{');
  const found = (await m.run(['doctor'])).json;
  expect(found.findings.map((item: { code: string }) => item.code)).toEqual(['custody_state_unusable']);
  await vault(m).casUpdateTokens('google:alice@example.com', 2, { secret: { access_token: 'fake-access-444' }, meta: {} });
  expect((await vault(m).get('google:alice@example.com'))!.secret.access_token).toBe('fake-access-444');
  expect(encrypted(m)).toBe(false);
});

test('a first save that cannot be encrypted changes nothing, the record of used keys included', async () => {
  const m = machine();
  await confirmed(m);
  rmSync(m.keys, { recursive: true });
  await expect(vault(m).put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: at, use_allowed_at: at } })).rejects.toMatchObject({ code: 'vault_key_unavailable' });
  expect(readdirSync(m.gbrain).filter(name => /credentials\.json$|used/.test(name))).toEqual([]);
});

/** A home whose settings name a storage folder, and the credentials in every backup there. */
function withStorage(): { m: Machine; storage: string; held: (key: string) => Promise<string[]> } {
  const m = machine(), storage = join(m.root, 'storage');
  mkdirSync(m.gbrain, { recursive: true, mode: 0o700 });
  writeFileSync(join(m.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', localPath: storage, bucket: 'fake' } }), { mode: 0o600 });
  const held = async (key: string) => {
    const names: string[] = [];
    for (const name of existsSync(storage) ? readdirSync(storage, { recursive: true, encoding: 'utf8' }).filter(item => item.endsWith('.age')) : []) {
      const plan = (await machine().run(['restore', join(storage, name), '--recovery-key-stdin'], piped(key))).json;
      names.push(...JSON.stringify([plan.new, plan.existing]).match(/saved-keys/g) ?? []);
    }
    return names;
  };
  return { m, storage, held };
}
const exa = { id: 'exa:default', provider: 'exa', kind: 'api_key' as const, client_ref: 'byo' as const, secret: { token: KEY }, meta: { connected_at: at } };

test('a new key in the store is backed up to the storage that is set up, also after a failure', async () => {
  const { m, storage, held } = withStorage();
  const key = await confirmed(m);
  rmSync(storage, { recursive: true, force: true });
  writeFileSync(storage, 'not a folder');
  await withEnv(m.env, () => vault(m).put(exa));
  expect(encrypted(m)).toBe(true);
  expect(JSON.parse((await creds(m, 'encrypt', '--json')).out)).toEqual({ ok: true, status: 'already_encrypted', key_backup: 'failed' });
  rmSync(storage);
  await withEnv(m.env, () => vault(m).put(exa));
  expect((await held(key)).length).toBeGreaterThan(0);
  expect(existsSync(`${file(m)}.unbacked`)).toBe(false);
});

test('a backup into storage on this computer is not reported as one that is away from it', async () => {
  const { m, held } = withStorage();
  await withEnv(m.env, () => vault(m).put(exa));
  const key = await confirmed(m);
  expect(existsSync(`${file(m)}.unbacked`)).toBe(true);
  const said = (await creds(m, 'encrypt')).out;
  expect(said).toContain('The only backup of the key that opens them is on this computer.');
  expect((await held(key)).length).toBeGreaterThan(0);
  expect(existsSync(`${file(m)}.unbacked`)).toBe(false);
  writeFileSync(`${file(m)}.unbacked`, '');
  expect(JSON.parse((await creds(m, 'encrypt', '--json')).out).key_backup).toBe('exported');
});

test('a backup that went through without the key does not count', async () => {
  const { m, storage, held } = withStorage();
  const key = await confirmed(m);
  rmSync(storage, { recursive: true, force: true });
  writeFileSync(storage, 'not a folder');
  await withEnv(m.env, () => vault(m).put(exa));
  rmSync(storage);
  const copy = readdirSync(m.creds, { recursive: true, encoding: 'utf8' }).map(name => join(m.creds, name)).find(path => path.includes('saved-keys') && statSync(path).isFile())!;
  const bytes = readFileSync(copy);
  rmSync(copy);
  await withEnv(m.env, () => vault(m).put(exa));
  expect(await held(key)).toEqual([]);
  expect(existsSync(`${file(m)}.unbacked`)).toBe(true);
  writeFileSync(copy, bytes, { mode: 0o600 });
  await withEnv(m.env, () => vault(m).put(exa));
  expect((await held(key)).length).toBeGreaterThan(0);
  expect(existsSync(`${file(m)}.unbacked`)).toBe(false);
});

test('a stop between storing the key and the backup is made up for by the next save', async () => {
  const { m, held } = withStorage();
  const key = await confirmed(m);
  writeFileSync(file(m), OLD, { mode: 0o600 });
  const real = atomic.atomicWriteFileSync;
  const stop = spyOn(atomic, 'atomicWriteFileSync').mockImplementation(((path: string, ...rest: [string]) => {
    if (path === file(m)) throw new Error('the computer stopped here');
    return real(path, ...rest);
  }) as typeof real);
  try { await expect(withEnv(m.env, () => vault(m).put(exa))).rejects.toThrow('stopped here'); } finally { stop.mockRestore(); }
  expect(await held(key)).toEqual([]);
  await withEnv(m.env, () => vault(m).put(exa));
  expect(encrypted(m)).toBe(true);
  expect((await held(key)).length).toBeGreaterThan(0);
});

test('the keys of one gbrain folder never go to the storage of another', async () => {
  const one = withStorage(), other = withStorage();
  await confirmed(one.m);
  await withEnv(other.m.env, () => vault(one.m).put(exa));
  expect(encrypted(one.m)).toBe(true);
  expect(existsSync(other.storage)).toBe(false);
  expect(existsSync(`${file(one.m)}.unbacked`)).toBe(true);
});

describe('the keys that open it', () => {
  test('a new machine key, a lost one and a new recovery key all leave the saved keys usable', async () => {
    const m = withOldFile();
    const key = await confirmed(m);
    const before = await everything(m);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });

    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });

    rmSync(m.keys, { recursive: true });
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({}); expect(savedKeyStatuses()[0]!.state).toBe('unreadable'); });
    await expect(vault(m).list()).rejects.toMatchObject({ code: 'vault_key_unavailable' });
    const locked = raw(m);
    await expect(vault(m).put((before.entries[1])!)).rejects.toMatchObject({ code: 'vault_key_unavailable' });
    expect(raw(m)).toBe(locked);

    const samePath = await m.run(['machine-key', 'new', '--machine-key', m.state().machine_key.path, '--recovery-key-stdin'], piped(key));
    expect(samePath.json).toMatchObject({ code: 'custody_destination_unsafe', message: expect.stringContaining('its disk just isn\'t there') });
    expect(raw(m)).toBe(locked);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });
    const next = join(m.root, 'recovery-2.key');
    expect((await m.run(['recovery', 'rotate', '--recovery-out', next], owner)).exit).toBe(0);
    const second = readFileSync(next, 'utf8').trim();
    rmSync(m.keys, { recursive: true });
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(second))).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
  });

  /** A key file that the host put there, and the gbrain folder as it was before the move. */
  async function hostFile(m: Machine) {
    const before = join(m.root, 'copy-before'), path = join(m.root, 'host', 'machine.key');
    cpSync(m.gbrain, before, { recursive: true });
    mkdirSync(join(m.root, 'host'), { mode: 0o700 });
    writeFileSync(path, `${await newIdentity()}\n`, { mode: 0o600 });
    return { before, path, old: m.state().machine_key as { id: string; path: string } };
  }

  test('the store moves to a key file of the host without the recovery key, and a copy from before opens nothing later', async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m);
    const host = await hostFile(m), stolen = (await readCredential(custodyDirs(host.before), 'saved-keys', { version: null, previous: false }, null)).value;
    const done = await m.run(['machine-key', 'new', '--machine-key', host.path], { person: false });
    expect(done.json).toMatchObject({ ok: true, machine_key: { path: host.path }, previous_id: host.old.id, damaged: [] });
    expect([m.state().machine_key.path, existsSync(host.old.path)]).toEqual([host.path, true]);
    expect(done.json.notices).toContainEqual(expect.objectContaining({ code: 'custody_old_machine_key_file', detail: { path: host.old.path } }));

    expect(() => seals.openWithKey(parseSealedVault(raw(m))!, stolen)).toThrow();
    const host2 = readFileSync(host.path);
    rmSync(host.path);
    await expect(vault(m).list()).rejects.toMatchObject({ code: 'vault_key_unavailable' }); // the old key file alone
    writeFileSync(host.path, host2, { mode: 0o600 });
    rmSync(host.old.path);
    expect(await everything(m)).toEqual(before);
    expect(await inEnv(m, () => savedKeysProblem(file(m)))).toBeNull();

    rmSync(host.path);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
  });

  test('without a working machine key or an existing file, a move still needs the recovery key and changes nothing', async () => {
    const m = withOldFile(); await confirmed(m);
    const host = await hostFile(m), sealed = raw(m), state = JSON.stringify(m.state());
    const none = await m.run(['machine-key', 'new', '--machine-key', join(m.root, 'host', 'none.key')], { person: false });
    expect([none.exit === 0, none.json.code]).toEqual([false, 'custody_recovery_key_required']);
    expect(none.json.message).toContain('There is no file at');
    writeFileSync(join(m.root, 'host', 'text'), 'not a key\n', { mode: 0o600 });
    expect((await m.run(['machine-key', 'new', '--machine-key', join(m.root, 'host', 'text')], { person: false })).exit).not.toBe(0);
    rmSync(host.old.path);
    expect((await m.run(['machine-key', 'new', '--machine-key', host.path], { person: false })).exit).not.toBe(0);
    expect([raw(m), JSON.stringify(m.state())]).toEqual([sealed, state]);
  });

  test('a backup that gbrain cannot see is called an unconfirmed backup of something encrypted', async () => {
    const m = withOldFile(); await confirmed(m);
    expect((await m.run(['backup', '--out', join(m.root, 'moved-away.age')])).exit).toBe(0);
    const status = (await m.run(['status'])).json;
    expect([status.unprotected, status.invalid, status.backup_not_confirmed]).toEqual([1, 0, [{ id: 'saved-keys', reason: 'custody_backup_location_unknown', fix: expect.stringContaining('It is encrypted; only its backup is not confirmed.') }]]);
  });

  test('a file that is readable during the move does not get the old key when it is encrypted later', async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m), host = await hostFile(m);
    const stolen = (await readCredential(custodyDirs(host.before), 'saved-keys', { version: null, previous: false }, null)).value;
    expect((await creds(m, 'decrypt')).exit).toBe(0);
    expect((await m.run(['machine-key', 'new', '--machine-key', host.path], { person: false })).exit).toBe(0);
    expect(encrypted(m)).toBe(false);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    expect(() => seals.openWithKey(parseSealedVault(raw(m))!, stolen)).toThrow();
    expect(await everything(m)).toEqual(before);

    const sealed = raw(m), state = JSON.stringify(m.state()), recovery = join(m.root, 'host', 'recovery');
    writeFileSync(recovery, `${key}\n`, { mode: 0o600 });
    for (const path of [recovery, host.path]) expect((await m.run(['machine-key', 'new', '--machine-key', path], { person: false })).exit).not.toBe(0);
    expect([raw(m), JSON.stringify(m.state())]).toEqual([sealed, state]);
  });

  test('a backup from before a move still brings back a credential that was removed since', async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m), bundle = join(m.root, 'before-move.age');
    expect((await m.run(['put', 'server.token', '--type', 'secret_file', '--stdin'], piped('made-up-token'))).exit).toBe(0);
    expect((await m.run(['backup', '--out', bundle])).exit).toBe(0);
    for (const name of ['first', 'second']) {
      const path = join(m.root, `${name}.key`);
      writeFileSync(path, `${await newIdentity()}\n`, { mode: 0o600 });
      expect((await m.run(['machine-key', 'new', '--machine-key', path], { person: false })).exit).toBe(0);
    }
    const removal = ['remove', 'server.token', '--accept-loss'], preview = (await m.run(removal, owner)).json;
    expect((await m.run([...removal, '--apply', '--expect', preview.hash], owner)).exit).toBe(0);
    const inUse = m.state().credentials.find((entry: { id: string }) => entry.id === 'saved-keys');

    const restore = ['restore', bundle, '--recovery-key-stdin'], plan = (await m.run(restore, piped(key))).json;
    expect([plan.conflicts, plan.existing, plan.new]).toEqual([[], ['saved-keys'], ['server.token']]);
    expect((await m.run([...restore, '--apply', '--expect', plan.hash], piped(key))).exit).toBe(0);
    expect(m.state().unverified.map((record: { id: string }) => record.id)).toEqual(['server.token']);
    expect(m.state().credentials.find((entry: { id: string }) => entry.id === 'saved-keys')).toEqual(inUse);
    expect(await everything(m)).toEqual(before);
  });

  test('a move that stops between its steps loses nothing, and the next one finishes', async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m), host = await hostFile(m);
    const real = atomic.atomicWriteFileSync;
    const cut = spyOn(atomic, 'atomicWriteFileSync').mockImplementation((path, ...rest) => { if (path === file(m)) throw new Error('stopped'); return real(path, ...rest); });
    try { expect((await m.run(['machine-key', 'new', '--machine-key', host.path], { person: false })).exit).not.toBe(0); } finally { cut.mockRestore(); }
    expect(m.state().credentials.find((entry: { id: string }) => entry.id === 'saved-keys').previous).toHaveLength(1);
    expect(await everything(m)).toEqual(before);

    const aside = readFileSync(host.old.path);
    rmSync(host.old.path);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
    writeFileSync(host.old.path, aside, { mode: 0o600 });
    expect((await m.run(['machine-key', 'new', '--machine-key', host.path], { person: false })).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
    expect(m.state().machine_key.path).toBe(host.path);
  });

  test('after several moves a copy of the file from before the first one still opens, also in a store restored from a backup', async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m), first = raw(m);
    for (let move = 1; move <= 3; move++) {
      const old = m.state().machine_key.path, path = join(m.root, `host${move}.key`);
      writeFileSync(path, `${await newIdentity()}\n`, { mode: 0o600 });
      expect((await m.run(['machine-key', 'new', '--machine-key', path], { person: false })).exit).toBe(0);
      rmSync(old);
    }
    const bundle = join(m.root, 'moved.age'), latest = raw(m);
    const { bundle_sha256 } = (await m.run(['backup', '--out', bundle])).json;
    writeFileSync(file(m), first);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
    expect(parseSealedVault(raw(m))!.key_id).toBe(parseSealedVault(latest)!.key_id);

    const b = machine(), restore = ['restore', bundle, '--recovery-key-stdin'];
    const plan = (await b.run(restore, piped(key))).json;
    expect((await b.run([...restore, '--apply', '--expect', plan.hash], piped(key))).exit).toBe(0);
    for (const choice of [[], ...b.state().unverified.filter((record: { role: string }) => record.role === 'previous').map((record: { version_id: string }) => ['--version', record.version_id])]) {
      const accept = ['accept', 'saved-keys', ...choice, '--bundle-sha256', bundle_sha256], preview = (await b.run(accept)).json;
      expect((await b.run([...accept, '--apply', '--expect', preview.hash], owner)).exit).toBe(0);
      if (choice.length > 0) continue;
      const path = join(b.root, 'host.key'); // the older keys still wait for their owner
      writeFileSync(path, `${await newIdentity()}\n`, { mode: 0o600 });
      expect((await b.run(['machine-key', 'new', '--machine-key', path], { person: false })).exit).toBe(0);
    }
    writeFileSync(file(b), first, { mode: 0o600 });
    expect((await creds(b, 'encrypt')).exit).toBe(0);
    expect(await everything(b)).toEqual(before);
  });

  const changeBytes = (m: Machine) => { const sealed = JSON.parse(raw(m)), at = sealed.body[60]; writeFileSync(file(m), JSON.stringify({ ...sealed, body: `${sealed.body.slice(0, 60)}${at === 'A' ? 'B' : 'A'}${sealed.body.slice(61)}` })); };
  for (const [name, damage, renewed] of [
    ['the stored key is missing', (m: Machine) => rmSync(join(m.gbrain, 'creds', 'saved-keys.yaml.age')), false],
    ['credentials.json has changed bytes', changeBytes, true],
    ['a field of credentials.json is gone', (m: Machine) => { const { locked_key: _gone, ...rest } = JSON.parse(raw(m)); writeFileSync(file(m), JSON.stringify(rest)); }, true],
    ['credentials.json is cut short', (m: Machine) => writeFileSync(file(m), raw(m).slice(0, 200)), true],
  ] as const) test(`when ${name}, a move needs the recovery key, says to keep the old key file, and closes later saves to an old copy`, async () => {
    const m = withOldFile(), key = await confirmed(m), before = await everything(m), host = await hostFile(m), intact = raw(m);
    const stolen = (await readCredential(custodyDirs(host.before), 'saved-keys', { version: null, previous: false }, null)).value;
    damage(m);
    const sealed = raw(m), state = JSON.stringify(m.state()), move = ['machine-key', 'new', '--machine-key', host.path];
    expect((await m.run(move, { person: false })).exit).not.toBe(0);
    expect([raw(m), JSON.stringify(m.state())]).toEqual([sealed, state]);
    const done = await m.run([...move, '--recovery-key-stdin'], piped(key));
    expect([done.exit, m.state().machine_key.path, raw(m)]).toEqual([0, host.path, sealed]);
    const notices: Array<{ code: string; message: string }> = done.json.notices;
    expect(notices.some(notice => notice.code === 'custody_saved_keys_not_renewed')).toBe(!renewed);
    expect(notices.find(notice => notice.code === 'custody_old_machine_key_file')!.message).toContain('Keep it: credentials.json can still need it.');
    if (!renewed) return expect(await everything(m)).toEqual(before); // with the old key file
    for (const oldKeyFile of ['there', 'gone']) {
      writeFileSync(file(m), intact);
      if (oldKeyFile === 'gone') rmSync(host.old.path);
      await vault(m).put(before.entries[1]!); // a save renews it too, without gbrain creds encrypt
      expect(await everything(m)).toEqual(before);
      expect(() => seals.openWithKey(parseSealedVault(raw(m))!, stolen)).toThrow();
    }
    writeFileSync(file(m), intact);
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    expect(await everything(m)).toEqual(before);
    expect(() => seals.openWithKey(parseSealedVault(raw(m))!, stolen)).toThrow();
  });

  test('a running process sees the key again as soon as the machine key is back', async () => {
    const m = withOldFile();
    await confirmed(m);
    await inEnv(m, () => {
      const revision = savedKeysRevision();
      cpSync(m.keys, `${m.keys}-away`, { recursive: true });
      rmSync(m.keys, { recursive: true });
      expect(savedKeysRevision()).not.toBe(revision);
      expect(savedProviderKeys()).toEqual({});
      cpSync(`${m.keys}-away`, m.keys, { recursive: true });
      expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY });
    });
  });

  test('a restored key opens nothing until its owner accepts it', async () => {
    const a = withOldFile();
    const key = await confirmed(a);
    const before = await everything(a);
    const bundle = join(a.root, 'backup.age');
    const { bundle_sha256 } = (await a.run(['backup', '--out', bundle])).json;

    const b = machine();
    const restore = ['restore', bundle, '--recovery-key-stdin'];
    const plan = (await b.run(restore, piped(key))).json;
    expect((await b.run([...restore, '--apply', '--expect', plan.hash], piped(key))).exit).toBe(0);
    copyFileSync(file(a), file(b));
    rmSync(a.keys, { recursive: true }); // the other computer's key isn't here
    await expect(vault(b).list()).rejects.toThrow('gbrain custody accept saved-keys');
    await inEnv(b, () => { expect(savedProviderKeys()).toEqual({}); });

    const accept = ['accept', 'saved-keys', '--bundle-sha256', bundle_sha256];
    const preview = (await b.run(accept)).json;
    expect((await b.run([...accept, '--apply', '--expect', preview.hash], owner)).exit).toBe(0);
    await inEnv(b, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });
    expect(await everything(b)).toEqual(before);
  });

  test('custody neither replaces nor removes the key while the file needs it', async () => {
    const m = withOldFile();
    await confirmed(m);
    expect((await m.run(['put', 'saved-keys', '--type', 'secret_file', '--stdin', '--replace'], piped('another-value'))).exit).not.toBe(0);
    expect((await m.run(['remove', 'saved-keys', '--accept-loss'])).json.message).toContain('would lose them');
    await creds(m, 'decrypt');
    const preview = (await m.run(['remove', 'saved-keys', '--accept-loss'])).json;
    expect(preview).toMatchObject({ ok: true, preview: true });
    const apply = ['remove', 'saved-keys', '--accept-loss', '--apply', '--expect', preview.hash];
    writeFileSync(file(m), '{"version": 4, "bo'); // cut off: it can't show that the key is unused
    expect((await m.run(apply)).json.message).toContain('would lose them');
    writeFileSync(file(m), OLD);
    const [encrypting, removing] = await Promise.all([creds(m, 'encrypt'), m.run(apply)]);
    const stored = m.state().credentials.length;
    expect([encrypting.exit, removing.exit, encrypted(m), stored]).toEqual(removing.exit === 0 ? [encrypting.exit, 0, stored === 1, stored] : [0, 2, true, 1]);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });
  });

  test('the key of another file can be removed, so the right one can come back', async () => {
    const m = withOldFile(), other = withOldFile();
    await confirmed(m);
    await confirmed(other);
    writeFileSync(file(m), raw(other));
    rmSync(other.keys, { recursive: true });
    expect((await creds(m, 'encrypt')).out).toContain('another file');
    const preview = (await m.run(['remove', 'saved-keys', '--accept-loss'])).json;
    expect((await m.run(['remove', 'saved-keys', '--accept-loss', '--apply', '--expect', preview.hash])).json).toMatchObject({ ok: true });
  });

  test('doctor still names every other problem when the file is damaged', async () => {
    const m = withOldFile();
    await confirmed(m);
    writeFileSync(file(m), JSON.stringify({ ...JSON.parse(raw(m)), body: '' }));
    rmSync(m.keys, { recursive: true });
    const codes = (await m.run(['doctor'])).json.findings.map((item: { code: string }) => item.code);
    expect(codes).toContain('custody_saved_keys_locked');
    expect(codes).toContain('custody_machine_key_missing');
  });

  test('a machine key that changed without the file is named by doctor and repaired by encrypt', async () => {
    const m = withOldFile();
    const key = await confirmed(m);
    const stale = raw(m);
    await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key));
    writeFileSync(file(m), stale); // as after a stop between the two
    for (const name of readdirSync(m.keys)) if (join(m.keys, name) !== m.state().machine_key.path) rmSync(join(m.keys, name));
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({}); expect(savedKeyReason(savedKeyStatuses()[0]!)).toContain('gbrain creds encrypt'); });
    expect((await m.run(['doctor'])).json.findings.map((item: { code: string }) => item.code)).toContain('custody_saved_keys_locked');
    expect((await creds(m, 'encrypt')).exit).toBe(0);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });
    expect((await m.run(['doctor'])).json.findings.map((item: { code: string }) => item.code)).not.toContain('custody_saved_keys_locked');
  });

  /** Runs a custody command while another program holds the vault lock, so the command can't change the file. */
  const whileBusy = async (m: Machine, args: string[], deps: Parameters<Machine['run']>[1]) => {
    let free!: () => void;
    const busy = withVaultLockAsync(file(m), () => new Promise<void>(resolve => { free = resolve; }));
    try { return await m.run(args, deps); } finally { free(); await busy; }
  };
  const codes = async (m: Machine): Promise<string[]> => (await m.run(['doctor'])).json.findings.map((item: { code: string }) => item.code);
  const openedWith = (m: Machine) => parseSealedVault(raw(m))!.machine_key.id;

  test('a new machine key the file was not told about is named by doctor, and the next save uses it', async () => {
    const m = withOldFile();
    const key = await confirmed(m);
    const old = openedWith(m);
    const done = await whileBusy(m, ['machine-key', 'new', '--recovery-key-stdin'], piped(key));
    expect(done.json.notices.map((n: { code: string }) => n.code)).toContain('custody_saved_keys_not_encrypted');
    expect(openedWith(m)).toBe(old);
    expect(await codes(m)).toContain('custody_saved_keys_old_machine_key');
    expect((await m.run(['status', '--require-protected'])).json.unprotected).toContainEqual({ id: 'saved-keys', reason: 'custody_saved_keys_old_machine_key' });
    await vault(m).put(exa);
    expect(openedWith(m)).toBe(m.state().machine_key.id);
    expect(openedWith(m)).not.toBe(old);
    expect(await codes(m)).not.toContain('custody_saved_keys_old_machine_key');
  }, 30_000);

  for (const [how, act] of [
    ['the next save', async (m: Machine) => { await vault(m).put(exa); }],
    ['a backup', async (m: Machine) => { expect((await m.run(['backup', '--out', join(m.root, 'later.age')])).json.entries).toBe(1); }],
    ['removing the old store', async (m: Machine) => {
      const name = readdirSync(m.gbrain).find(item => item.startsWith('custody.old-'))!.replace(/^custody\.old-/, '');
      const [set] = (await m.run(['status', '--require-protected'])).json.old_stores.filter((item: { name: string }) => item.name.includes(name));
      const preview = (await m.run(['remove', '--old-set', set.name, '--accept-loss'])).json;
      expect((await m.run(['remove', '--old-set', set.name, '--accept-loss', '--apply', '--expect', preview.hash])).json).toMatchObject({ ok: true });
    }],
  ] as const) test(`a store that was started over without the file gets its key back with ${how}, so the recovery key opens it`, async () => {
    const m = withOldFile();
    const key = await confirmed(m);
    const done = await whileBusy(m, ['init', '--start-over', '--use-existing', '--recovery-key-stdin'], { ...owner, ...piped(key) });
    expect(done.json).toMatchObject({ ok: true, confirmed: true });
    expect(m.state().credentials).toEqual([]);
    expect(await codes(m)).toContain('custody_saved_keys_not_stored');
    expect((await m.run(['status', '--require-protected'])).json.unprotected).toEqual([{ id: 'saved-keys', reason: 'custody_saved_keys_not_stored' }]);
    await act(m);
    expect(m.state().credentials.map((c: { id: string }) => c.id)).toEqual(['saved-keys']);
    expect(await codes(m)).not.toContain('custody_saved_keys_not_stored');
    rmSync(m.keys, { recursive: true });
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).exit).toBe(0);
    expect((await vault(m).get('openai:default'))!.secret.token).toBe(KEY);
  }, 30_000);

  test('starting the store over keeps the saved keys readable and stores their key again', async () => {
    const m = withOldFile();
    await confirmed(m);
    const next = join(m.root, 'fresh.key');
    expect((await m.run(['init', '--start-over', '--recovery-out', next], owner)).exit).toBe(0);
    expect(m.state().credentials.map((c: { id: string }) => c.id)).toEqual(['saved-keys']);
    const fresh = readFileSync(next, 'utf8').trim();
    rmSync(m.keys, { recursive: true });
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(fresh))).exit).toBe(0);
    expect((await vault(m).get('openai:default'))!.secret.token).toBe(KEY);
  });
});

test('changed or cut-off bytes are refused, named without a key, and never written over', async () => {
  const m = withOldFile();
  await confirmed(m);
  const good = raw(m), parsed = JSON.parse(good);
  const flip = (text: string) => { const bytes = Buffer.from(text, 'base64'); bytes[bytes.length - 1]! ^= 1; return bytes.toString('base64'); };
  for (const bad of [{ ...parsed, body: flip(parsed.body) }, { ...parsed, body: '' }, { ...parsed, key_id: 'vk_0000000000000000' }, { ...parsed, body: parsed.locked_key }].map(item => JSON.stringify(item))) {
    writeFileSync(file(m), bad);
    const error = await vault(m).delete('openai:default').then(() => null, (e: Error) => e);
    expect(error).toMatchObject({ code: 'vault_key_unavailable' });
    expect(String(error)).not.toContain(KEY);
    expect(raw(m)).toBe(bad);
    expect((await creds(m, 'decrypt')).exit).toBe(1);
    expect(raw(m)).toBe(bad);
    await inEnv(m, () => { expect(savedProviderKeys()).toEqual({}); });
  }
  writeFileSync(file(m), JSON.stringify({ ...parsed, locked_key: flip(parsed.locked_key) }));
  expect((await creds(m, 'encrypt')).exit).toBe(0);
  await inEnv(m, () => { expect(savedProviderKeys()).toEqual({ OPENAI_API_KEY: KEY }); });
  expect(existsSync(`${file(m)}.lock`)).toBe(false);
});
