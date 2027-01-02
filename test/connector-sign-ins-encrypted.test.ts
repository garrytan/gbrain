/**
 * The saved sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage once encryption is on: no readable copy stays,
 * nobody signs in again, and `gbrain creds decrypt` gives an older gbrain its files back. Made-up keys, throwaway homes.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { maybeDispatchConnectorSyncs } from '../src/commands/autopilot-fanout.ts';
import { runConnectorLogout } from '../src/commands/connectors/auth.ts';
import { runConnectorSyncCmd } from '../src/commands/connectors/sync.ts';
import { executeCreds, runCreds } from '../src/commands/creds.ts';
import { connectorsHealthCheck } from '../src/commands/doctor/checks/connectors.ts';
import { runImessageAttachment } from '../src/commands/imessage-attachment.ts';
import { readAppleContactsToken } from '../src/core/apple/contacts-client.ts';
import { readWriteToken } from '../src/core/apple/contacts-write-client.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { tendSignIns } from '../src/core/connectors/sign-in-custody.ts';
import * as store from '../src/core/connectors/credentials.ts';
import type { ConnectorCredential, CredentialProviderName } from '../src/core/connectors/types.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { cleanMachines, machine, piped, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const at = '2026-01-01T00:00:00.000Z';
const SIGN_INS: ConnectorCredential[] = [
  { provider: 'slack', strategy: 'api-token', accessToken: 'fake-slack-bot-000000000000', accountId: 'T0123', accountLabel: 'Widget "Co"', savedAt: at, grantGeneration: 3 },
  { provider: 'fireflies', strategy: 'api-token', accessToken: 'fake-fireflies-111111111111', savedAt: at, label: 'meetings', verificationStatus: 'verified', lastVerifiedAt: at },
  { provider: 'imessage', strategy: 'api-token', accessToken: 'fake-imessage-222222222222', savedAt: at },
  { provider: 'chatgpt', strategy: 'browser-session', cookie: 'session=fake-chatgpt-333333333333; other=1', accessToken: 'fake-chatgpt-token-444444444444', expiresAt: 1_900_000_000_000, savedAt: at, grantGeneration: 1 },
  { provider: 'claude', strategy: 'oauth-pkce', accessToken: 'fake-claude-555555555555', refreshToken: 'fake-claude-refresh-666666666666', savedAt: at, grantGeneration: 9 },
];
const SECRETS = SIGN_INS.flatMap(s => [s.accessToken, s.refreshToken, s.cookie].filter((v): v is string => v !== undefined));

beforeEach(__resetMountedBrainForTests);
afterEach(() => { mock.restore(); cleanMachines(); });

const folder = (m: Machine) => join(m.gbrain, 'connectors');
const plain = (m: Machine, p: string) => join(folder(m), `${p}.json`);
/** As an older gbrain wrote it. */
function writePlain(m: Machine, cred: ConnectorCredential): void {
  mkdirSync(folder(m), { recursive: true, mode: 0o700 });
  writeFileSync(plain(m, cred.provider), JSON.stringify(cred, null, 2) + '\n', { mode: 0o600 });
}
async function confirmed(m: Machine): Promise<void> {
  const { key, keyFile } = await m.init();
  rmSync(keyFile);
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ ok: true, confirmed: true });
}
/** Every file under the gbrain folder that holds one of the secrets in the clear. */
const readable = (m: Machine, secrets = SECRETS): string[] => readdirSync(m.gbrain, { recursive: true, encoding: 'utf8' })
  .filter(name => { const path = join(m.gbrain, name); return statSync(path).isFile() && secrets.some(value => readFileSync(path).includes(value)); }).sort();
const inEnv = <T>(m: Machine, run: () => T | Promise<T>) => withEnv({ ...m.env, GBRAIN_BRAIN_ID: undefined }, async () => run());

const load = (m: Machine, p: CredentialProviderName) => inEnv(m, () => store.loadCredential(p));
const why = (m: Machine) => inEnv(m, () => Object.fromEntries(store.readableSignIns().map(left => [left.provider, left.why])));
const vaultFile = (m: Machine) => join(m.gbrain, 'credentials.json');
/** What each service answers. Without it nothing in this file reaches a network. */
function services(answer: (host: string) => Response): string[] {
  const asked: string[] = [];
  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host;
    asked.push(host);
    return answer(host);
  }) as never);
  return asked;
}
const down = () => new Response('no', { status: 503 });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const accepting = (host: string): Response => host.includes('slack') ? json({ ok: true, team_id: 'T0123', user_id: 'U0456', team: 'Widget Co' })
  : host.includes('fireflies') ? json({ data: { user: { user_id: 'u1', email: 'alice@example.com', name: 'Alice' } } })
    : host.includes('chatgpt') ? json({ accessToken: 'fake-chatgpt-token-444444444444', expires: '2030-01-01T00:00:00.000Z', items: [], total: 0 })
      : json([{ uuid: 'org-1', name: 'Org', capabilities: ['chat'] }]);
