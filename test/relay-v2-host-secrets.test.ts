/**
 * Relay v2 sessions pass text on, but never a login GBrain itself uses on the
 * worker's machine: gateway passwords and tokens, what GBrain's own config,
 * credential, mount and env files hold, the hook token of the session, relay
 * and TLS private keys.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockKey, newVaultKey, sealVault } from '../src/core/creds/vault-seal.ts';
import { ClaudeHookUdsBridge, sendClaudeHookUdsRequest } from '../src/relay-session/drivers/claude-channel-bridge.ts';
import { CLAUDE_CLI_BIN_ENV_VAR, CLAUDE_CLI_DRIVER_ID } from '../src/relay-session/drivers/claude-cli.ts';
import { RelayV2DriverRegistry } from '../src/relay-session/drivers/registry.ts';
import type { RelayV2DriverEmittedEvent, RelayV2ManagedSession } from '../src/relay-session/drivers/stream-helpers.ts';
import { RelayV2StreamSanitizer, relayV2Sanitize } from '../src/relay-session/sanitize.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import { storeVerifiedArtifactInStore } from '../src/relay-session/store-ops.ts';
import { RelayV2WorkerDaemon, RelayV2WorkerRpcClient } from '../src/relay-session/worker-client.ts';

const GATEWAY_TOKEN = ['hermes', 'login', 'value', '123456'].join('_');
const GATEWAY_PASSWORD = ['opencode', 'login', 'value', '654321'].join('_');
const DB_PASSWORD = ['database', 'login', 'value', '777'].join('_');
/** One login per file and format in which GBrain itself keeps one: the file, its text, and the value that must not get out. */
const fake = (...parts: string[]): string => parts.join('');
const HOST_FILES: readonly (readonly [name: string, file: string, text: (value: string) => string, value: string])[] = [
  ['database password', 'config.json', v => JSON.stringify({ database_url: `postgres://app:${v}@db.acme-example.test/brain?sslrootcert=/etc/ssl/certs/ca-certificates.crt` }), DB_PASSWORD],
  ['provider key', 'config.json', v => JSON.stringify({ openai_api_key: v }), fake('sk-', 'proj-provider-login-888')],
  ['password in a provider address', 'config.json', v => JSON.stringify({ provider_base_urls: { litellm: `https://app:${v}@proxy.acme-example.test/v1` } }), 'proxy_login_999'],
  ['storage key id', 'config.json', v => JSON.stringify({ storage: { accessKeyId: v } }), fake('AK', 'IAQ3EGRFTGH7JKLMNP')],
  ['storage secret', 'config.json', v => JSON.stringify({ storage: { secretAccessKey: v } }), fake('stor/age', 'SecretQ3EGRF+TGH7JKLMNP')],
  ['storage session token', 'config.json', v => JSON.stringify({ storage: { sessionToken: v } }), fake('storage', '-session-777')],
  ['service role key', 'config.json', v => JSON.stringify({ storage: { serviceRoleKey: v } }), fake('sb_', 'secret_role_login_4455')],
  ['login of a connected service', 'credentials.json', v => JSON.stringify({ version: 1, entries: { 'google:alice-example': { secret: { refresh_token: v } } } }), 'refresh_login_111'],
  ['connector token', 'connectors/slack.json', v => JSON.stringify({ accessToken: v }), fake('xo', 'xb-1234567890-connector-login')],
  ['connector cookie', 'connectors/claude.json', v => JSON.stringify({ cookie: `next=https://claude.example.test; sessionKey=${v}` }), fake('sk-', 'ant-sid01-cookieLogin4455667788990011')],
  ['password of a mounted brain', 'mounts.json', v => JSON.stringify({ mounts: [{ id: 'team', database_url: `postgres://app:${v}@db.acme-example.test/team` }] }), 'mount_login_222'],
  ['pending Google client secret', 'google-connect-pending.json', v => JSON.stringify({ client_secret: v }), fake('GOC', 'SPX-pendingClientLogin4455')],
  ['cached remote token', 'remote-tokens/0a1b.json', v => JSON.stringify({ access_token: v }), 'remote_login_333'],
  ['key in .env', '.env', v => `# keys\nOPENAI_API_KEY=${v}\n`, 'dotenv_login_444'],
  ['quoted key with a comment', 'env', v => `export VOYAGE_API_KEY="${v}" # prod\n`, 'envfile_login_555'],
  ['bare key with a comment', 'env', v => `export ANTHROPIC_API_KEY=${v} # prod\n`, 'envfile_login_666'],
  ['key with spaces around the equals sign', 'env', v => `GOOGLE_API_KEY = '${v}'\n`, 'envfile_login_777'],
  ['key that a later line empties', 'env', v => `export VOYAGE_API_KEY=${v}\nexport VOYAGE_API_KEY=""\n`, 'envfile_login_888'],
  ['password with a quote in it', 'env', v => `export DB_PASSWORD='${v.replaceAll("'", `'\\''`)}'\n`, "envfile'login'999"],
  ['password with escaped signs in it', 'env', v => `export DB_PASSWORD="${v.replace(/["$]/g, '\\$&')}" # local\n`, 'env"file$login" 1010'],
  ['server admin token', 'serve/admin-token', v => `${v}\n`, 'ab12'.repeat(16)],
  ['Wakeshift key', 'wakeshift.key', v => v, fake('ws', 't_', 'WakeshiftLogin4455')],
  ['Wakeshift secret', 'wakeshift.secret', v => v, 'wakeshift_login_123'],
  ['secret store key', 'secret-store/keys/0011223344556677.key', v => `${v}\n`, 'U3RvcmVLZXlMb2dpbjQ0NTU2Njc3ODg5OTAwMTEyMjM='],
];
const PLAIN_KEY = ['ghp', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_');

const FAKE_CLAUDE = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'fake' });
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  for (let nl = buf.indexOf('\\n'); nl !== -1; nl = buf.indexOf('\\n')) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const asked = JSON.parse(line).message?.content?.[0]?.text ?? '';
    const text = asked === 'PRINT_HOOK_TOKEN'
      ? JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'bridge-client.json'), 'utf8')).hook_token
      : asked;
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'It says ' + text } } });
    emit({ type: 'result', subtype: 'end_turn', session_id: 'fake' });
  }
});
process.on('SIGTERM', () => process.exit(0));
`;

describe('a session on a worker with its own logins', () => {
  let root: string;
  let session: RelayV2ManagedSession;
  const events: RelayV2DriverEmittedEvent[] = [];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-rv2-host-'));
    chmodSync(root, 0o700);
    const cwd = join(root, 'repo');
    mkdirSync(cwd);
    mkdirSync(join(root, '.gbrain'));
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ database_url: `postgres://app:${DB_PASSWORD}@db.acme-example.test/brain` }));
    const passwordFile = join(root, 'opencode.pw');
    writeFileSync(passwordFile, GATEWAY_PASSWORD, { mode: 0o600 });
    const fake = join(root, 'fake-claude.ts');
    writeFileSync(fake, FAKE_CLAUDE);
    const registry = new RelayV2DriverRegistry({
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, ANTHROPIC_API_KEY: 'test', [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fake}` },
      ecosystemDrivers: {
        hermes_gateway: { url: 'ws://127.0.0.1:1', token: GATEWAY_TOKEN },
        opencode_v2: { base_url: 'http://127.0.0.1:1', password_file: passwordFile },
        openclaw_gateway: { url: 'ws://127.0.0.1:1', token_file: join(root, 'missing') },
      },
    });
    session = await registry.startManagedSession({
      sessionId: 'ses_host_secrets', harnessId: 'claude-code', driverId: CLAUDE_CLI_DRIVER_ID, cwd,
      sanitizeOpts: { allowedWorkspaceRoots: [cwd] }, onEvent: (ev) => events.push(ev),
    }, await registry.probeAll({ harnessFilter: 'claude-code' }));
  });

  afterAll(async () => {
    await session?.stopGraceful(500);
    rmSync(root, { recursive: true, force: true });
  });

  async function ask(text: string): Promise<string> {
    const from = events.length;
    await session.sendPromptTurn(text);
    return JSON.stringify(events.slice(from));
  }

  test("a key of the user's own reaches the event stream", async () => {
    expect(await ask(PLAIN_KEY)).toContain(PLAIN_KEY);
  });

  for (const [name, secret] of [['gateway token', GATEWAY_TOKEN], ['gateway password from a file', GATEWAY_PASSWORD], ['database password', DB_PASSWORD]] as const) {
    test(`the ${name} does not`, async () => {
      const out = await ask(secret);
      expect(out).toContain('message.complete');
      expect(out).not.toContain(secret);
    });
  }

  test('the hook token of the session does not', async () => {
    const out = await ask('PRINT_HOOK_TOKEN');
    expect(out).toContain('message.complete');
    expect(out).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe("logins in GBrain's own files", () => {
  let home: string;
  const write = (file: string, text: string): void => {
    mkdirSync(join(home, '.gbrain', file, '..'), { recursive: true });
    writeFileSync(join(home, '.gbrain', file), text);
  };
  const passes = (text: string, env: Record<string, string> = { HOME: home }): boolean => relayV2Sanitize({ text }, { env }).ok;

  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-rv2-files-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  for (const [name, file, text, value] of HOST_FILES) {
    test(`${name} (${file}) is blocked, in one piece and split over two chunks`, () => {
      write(file, text(value));
      expect(passes(`it is ${value} now`)).toBe(false);
      const stream = new RelayV2StreamSanitizer({ env: { HOME: home } });
      stream.push(`it is ${value.slice(0, 7)}`);
      stream.push(`${value.slice(7)} now`);
      expect(stream.finish().redacted).toBe(true);
    });
  }

  test('the same text passes when GBrain keeps no such login', () => {
    write('config.json', JSON.stringify({ engine: 'postgres' }));
    for (const [, , , value] of HOST_FILES) expect(passes(`it is ${value} now`)).toBe(true);
  });

  test('either meaning of GBRAIN_HOME works', () => {
    write('config.json', JSON.stringify({ openai_api_key: 'provider_login_888' }));
    expect(passes('provider_login_888', { GBRAIN_HOME: home })).toBe(false);
    expect(passes('provider_login_888', { GBRAIN_HOME: join(home, '.gbrain') })).toBe(false);
  });

  test('a token renewed while a session runs is blocked in that session too', async () => {
    write('credentials.json', JSON.stringify({ access_token: 'first_login_1111' }));
    const stream = new RelayV2StreamSanitizer({ env: { HOME: home } });
    write('credentials.json', JSON.stringify({ access_token: 'renewed_login_22222' }));
    await Bun.sleep(2_100);
    stream.push('it is renewed_login_22222');
    expect(stream.finish().redacted).toBe(true);
  });

  test('a saved key and password stay blocked when credentials.json is encrypted, also when its machine key comes back later', async () => {
    const machineKey = join(home, 'machine.key'), saved = ['made-up-saved-key-000111', 'made-up-saved-password'];
    writeFileSync(machineKey, 'MADE-UP-MACHINE-KEY\n', { mode: 0o600 });
    write('credentials.json', sealVault(JSON.stringify({ version: 1, clients: [], credentials: {
      'exa:default': { kind: 'api_key', secret: { token: saved[0] } }, 'site:default': { kind: 'bearer', secret: { token: saved[1] } },
    } }), lockKey(newVaultKey(), { id: 'mk_test', path: machineKey })));
    for (const value of saved) {
      expect([value, passes(`it is ${value} now`)]).toEqual([value, false]);
      const stream = new RelayV2StreamSanitizer({ env: { HOME: home } });
      stream.push(`it is ${value.slice(0, 7)}`);
      stream.push(`${value.slice(7)} now`);
      expect(stream.finish().redacted).toBe(true);
    }
    const env = { HOME: home, GBRAIN_MOUNTS_PATH: join(home, 'none.json') }; // its own cache entry
    renameSync(machineKey, `${machineKey}.away`);
    expect(passes(saved[0]!, env)).toBe(true);
    renameSync(`${machineKey}.away`, machineKey);
    await Bun.sleep(2_100);
    expect(passes(saved[0]!, env)).toBe(false);
  });

  test('harmless settings and a plain local password do not block ordinary text', () => {
    write('config.json', JSON.stringify({ engine: 'postgres', schema_pack: 'gbrain-everything', embedding_model: 'openai:text-embedding-3-large', secrets: { on_push: 'refuse' },
      database_url: 'postgres://postgres:postgres@localhost:5432/brain?sslrootcert=/etc/ssl/certs/ca-certificates.crt&application_name=gbrain-prod-worker' }));
    write('upgrade-state.json', JSON.stringify({ version: '0.60.882.0', commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334' }));
    for (const text of ['postgres', 'gbrain-everything', 'openai:text-embedding-3-large', '/etc/ssl/certs/ca-certificates.crt', 'gbrain-prod-worker', '0.60.882.0', 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334']) {
      expect([text, passes(`uses ${text} here`)]).toEqual([text, true]);
    }
    expect(passes('postgres://postgres:postgres@localhost:5432/brain?sslrootcert=/etc/ssl/certs/ca-certificates.crt&application_name=gbrain-prod-worker')).toBe(false);
  });

  test('broken files, a folder and a pipe with such a name stop nothing', () => {
    write('config.json', '{broken');
    write('mounts.json/keep', '');
    execFileSync('mkfifo', [join(home, '.gbrain', 'env')]);
    write('.env', 'OPENAI_API_KEY=dotenv_login_444');
    expect(passes('fine')).toBe(true);
    expect(passes('dotenv_login_444')).toBe(false);
  });

  test('a worker sends no approval or artifact that holds one', async () => {
    write('config.json', JSON.stringify({ openai_api_key: 'provider_login_888' }));
    const sent: string[] = [];
    const daemon = new RelayV2WorkerDaemon({
      env: { HOME: home, WORKER_API_KEY: 'worker_env_login_1' }, ecosystemDrivers: { hermes_gateway: { url: 'ws://127.0.0.1:1', token: GATEWAY_TOKEN } },
      rpc: { submitApproval: async (payload: { native_request_id: string }) => { sent.push(payload.native_request_id); return { ok: true, status: 200, data: {} }; } },
    } as unknown as ConstructorParameters<typeof RelayV2WorkerDaemon>[0]);
    daemon.selfFence.checkSessionSync = () => true;
    const forward = (id: string, argv: string[]) => (daemon as unknown as { forwardApprovalRequest(session: string, epoch: number, req: unknown): Promise<void> })
      .forwardApprovalRequest('ses_approval', 1, { native_request_id: id, action_kind: 'command', action: { argv } });
    await forward('config-key', ['curl', '-H', 'Authorization: Bearer provider_login_888']);
    await forward('gateway-token', ['echo', GATEWAY_TOKEN]);
    await forward('worker-env', ['echo', 'worker_env_login_1']);
    await forward('users-own-key', ['echo', PLAIN_KEY]);
    expect(sent).toEqual(['users-own-key']);

    const uploaded: string[] = [];
    const rpc = new RelayV2WorkerRpcClient({ mode: 'uds', socketPath: join(home, 'none.sock'), bearerToken: 'none' });
    rpc.uploadArtifactPart = async (part) => { uploaded.push(String(part.content)); return { ok: true, status: 200, data: {} }; };
    const sanitizeOpts = (daemon as unknown as { registry: RelayV2DriverRegistry }).registry.hostSanitizeOpts();
    for (const text of ['provider_login_888', GATEWAY_TOKEN, 'worker_env_login_1', PLAIN_KEY]) {
      const out = await rpc.uploadArtifact({ target_id: 't', worker_incarnation_id: 'w', session_id: 's', lease_epoch: 1, artifact_ref: 'a', kind: 'transcript_snapshot', content: `it is ${text}`, sanitizeOpts });
      expect([text, out.ok]).toEqual([text, text === PLAIN_KEY]);
    }
    expect(uploaded).toEqual([`it is ${PLAIN_KEY}`]);
  });
});

test("a question from Claude that shows the session's hook token is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-rv2-hook-'));
  chmodSync(root, 0o700);
  const shown: string[] = [];
  const bridge = await ClaudeHookUdsBridge.start({ sessionId: 'ses_hook', workspaceRoot: root, socketDir: root, hookTimeoutMs: 200, onApprovalRequest: ev => { shown.push(ev.display_summary ?? ''); } });
  try {
    const ask = (message: string) => sendClaudeHookUdsRequest(bridge.socketPath, { hook_token: bridge.hookToken, session_id: 'ses_hook', nonce: randomUUID(), hook_event_name: 'Elicitation', mode: 'form', message });
    await ask(`the token is ${bridge.hookToken}`);
    await ask('which colour?');
    expect(shown).toEqual(['which colour?']);
  } finally {
    await bridge.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('private keys GBrain hands out or serves with', () => {
  for (const kind of ['ed25519', 'x25519'] as const) {
    test(`a ${kind} key is blocked whole, in JSON and split over two chunks`, () => {
      const pem = (kind === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519')).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      expect(relayV2Sanitize({ text: pem }, { env: {} }).ok).toBe(false);
      expect(relayV2Sanitize({ text: JSON.stringify({ key: pem }) }, { env: {} }).ok).toBe(false);
      const stream = new RelayV2StreamSanitizer({ env: {} });
      const emitted = stream.push(pem.slice(0, 60)).emit + stream.push(pem.slice(60)).emit + stream.finish().emit;
      expect(emitted).toBe('');
      expect(stream.isRedacted).toBe(true);
    });
  }

  test('a TLS key the server was started with is blocked by any full line of it', () => {
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const line = pem.split('\n')[5]!;
    expect(line.length).toBe(64);
    expect(relayV2Sanitize({ text: `line: ${line}` }, { env: {}, extraNeedles: [pem] }).ok).toBe(false);
    expect(relayV2Sanitize({ text: '-----BEGIN PRIVATE KEY-----' }, { env: {}, extraNeedles: [pem] }).ok).toBe(true);
  });
});

test('a handoff bundle with a key is refused by the store too, a tool output with one is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-rv2-artifact-'));
  chmodSync(dir, 0o700);
  const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite'), env: {} });
  try {
    const save = (kind: 'handoff_manifest' | 'tool_output') => () =>
      storeVerifiedArtifactInStore(store, { session_id: 'no-such-session', artifact_ref: 'art_1', kind, parts: [`+const token = "${PLAIN_KEY}";`] });
    expect(save('handoff_manifest')).toThrow(/held a secret/);
    expect(save('tool_output')).not.toThrow(/held a secret/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
