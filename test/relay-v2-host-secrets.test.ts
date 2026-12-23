/**
 * Relay v2 sessions pass text on, but never a login GBrain itself uses on the
 * worker's machine: gateway passwords and tokens, what GBrain's own config,
 * credential, mount and env files hold, the hook token of the session, relay
 * and TLS private keys.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_CLI_BIN_ENV_VAR, CLAUDE_CLI_DRIVER_ID } from '../src/relay-session/drivers/claude-cli.ts';
import { RelayV2DriverRegistry } from '../src/relay-session/drivers/registry.ts';
import type { RelayV2DriverEmittedEvent, RelayV2ManagedSession } from '../src/relay-session/drivers/stream-helpers.ts';
import { RelayV2StreamSanitizer, relayV2Sanitize } from '../src/relay-session/sanitize.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import { storeVerifiedArtifactInStore } from '../src/relay-session/store-ops.ts';

const GATEWAY_TOKEN = ['hermes', 'login', 'value', '123456'].join('_');
const GATEWAY_PASSWORD = ['opencode', 'login', 'value', '654321'].join('_');
const DB_PASSWORD = ['database', 'login', 'value', '777'].join('_');
const PROVIDER_KEY = ['sk', 'proj', 'provider', 'login', 'value', '888'].join('-');
const PROXY_PASSWORD = ['proxy', 'login', 'value', '999'].join('_');
const REFRESH_TOKEN = ['refresh', 'login', 'value', '111'].join('_');
const MOUNT_PASSWORD = ['mount', 'login', 'value', '222'].join('_');
const ENV_FILE_KEY = ['envfile', 'login', 'value', '333'].join('_');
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
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({
      database_url: ['postgres://app', ':', DB_PASSWORD, '@db.acme-example.test/brain'].join(''), openai_api_key: PROVIDER_KEY,
      provider_base_urls: { litellm: ['https://app', ':', PROXY_PASSWORD, '@proxy.acme-example.test/v1'].join('') },
    }));
    writeFileSync(join(root, '.gbrain', 'credentials.json'), JSON.stringify({ version: 1, entries: { 'google:alice-example': { secret: { refresh_token: REFRESH_TOKEN } } } }));
    writeFileSync(join(root, '.gbrain', 'mounts.json'), JSON.stringify({ mounts: [{ id: 'team', database_url: ['postgres://app', ':', MOUNT_PASSWORD, '@db.acme-example.test/team'].join('') }] }));
    writeFileSync(join(root, '.gbrain', 'env'), `# set by the installer\nexport VOYAGE_API_KEY="${ENV_FILE_KEY}"\n`);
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

  for (const [name, secret] of [['gateway token', GATEWAY_TOKEN], ['gateway password from a file', GATEWAY_PASSWORD], ['database password', DB_PASSWORD],
    ['provider key GBrain is set up with', PROVIDER_KEY], ['password of a provider address', PROXY_PASSWORD],
    ['login of a connected service', REFRESH_TOKEN], ['password of a mounted brain', MOUNT_PASSWORD], ["key in GBrain's env file", ENV_FILE_KEY]] as const) {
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