/** All of a sign-in except its generation, which goes up when it is saved again. */
const secretPart = ({ grantGeneration: _, ...rest }: ConnectorCredential) => rest;
const refusing = () => new Response('{"ok":false,"error":"invalid_auth"}', { status: 401, headers: { 'content-type': 'application/json' } });
async function creds(m: Machine, ...args: string[]): Promise<{ exit: number; out: string }> {
  let out = '';
  const exit = await withEnv(m.env, () => executeCreds(args, { vault: new FileVaultBackend(vaultFile(m)), stdout: text => { out += text; }, stderr: text => { out += text; } }));
  for (const value of SECRETS) expect(out).not.toContain(value);
  return { exit, out };
}
/** A machine with encryption on and the sign-ins taken over, whose readable files wait for a first use. */
async function takenOver(...cred: ConnectorCredential[]): Promise<Machine> {
  const m = machine();
  for (const one of cred) writePlain(m, one);
  services(refusing);
  await confirmed(m);
  return m;
}
const [SLACK, FIREFLIES, IMESSAGE, CHATGPT] = SIGN_INS as [ConnectorCredential, ConnectorCredential, ConnectorCredential, ConnectorCredential, ConnectorCredential];

describe('with encryption on', () => {
  test('a new sign-in is saved encrypted and is the one that is used', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, async () => {
      for (const cred of SIGN_INS) await store.commitConnectorCredentialAsync(cred);
      expect(readable(m)).toEqual([]);
      for (const cred of SIGN_INS) expect(store.loadCredential(cred.provider as CredentialProviderName)).toMatchObject({ ...cred, grantGeneration: expect.any(Number) });
      await store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-777777777777' });
      expect(store.loadCredential('slack')).toMatchObject({ accessToken: 'fake-slack-bot-777777777777', grantGeneration: 2 });
      expect(store.resolveApiToken('slack')).toMatchObject({ token: 'fake-slack-bot-777777777777', source: 'vault' });
    });
  });

  test('confirming the recovery key encrypts the earlier sign-ins, tries each once, and then no readable copy is left', async () => {
    const m = machine();
    for (const cred of SIGN_INS) writePlain(m, cred);
    const stopped = join(folder(m), `slack.json.tmp.${crypto.randomUUID()}`);
    writeFileSync(stopped, readFileSync(plain(m, 'slack')));
    const asked = services(accepting);
    await confirmed(m);
    expect(new Set(asked.map(host => SIGN_INS.find(s => host.includes(s.provider))?.provider))).toEqual(new Set(['slack', 'fireflies', 'chatgpt', 'claude']));
    for (const cred of SIGN_INS) expect(await load(m, cred.provider)).toEqual({ grantGeneration: 1, ...cred });
    // Only the Mac of its source can try the iMessage one, so its next sync does.
    expect(readable(m)).toEqual(['connectors/imessage.json']);
    expect(await why(m)).toEqual({ imessage: 'waiting' });
    await inEnv(m, async () => {
      expect(store.resolveApiToken('imessage')).toMatchObject({ token: IMESSAGE.accessToken!, source: 'vault' });
      expect(await store.connectorSignInWorked('imessage')).toBe(true);
    });
    expect(readable(m)).toEqual([]);
    expect(await load(m, 'imessage')).toEqual({ ...IMESSAGE, grantGeneration: 1 });
  });

  test('a sign-in that the service refuses or that could not be tried keeps its readable file, and doctor and encrypt name it', async () => {
    const m = await takenOver(SLACK, CHATGPT);
    expect(await why(m)).toEqual({ chatgpt: 'waiting', slack: 'waiting' });
    for (const cred of [SLACK, CHATGPT]) { expect(existsSync(plain(m, cred.provider))).toBe(true); expect(await load(m, cred.provider)).toEqual(cred); }
    expect((await m.run(['doctor'])).json.findings.filter((f: { code: string }) => f.code === 'custody_sign_in_readable')).toHaveLength(2);
    services(down);
    expect((await creds(m, 'encrypt')).out).toContain('A readable copy of the Slack sign-in is still on this computer.');
    expect(existsSync(plain(m, 'slack'))).toBe(true);
    services(accepting);
    expect((await creds(m, 'encrypt')).out).not.toContain('readable copy');
    expect(readable(m)).toEqual([]);
  });

  test('only a sign-in that was really read from the vault proves it', async () => {
    const m = await takenOver(SLACK);
    await withEnv({ ...m.env, GBRAIN_CONNECTOR_SLACK_TOKEN: 'fake-from-the-environment', OWN_SLACK: 'fake-own-variable' }, async () => {
      expect(store.resolveApiToken('slack')?.source).toBe('env');
      expect(await store.connectorSignInWorked('slack')).toBe(false);
      expect(store.resolveApiToken('slack', 'OWN_SLACK')?.source).toBe('token_env');
      expect(await store.connectorSignInWorked('slack')).toBe(false);
    });
    expect(existsSync(plain(m, 'slack'))).toBe(true);
  });

  test('a sign-in that an older gbrain wrote later is used at once and taken over, and an old file that was put back is not', async () => {
    const m = await takenOver(SLACK);
    const later = { ...SLACK, accessToken: 'fake-slack-bot-888888888888', savedAt: '2026-06-01T00:00:00.000Z', grantGeneration: 4 };
    writePlain(m, later);
    expect(await load(m, 'slack')).toEqual(later);
    services(accepting);
    await creds(m, 'encrypt');
    expect(existsSync(plain(m, 'slack'))).toBe(false);
    expect(await load(m, 'slack')).toEqual(later);
    writePlain(m, SLACK);
    await creds(m, 'encrypt');
    expect(await load(m, 'slack')).toEqual(later);
    expect(await why(m)).toEqual({ slack: 'older' });
    expect(existsSync(plain(m, 'slack'))).toBe(true);
  });

  test('another key under the same name is never written over, and the readable file stays in use', async () => {
    const m = machine();
    writePlain(m, SLACK);
    services(accepting);
    await new FileVaultBackend(vaultFile(m)).put({ id: 'slack:default', provider: 'slack', kind: 'bearer', client_ref: 'byo', secret: { token: 'fake-owner-saved-key-99' }, meta: { connected_at: at } });
    await confirmed(m);
    expect(await load(m, 'slack')).toEqual(SLACK);
    expect((await new FileVaultBackend(vaultFile(m)).get('slack:default'))?.secret).toEqual({ token: 'fake-owner-saved-key-99' });
    expect(await why(m)).toEqual({ slack: 'other_key' });
  });

  test('a damaged readable file and a copy somebody made are named and never deleted', async () => {
    const m = machine();
    mkdirSync(folder(m), { recursive: true });
    writeFileSync(plain(m, 'slack'), '{"provider":"slack","accessTo');
    writeFileSync(`${plain(m, 'fireflies')}.bak`, JSON.stringify(FIREFLIES));
    await confirmed(m);
    expect(await why(m)).toEqual({ fireflies: 'extra_copy', slack: 'not_a_sign_in' });
    expect(readdirSync(folder(m)).filter(name => /^(?:slack|fireflies)\.json/.test(name) && !name.endsWith('.lock')).sort()).toEqual(['fireflies.json.bak', 'slack.json']);
  });

  test('a file that is only a link stays, its changes are used, and doctor names the real one', async () => {
    const m = machine(), own = join(m.gbrain, '..', 'own-slack.json');
    mkdirSync(folder(m), { recursive: true, mode: 0o700 });
    writeFileSync(own, JSON.stringify(SLACK), { mode: 0o600 });
    symlinkSync(own, plain(m, 'slack'));
    services(accepting);
    await confirmed(m);
    await creds(m, 'encrypt');
    expect(lstatSync(plain(m, 'slack')).isSymbolicLink()).toBe(true);
    const named = (await m.run(['doctor'])).json.findings.find((f: { code: string }) => f.code === 'custody_sign_in_readable');
    expect(JSON.stringify(named)).toContain(realpathSync(own));
    expect(await why(m)).toEqual({ slack: 'linked' });
    writeFileSync(own, JSON.stringify({ ...SLACK, accessToken: 'fake-slack-bot-999999999999' }));
    expect((await inEnv(m, () => store.resolveApiToken('slack')))?.token).toBe('fake-slack-bot-999999999999');
    await inEnv(m, async () => {
      const used = store.loadCredential('slack')!;
      await store.commitConnectorCredentialAsync({ ...used, lastVerifiedAt: at }, { preserveGeneration: true });
      expect(lstatSync(plain(m, 'slack')).isSymbolicLink()).toBe(true);
      await store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-777777777777', savedAt: '2026-07-01T00:00:00.000Z' });
      expect(store.resolveApiToken('slack')?.token).toBe('fake-slack-bot-777777777777');
      await store.connectorSignInWorked('slack');
    });
    expect(lstatSync(plain(m, 'slack')).isSymbolicLink()).toBe(true);
    expect(await why(m)).toEqual({ slack: 'linked' });
    rmSync(own);
    await inEnv(m, () => store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-666666666666', savedAt: '2026-08-01T00:00:00.000Z' }));
    expect(lstatSync(plain(m, 'slack')).isSymbolicLink()).toBe(true);
  });

  test('a file written by hand with only a token is used and taken over', async () => {
    const m = machine();
    mkdirSync(folder(m), { recursive: true });
    writeFileSync(plain(m, 'imessage'), '{"accessToken":"fake-imessage-222222222222"}');
    expect(await load(m, 'imessage')).toMatchObject({ provider: 'imessage', accessToken: IMESSAGE.accessToken });
    await confirmed(m);
    await inEnv(m, async () => { store.resolveApiToken('imessage'); expect(await store.connectorSignInWorked('imessage')).toBe(true); });
    expect(readable(m)).toEqual([]);
    expect(await load(m, 'imessage')).toMatchObject({ accessToken: IMESSAGE.accessToken });
  });

  test('a crash between encrypting and removing leaves both copies, and the next use finishes', async () => {
    const m = machine();
    writePlain(m, SLACK);
    services(refusing);
    await confirmed(m);
    const both = [readFileSync(plain(m, 'slack'), 'utf8'), readFileSync(vaultFile(m), 'utf8')];
    await inEnv(m, async () => { for (let i = 0; i < 3; i++) await store.takeOverSignIn('slack'); });
    expect([readFileSync(plain(m, 'slack'), 'utf8'), readFileSync(vaultFile(m), 'utf8')]).toEqual(both);
    await inEnv(m, async () => { store.resolveApiToken('slack'); expect(await store.connectorSignInWorked('slack')).toBe(true); });
    expect(await load(m, 'slack')).toEqual(SLACK);
  });

  test('two processes that take over at once lose nothing', async () => {
    const m = machine();
    for (const cred of SIGN_INS) writePlain(m, cred);
    services(refusing);
    await confirmed(m);
    await creds(m, 'decrypt');
    const script = `import { executeCreds } from ${JSON.stringify(join(import.meta.dir, '../src/commands/creds.ts'))};
      globalThis.fetch = async () => new Response('{"ok":false,"error":"invalid_auth"}', { status: 401 });
      process.exit(await executeCreds(['encrypt'], {}));`;
    const runs = await Promise.all([0, 1, 2].map(() => Bun.spawn([process.execPath, '-e', script], { env: { PATH: process.env.PATH, HOME: m.home, GBRAIN_HOME: m.home, XDG_CONFIG_HOME: m.env.XDG_CONFIG_HOME! }, stdout: 'ignore', stderr: 'ignore' }).exited));
    expect(runs).toEqual([0, 0, 0]);
    for (const cred of SIGN_INS) expect(await inEnv(m, () => store.savedSignIn(cred.provider))).toMatchObject({ cred: secretPart(cred), source: 'vault' });
  }, 60_000);

  test('a vault that does not open here refuses by name, and nothing is changed', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, () => store.commitConnectorCredentialAsync(SLACK));
    rmSync(m.keys, { recursive: true });
    const before = readFileSync(vaultFile(m), 'utf8');
    await inEnv(m, async () => {
      expect(() => store.resolveApiToken('slack')).toThrow("GBrain can't open them");
      expect(store.signInStatus('slack')).toEqual({ resolved: null, problem: 'vault_key_unavailable' });
      expect(store.loadCredential('slack')).toBeNull();
      await expect(store.commitConnectorCredentialAsync(SLACK)).rejects.toThrow("GBrain can't open them");
      await expect(store.deleteCredentialAsync('slack')).rejects.toThrow("GBrain can't open them");
      expect(() => store.saveCredential(SLACK)).toThrow();
    });
    expect(readFileSync(vaultFile(m), 'utf8')).toBe(before);
    expect(existsSync(plain(m, 'slack'))).toBe(false);
  });

  test('logging out removes the encrypted and the readable copy, and a sign-in saved later gets a higher generation', async () => {
    const m = await takenOver(SLACK);
    await inEnv(m, async () => {
      expect(await store.deleteCredentialAsync('slack')).toBe(true);
      expect(store.loadCredential('slack')).toBeNull();
      expect(readable(m)).toEqual([]);
      expect(await store.deleteCredentialAsync('slack')).toBe(false);
      expect((await store.commitConnectorCredentialAsync(SLACK)).grantGeneration).toBeGreaterThan(SLACK.grantGeneration!);
    });
  });
});

