/**
 * The calls a collector may build on: what each answers for several accounts of one service, encrypted or not, and
 * when the store doesn't open here. `acme-service` stands for a service that isn't known to GBrain yet. Made-up keys.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { commitConnectorCredentialAsync, connectorSignInWorked, deleteCredentialAsync, listConnectorAccounts, resolveApiToken, signInStatus } from '../src/core/connectors/credentials.ts';
import { credentialId, FileVaultBackend, grantGeneration, type CredentialEntry } from '../src/core/creds/vault.ts';
import { cleanMachines, machine, piped, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const at = '2026-01-01T00:00:00.000Z';
beforeEach(__resetMountedBrainForTests);
afterEach(cleanMachines);

const inEnv = <T>(m: Machine, run: () => Promise<T>) => withEnv({ ...m.env, GBRAIN_CONNECTOR_SLACK_TOKEN: undefined }, run);
async function encrypt(m: Machine): Promise<void> {
  const { key, keyFile } = await m.init();
  rmSync(keyFile);
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ confirmed: true });
}
const readable = (m: Machine, secret: string): string[] => readdirSync(m.gbrain, { recursive: true, encoding: 'utf8' })
  .filter(name => { const path = join(m.gbrain, name); return statSync(path).isFile() && readFileSync(path).includes(secret); });
const slack = (account: string, accessToken: string) => commitConnectorCredentialAsync({
  provider: 'slack', account, strategy: 'api-token', accessToken, accountId: 'U0456', accountLabel: 'Widget Co', accountKind: 'user', savedAt: at });
const login = (account: string, token: string): CredentialEntry => ({
  id: credentialId('acme-service', account), provider: 'acme-service', kind: 'oauth2', client_ref: 'byo',
  secret: { access_token: `${token}-access`, refresh_token: `${token}-refresh`, expiry: at },
  meta: { account, client_id: `client-${account}`, scopes: ['read'], connected_at: at } });

test('a token service: save, read, list and remove one of several accounts', async () => {
  const m = machine();
  await encrypt(m);
  await inEnv(m, async () => {
    expect(resolveApiToken('slack', undefined, 't01-u01')).toBeNull();
    await slack('T01-U01', 'fake-token-one');
    await slack('t02-u01', 'fake-token-two');
    expect(resolveApiToken('slack', undefined, 't01-u01')).toEqual({ token: 'fake-token-one', source: 'vault', name: join(m.gbrain, 'credentials.json'), accountKind: 'user' });
    expect(resolveApiToken('slack')).toBeNull();
    expect(await connectorSignInWorked('slack', 't01-u01')).toBe(false);
    expect(listConnectorAccounts('slack')).toEqual(['t01-u01', 't02-u01'].map(account => ({ account, accountId: 'U0456', accountLabel: 'Widget Co', accountKind: 'user', label: null, savedAt: at })));
    expect(await deleteCredentialAsync('slack', { account: 't01-u01' })).toBe(true);
    expect(await deleteCredentialAsync('slack', { account: 't01-u01' })).toBe(false);
    expect(listConnectorAccounts('slack').map(saved => saved.account)).toEqual(['t02-u01']);
  });
  expect(readable(m, 'fake-token')).toEqual([]);
});

test('a login that renews itself: each account keeps its own app, and a renewal never writes over a newer sign-in', async () => {
  const m = machine();
  await encrypt(m);
  await inEnv(m, async () => {
    const vault = new FileVaultBackend();
    for (const account of ['alice@example.com', 'charlie@example.com']) {
      const entry = login(account, `fake-${account}`);
      await vault.commitGrant({ entry, expectedGeneration: null, client: { provider: 'acme-service', account, client_id: `client-${account}`, client_secret: `fake-secret-${account}`, created_at: at } });
    }
    expect((await vault.list({ provider: 'acme-service' })).map(saved => saved.id)).toEqual(['acme-service:alice@example.com', 'acme-service:charlie@example.com']);
    expect(JSON.stringify(await vault.list({ provider: 'acme-service' }))).not.toContain('fake-');

    const id = credentialId('acme-service', 'Alice@example.com'), before = (await vault.get(id))!, generation = grantGeneration(before)!;
    expect(await vault.getClientById('acme-service', before.meta.client_id!, 'alice@example.com')).toMatchObject({ client_secret: 'fake-secret-alice@example.com' });
    const release = await vault.leaseRefresh(id, generation);
    await vault.casUpdateTokens(id, generation, { secret: { access_token: 'fake-new-access', refresh_token: 'fake-new-refresh' }, meta: { last_refresh_ok_at: at } });
    release();
    expect((await vault.get(id))!.secret).toEqual({ access_token: 'fake-new-access', refresh_token: 'fake-new-refresh', expiry: at });

    await vault.commitGrant({ entry: login('alice@example.com', 'fake-again'), expectedGeneration: generation });
    await expect(vault.casUpdateTokens(id, generation, { secret: { access_token: 'fake-late' }, meta: {} })).rejects.toMatchObject({ code: 'vault_generation_changed' });
    expect(await vault.disconnectAccount(id, 'acme-service', 'alice@example.com', true)).toEqual({ disconnected: true, purgedClient: true });
    await expect(vault.casUpdateTokens(id, generation, { secret: { access_token: 'fake-late' }, meta: {} })).rejects.toMatchObject({ code: 'not_connected' });
    expect(await vault.get(credentialId('acme-service', 'charlie@example.com'))).not.toBeNull();
  });
  expect(readable(m, 'fake-')).toEqual([]);
});

test('a store that does not open here refuses by name and keeps what it has', async () => {
  const m = machine();
  await encrypt(m);
  await inEnv(m, async () => { await slack('t01-u01', 'fake-token-one'); await new FileVaultBackend().put(login('alice@example.com', 'fake')); });
  renameSync(m.keys, `${m.keys}-away`);
  await inEnv(m, async () => {
    const vault = new FileVaultBackend(), locked = { code: 'vault_key_unavailable' };
    expect(() => resolveApiToken('slack', undefined, 't01-u01')).toThrow(expect.objectContaining(locked) as never);
    expect(signInStatus('slack', 't01-u01')).toEqual({ resolved: null, problem: 'vault_key_unavailable' });
    expect(listConnectorAccounts('slack')).toEqual([]);
    for (const call of [() => slack('t01-u01', 'fake-other'), () => deleteCredentialAsync('slack', { account: 't01-u01' }), () => vault.get('acme-service:alice@example.com'),
      () => vault.list({ provider: 'acme-service' }), () => vault.put(login('alice@example.com', 'fake-other')), () => vault.delete('acme-service:alice@example.com')]) {
      await expect(call()).rejects.toMatchObject(locked);
    }
  });
  renameSync(`${m.keys}-away`, m.keys);
  await inEnv(m, async () => {
    expect(resolveApiToken('slack', undefined, 't01-u01')?.token).toBe('fake-token-one');
    expect((await new FileVaultBackend().get('acme-service:alice@example.com'))?.secret.refresh_token).toBe('fake-refresh');
  });
});