describe('what is not a sign-in or belongs to somebody else', () => {
  test('a readable file without a usable secret never replaces the encrypted sign-in', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, async () => {
      await store.commitConnectorCredentialAsync(SLACK);
      for (const text of ['{}', '{"token":"fake-wrong-field"}', '{"accessToken":""}', '{"accessToken":"  ","savedAt":"2099-01-01"}']) {
        writeFileSync(plain(m, 'slack'), text);
        await store.takeOverSignIn('slack');
        expect(store.resolveApiToken('slack')).toMatchObject({ token: SLACK.accessToken!, source: 'vault' });
        expect(store.readableSignIns().map(left => left.why)).toEqual(['not_a_sign_in']);
        expect(readFileSync(plain(m, 'slack'), 'utf8')).toBe(text);
      }
    });
  });

  test('a date that cannot be read counts as the date of the file', async () => {
    const m = await takenOver(SLACK);
    writePlain(m, { ...SLACK, accessToken: 'fake-slack-bot-888888888888', savedAt: 'yesterday' });
    expect(await load(m, 'slack')).toMatchObject({ accessToken: 'fake-slack-bot-888888888888' });
  });

  test('logging out and signing in never remove a key that is not a sign-in', async () => {
    const m = machine();
    const vault = new FileVaultBackend(vaultFile(m)), key = (provider: string, more = {}) => vault.put({ id: `${provider}:default`, provider, kind: 'bearer', client_ref: 'byo', secret: { token: `fake-owner-key-${provider}` }, meta: { connected_at: at, ...more } });
    await confirmed(m);
    await key('chatgpt');
    await key('slack', { service_login: { service_url: 'https://files.example.com' } });
    writePlain(m, FIREFLIES);
    await key('fireflies');
    await inEnv(m, async () => {
      expect(store.resolveApiToken('slack')).toBeNull();
      for (const cred of [CHATGPT, SLACK, FIREFLIES]) await expect(store.commitConnectorCredentialAsync(cred)).rejects.toThrow(cred === SLACK ? 'slack:default is the login of the connected service slack' : `gbrain creds remove ${cred.provider}:default`);
      expect(await store.deleteCredentialAsync('chatgpt')).toBe(false);
      expect(await store.deleteCredentialAsync('slack')).toBe(false);
      expect(await store.deleteCredentialAsync('fireflies')).toBe(true);
      expect(existsSync(plain(m, 'fireflies'))).toBe(false);
    });
    for (const provider of ['chatgpt', 'slack', 'fireflies']) expect((await vault.get(`${provider}:default`))?.secret).toEqual({ token: `fake-owner-key-${provider}` });
  });

  test('a key the owner saved without signing in is used, and signing out or in leaves it, with encryption off and on', async () => {
    for (const on of [false, true]) {
      const m = machine();
      if (on) await confirmed(m);
      const vault = new FileVaultBackend(vaultFile(m));
      for (const provider of ['slack', 'fireflies', 'imessage']) await vault.put({ id: `${provider}:default`, provider, kind: 'api_key', client_ref: 'byo', secret: { token: `fake-owner-key-${provider}` }, meta: { connected_at: at } });
      await inEnv(m, async () => {
        for (const provider of ['slack', 'fireflies', 'imessage'] as const) {
          expect(store.resolveApiToken(provider)).toMatchObject({ token: `fake-owner-key-${provider}` });
          expect(await store.deleteCredentialAsync(provider)).toBe(false);
        }
        const said = spyOn(console, 'log').mockImplementation(() => {});
        await runConnectorLogout(['slack']);
        expect(said.mock.calls.flat().join('\n')).toContain('gbrain creds remove slack:default');
        said.mockRestore();
        if (on) await expect(store.commitConnectorCredentialAsync(SLACK)).rejects.toThrow('gbrain creds remove slack:default');
        else { await store.commitConnectorCredentialAsync(SLACK); expect(store.resolveApiToken('slack')?.token).toBe(SLACK.accessToken!); }
      });
      for (const provider of ['slack', 'fireflies', 'imessage']) expect((await vault.get(`${provider}:default`))?.secret).toEqual({ token: `fake-owner-key-${provider}` });
    }
  });

  test('a setting that names the iMessage file gets its token after the file is gone', async () => {
    const m = await takenOver(IMESSAGE), file = plain(m, 'imessage');
    await inEnv(m, async () => {
      expect(readAppleContactsToken('contacts', file)).toBe(IMESSAGE.accessToken!);
      expect(store.resolveApiToken('imessage')?.source).toBe('vault');
      expect(await store.connectorSignInWorked('imessage')).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(readAppleContactsToken('contacts', file)).toBe(IMESSAGE.accessToken!);
      expect(readWriteToken(file)).toBe(IMESSAGE.accessToken!);
      expect(() => readAppleContactsToken('contacts', join(folder(m), 'contacts.json'))).toThrow('does not exist');
    });
  });

  test('an Apple Contacts sync that the helper accepted counts as the first use of the encrypted token', async () => {
    const m = await takenOver(IMESSAGE), file = plain(m, 'imessage');
    await inEnv(m, async () => {
      expect(readAppleContactsToken('contacts', file)).toBe(IMESSAGE.accessToken!);
      await store.takenOverFileWorked(join(folder(m), 'contacts.json'));
      expect(existsSync(file)).toBe(true);
      await store.takenOverFileWorked(file);
      expect(existsSync(file)).toBe(false);
      expect(readAppleContactsToken('contacts', file)).toBe(IMESSAGE.accessToken!);
    });
  });

  test('the login of a connected service with the same name is never offered for removal', async () => {
    const m = machine();
    await confirmed(m);
    const vault = new FileVaultBackend(vaultFile(m));
    await vault.put({ id: 'slack:default', provider: 'slack', kind: 'bearer', client_ref: 'byo', secret: { token: 'fake-service-login-1' }, meta: { connected_at: at, service_login: { service_url: 'https://mcp.slack.example/mcp' } } });
    writePlain(m, SLACK);
    await inEnv(m, async () => {
      const [notice] = await tendSignIns(vaultFile(m));
      expect(notice!.message).toContain('gbrain services login slack --account <name>');
      expect(notice!.message).not.toContain('gbrain creds remove');
      expect(store.resolveApiToken('slack')?.token).toBe(SLACK.accessToken!);
      const refused = await store.commitConnectorCredentialAsync(SLACK).catch(error => error as Error);
      expect(String(refused)).toContain('login of the connected service slack');
      expect(String(refused)).not.toContain('gbrain creds remove');
    });
    expect((await vault.get('slack:default'))?.secret).toEqual({ token: 'fake-service-login-1' });
  });

  test('a vault that Git would commit is named as the reason that a sign-in stays readable', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, () => new FileVaultBackend(vaultFile(m)).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: 'fake-exa' }, meta: { connected_at: at } }));
    writePlain(m, SLACK);
    for (const args of [['init', '-q'], ['add', '-f', 'credentials.json']]) expect(spawnSync('git', ['-C', m.gbrain, ...args]).status).toBe(0);
    await inEnv(m, async () => {
      const [notice] = await tendSignIns(vaultFile(m));
      expect(notice!.message).toContain('git rm --cached');
      expect(notice!.message).not.toContain('Run gbrain creds encrypt');
    });
  });

  test('reading an attachment removes the readable token, also over another machine\'s helper', async () => {
    const answer = { data: { trust: 'external_untrusted', thread_id: '+15550100', message_id: 'GUID-1', attachment_id: 'ATT-1', name: 'ticket.png', mime_type: 'image/png', type: 'public.png', bytes: 10, sha256: 'a'.repeat(64), method: 'vision',
      page_count: 1, pages: [{ page: 1, method: 'vision', text: 'GATE 14', text_status: 'ok', truncated: false }] }, meta: {} };
    let status = 401;
    const helper = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(JSON.stringify(status === 200 ? answer : { code: 'unauthorized', detail: 'no', retryable: false }), { status }) });
    const said = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const m = machine();
      writePlain(m, IMESSAGE);
      await confirmed(m);
      const read = () => inEnv(m, () => runImessageAttachment({} as never, ['text', '--thread', '+15550100', '--message', 'GUID-1', '--attachment', 'ATT-1', '--helper-host', '127.0.0.1', '--helper-port', String(helper.port)]));
      await expect(read()).rejects.toMatchObject({ code: 'apple_helper_unauthorized' });
      expect(existsSync(plain(m, 'imessage'))).toBe(true);
      status = 200;
      await read();
      expect(existsSync(plain(m, 'imessage'))).toBe(false);
    } finally { helper.stop(true); said.mockRestore(); _resetCliExitVerdictForTests(); process.exitCode = 0; }
  });

  test('a damaged key file of somebody who never turned encryption on does not stop signing in and out', async () => {
    const m = machine();
    writePlain(m, SLACK);
    const cut = '{"version":1,"clients":[],"credentials":{"openai:default":{"id":"openai:def';
    writeFileSync(vaultFile(m), cut);
    await inEnv(m, async () => {
      await store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-777777777777' });
      expect(store.resolveApiToken('slack')).toMatchObject({ token: 'fake-slack-bot-777777777777', source: 'file' });
      expect(await store.deleteCredentialAsync('slack')).toBe(true);
      await expect(store.commitConnectorCredentialAsync({ ...SLACK, account: 'work' })).rejects.toThrow();
    });
    expect(readFileSync(vaultFile(m), 'utf8')).toBe(cut);
  });

  test('a cut-off encrypted file still refuses, also without its custody folder', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, () => store.commitConnectorCredentialAsync(SLACK));
    writeFileSync(vaultFile(m), readFileSync(vaultFile(m), 'utf8').slice(0, -20));
    for (const gone of [false, true]) {
      if (gone) rmSync(m.custody, { recursive: true });
      await inEnv(m, async () => {
        await expect(store.commitConnectorCredentialAsync(SLACK)).rejects.toMatchObject({ code: 'vault_key_unavailable' });
        await expect(store.deleteCredentialAsync('slack')).rejects.toMatchObject({ code: 'vault_key_unavailable' });
      });
    }
  });

  test('a key file or custody folder that cannot be read counts as encrypted, so no readable sign-in is written', async () => {
    const m = machine();
    writePlain(m, SLACK);
    const before = readFileSync(plain(m, 'slack'), 'utf8');
    const refuses = () => inEnv(m, () => expect(store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-777777777777' })).rejects.toMatchObject({ code: 'vault_key_unavailable' }));
    mkdirSync(vaultFile(m));
    await refuses();
    rmSync(vaultFile(m), { recursive: true });
    writeFileSync(vaultFile(m), '{"version":1,"clients":[],"cred');
    symlinkSync(m.custody, m.custody);
    await refuses();
    expect(readFileSync(plain(m, 'slack'), 'utf8')).toBe(before);
  });

  test('creds remove on a key of the owner leaves the readable sign-in beside it and says where it is', async () => {
    for (const same of [true, false]) {
      const m = machine();
      await confirmed(m);
      await inEnv(m, () => new FileVaultBackend(vaultFile(m)).put({ id: 'slack:default', provider: 'slack', secret: { token: same ? SLACK.accessToken! : 'fake-slack-own-999999999999' }, meta: { connected_at: at, onepassword: { vault_id: 'v', item_id: 'i' } } } as never));
      writePlain(m, SLACK);
      await inEnv(m, async () => {
        await store.takeOverSignIn('slack');
        expect(store.readableSignIns().map(left => left.why)).toEqual([same ? 'waiting' : 'other_key']);
        let text = '';
        const said = spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { text += chunk; return true; }) as never);
        try { await runCreds(['remove', 'slack:default']); } finally { said.mockRestore(); }
        expect(text).toContain(`GBrain can still use the sign-in in ${plain(m, 'slack')}`);
        expect(store.resolveApiToken('slack')?.token).toBe(SLACK.accessToken);
      });
    }
  });

  test('sign-ins that do not open are named by doctor, sync --all and the scheduled sync, not called missing', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, () => store.commitConnectorCredentialAsync(CHATGPT));
    rmSync(m.keys, { recursive: true });
    const settings = { 'connectors.chatgpt.auto_sync': 'true' } as Record<string, string>;
    const brain = { getConfig: async (key: string) => settings[key] ?? null, executeRaw: async () => [] } as never;
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await inEnv(m, async () => {
        expect(await connectorsHealthCheck(brain)).toMatchObject({ status: 'warn', message: expect.stringContaining('gbrain custody doctor') });
        await runConnectorSyncCmd(brain, ['--all']);
        expect(errors.mock.calls.flat().join('\n')).toContain('gbrain custody doctor');
        const lines: string[] = [];
        expect(await maybeDispatchConnectorSyncs(brain, {} as never, { slot: '1', timeoutMs: 1, jsonMode: false, log: line => { lines.push(line); } })).toEqual({ dispatched: [] });
        expect(lines.join('\n')).toContain('gbrain custody doctor');
      });
    } finally { errors.mockRestore(); _resetCliExitVerdictForTests(); process.exitCode = 0; }
  });

  test('a sign-in replaced while it was being removed stays', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, async () => {
      const { grantGeneration } = await store.commitConnectorCredentialAsync(SLACK);
      const change = FileVaultBackend.prototype.changeEntry;
      spyOn(FileVaultBackend.prototype, 'changeEntry').mockImplementationOnce(async function (this: FileVaultBackend, ...args) {
        const saved = (await this.get('slack:default'))!;
        await change.call(this, 'slack:default', () => ({ ...saved, secret: { sign_in: { ...SLACK, accessToken: 'fake-slack-bot-777777777777' } }, meta: { ...saved.meta, grant_generation: 2 } }));
        return change.apply(this, args);
      });
      await expect(store.deleteCredentialAsync('slack', { expectedGeneration: grantGeneration! })).rejects.toThrow('was reconnected or disconnected');
      expect(store.resolveApiToken('slack')?.token).toBe('fake-slack-bot-777777777777');
    });
  });

  test('a taken-over sign-in gets a generation that was never given out before', async () => {
    const m = machine();
    writePlain(m, { ...SLACK, grantGeneration: undefined });
    writeFileSync(join(folder(m), '.slack.generation'), '{"generation":7}');
    services(refusing);
    await confirmed(m);
    expect(await inEnv(m, () => store.savedSignIn('slack'))).toMatchObject({ source: 'vault', cred: { grantGeneration: 8 } });
  });

  test('a new sign-in whose old file outlived a crash removes that file when it works', async () => {
    const m = await takenOver(SLACK);
    const old = readFileSync(plain(m, 'slack'), 'utf8');
    await inEnv(m, async () => {
      await store.commitConnectorCredentialAsync({ ...SLACK, accessToken: 'fake-slack-bot-777777777777', savedAt: '2026-06-01T00:00:00.000Z' });
      writeFileSync(plain(m, 'slack'), old);
      expect(store.resolveApiToken('slack')?.token).toBe('fake-slack-bot-777777777777');
      expect(await store.connectorSignInWorked('slack')).toBe(true);
      expect(store.resolveApiToken('slack')?.token).toBe('fake-slack-bot-777777777777');
    });
    expect(existsSync(plain(m, 'slack'))).toBe(false);
  });

  test('a damaged saved-keys file refuses instead of counting as empty, and the sign-in to a remote brain holds none', async () => {
    const m = machine();
    mkdirSync(m.gbrain, { recursive: true });
    await inEnv(m, async () => {
      writeFileSync(vaultFile(m), '{"version":3,"cred');
      expect(() => store.resolveApiToken('slack')).toThrow("GBrain can't open them");
      await expect(store.deleteCredentialAsync('slack')).rejects.toThrow("GBrain can't open them");
      expect(readFileSync(vaultFile(m), 'utf8')).toBe('{"version":3,"cred');
      writeFileSync(vaultFile(m), '{"mcp_url":"https://brain.example.com/mcp"}');
      expect(store.resolveApiToken('slack')).toBeNull();
    });
  });

  test('encrypting when only sign-ins are saved says so', async () => {
    const m = await takenOver();
    writePlain(m, SLACK);
    expect(JSON.parse((await creds(m, 'encrypt', '--json')).out)).toMatchObject({ status: 'encrypted' });
  });
});

describe('several accounts of one service', () => {
  test('each has its own sign-in, and removing one leaves the others', async () => {
    const m = machine();
    await confirmed(m);
    await inEnv(m, async () => {
      await store.commitConnectorCredentialAsync(SLACK);
      await store.commitConnectorCredentialAsync({ ...SLACK, account: 'T0123-U0456', accessToken: 'fake-slack-own-aaaaaaaaaaaa', accountKind: 'user' });
      expect(store.resolveApiToken('slack', undefined, 't0123-u0456')).toMatchObject({ token: 'fake-slack-own-aaaaaaaaaaaa', source: 'vault', accountKind: 'user' });
      expect(store.resolveApiToken('slack')?.token).toBe(SLACK.accessToken!);
      expect(store.resolveApiToken('slack', undefined, 'nobody')).toBeNull();
      expect(store.listConnectorAccounts('slack').map(one => one.account).sort()).toEqual(['default', 't0123-u0456']);
      await expect(store.commitConnectorCredentialAsync({ ...SLACK, account: 'no spaces' })).rejects.toThrow('an account name has');
      expect(await store.deleteCredentialAsync('slack', { account: 't0123-u0456' })).toBe(true);
      expect(store.listConnectorAccounts('slack').map(one => one.account)).toEqual(['default']);
    });
    expect(readable(m, [...SECRETS, 'fake-slack-own-aaaaaaaaaaaa'])).toEqual([]);
  });
});

describe('going back to an older gbrain', () => {
  test('creds decrypt writes each file as the older one reads it, and encrypting again takes them over', async () => {
    const m = machine();
    for (const cred of SIGN_INS) writePlain(m, cred);
    services(accepting);
    await confirmed(m);
    await inEnv(m, async () => { store.resolveApiToken('imessage'); await store.connectorSignInWorked('imessage'); await store.commitConnectorCredentialAsync({ ...SLACK, account: 'work', accessToken: 'fake-slack-work-bbbbbbbb' }); });
    expect(readable(m)).toEqual([]);
    const { out } = await creds(m, 'decrypt');
    expect(out).toContain('An older GBrain can use these sign-ins again: ChatGPT, Claude, Fireflies, Slack, iMessage.');
    expect(out).toContain('They stay saved for when you come back: slack:work.');
    for (const cred of SIGN_INS) {
      expect(JSON.parse(readFileSync(plain(m, cred.provider), 'utf8'))).toEqual({ grantGeneration: 1, ...cred });
      expect(statSync(plain(m, cred.provider)).mode & 0o777).toBe(0o600);
    }
    expect(Object.keys(JSON.parse(readFileSync(vaultFile(m), 'utf8')).credentials)).toEqual(['slack:work']);
    await inEnv(m, async () => { for (const cred of SIGN_INS) await store.takeOverSignIn(cred.provider); });
    expect(readable(m).length).toBe(5); // it stays readable until its owner encrypts it again
    await creds(m, 'encrypt');
    expect(readable(m)).toEqual(['connectors/imessage.json']);
    for (const cred of SIGN_INS) expect(await load(m, cred.provider)).toMatchObject(secretPart(cred));
  });
});

test('without encryption everything stays in the readable files', async () => {
  const m = machine();
  await inEnv(m, async () => {
    for (const cred of SIGN_INS) await store.commitConnectorCredentialAsync(cred);
    for (const cred of SIGN_INS) { await store.takeOverSignIn(cred.provider); expect(store.resolveCredential(cred.provider)?.source).toBe('file'); }
  });
  expect(readable(m)).toEqual(SIGN_INS.map(cred => `connectors/${cred.provider}.json`).sort());
  expect(existsSync(vaultFile(m))).toBe(false);
});

test('doctor notes that Git has commits with saved keys, and counts no problem for it', async () => {
  services(accepting);
  const m = machine(), clean = machine(), note = 'Replace it at its service.';
  const git = (...args: string[]) => expect(spawnSync('git', ['-C', m.gbrain, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', ...args]).status).toBe(0);
  writePlain(m, SLACK);
  writePlain(clean, SLACK);
  git('init', '-q');
  git('add', '-f', 'connectors/slack.json');
  git('commit', '-qm', 'saved');
  git('rm', '-q', '--cached', 'connectors/slack.json');
  git('commit', '-qm', 'removed');
  for (const one of [m, clean]) await confirmed(one);
  const [noted, plain] = [(await m.run(['doctor'])).json, (await clean.run(['doctor'])).json];
  expect(noted.note).toContain(note);
  expect(noted.findings.map((f: { code: string }) => f.code)).toEqual(plain.findings.map((f: { code: string }) => f.code));
  expect(plain.note).toBeUndefined();
  expect((await m.text(['doctor'])).out).toContain(note);
});

test('doctor also notes a saved key that was committed on a branch since merged and deleted', async () => {
  services(accepting);
  const m = machine();
  const git = (...args: string[]) => expect(spawnSync('git', ['-C', m.gbrain, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', ...args]).status).toBe(0);
  writePlain(m, SLACK);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  git('checkout', '-qb', 'setup');
  git('add', '-f', 'connectors/slack.json');
  git('commit', '-qm', 'saved');
  git('rm', '-q', '--cached', 'connectors/slack.json');
  git('commit', '-qm', 'removed');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merged', 'setup');
  git('branch', '-qd', 'setup');
  await confirmed(m);
  expect((await m.run(['doctor'])).json.note).toContain('Replace it at its service.');
});
