/**
 * gbrain google connect (src/commands/google.ts:runGoogleConnect) —
 * command-layer orchestration of the BYO two-step paste flow, the relay
 * gates, and the connect funnel heartbeats — plus gbrain google calendars
 * (runGoogleCalendars): account resolution, the --json envelope, and the
 * human listing.
 *
 * Serial file: swaps globalThis.fetch in beforeEach/afterEach (both commands
 * capture the global at call time), pins process.stdin.isTTY to non-TTY so
 * the paste flow deterministically takes the two-invocation agent path, and
 * stubs process.exit (handleCredError hard-exits on credential errors; the
 * calendars account-resolution branches exit 2).
 *
 * Every test runs under a fresh GBRAIN_HOME (via withEnv), so the vault,
 * the pending-connect file, and heartbeat.jsonl are all fixture-local and the
 * developer's real ~/.gbrain is never touched. Synthetic data only.
 */

import { describe, expect, test, beforeEach, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCreds } from '../src/commands/creds.ts';
import { runGoogleCalendars, runGoogleConnect, runGoogleDisconnect } from '../src/commands/google.ts';
import { CredentialError } from '../src/core/creds/errors.ts';
import { exportBundle, importBundle } from '../src/core/creds/export.ts';
import { GoogleTokenProvider, type FetchImpl } from '../src/core/creds/providers/google.ts';
import { FileVaultBackend, type CredentialEntry, type ProviderClientRecord, type VaultFileShape } from '../src/core/creds/vault.ts';
import {
  currentExitCode,
  _resetCliExitVerdictForTests,
} from '../src/core/cli-force-exit.ts';
import { withEnv } from './helpers/with-env.ts';
import * as linkedSources from '../src/core/google/linked-sources.ts';

const CLIENT_ID = '123456-abcdef.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-test-secret-0000';
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

// ── Mock global fetch (token + userinfo + sendAs + calendarList endpoints) ───

interface FetchCall {
  url: string;
  body: string;
}

let fetchCalls: FetchCall[] = [];
let userinfoEmail = 'a@example.com';
/** When set, the fake token endpoint reports this space-delimited GRANTED scope set. */
let tokenScope: string | undefined;
/** Rows the fake Calendar API's calendarList returns (runGoogleCalendars). */
let calendarListItems: Array<Record<string, unknown>> = [];

const realFetch = globalThis.fetch;
const stdinTtyDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  fetchCalls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
  const u = new URL(url);
  if (u.hostname === 'oauth2.googleapis.com') {
    return json({
      access_token: 'ya29.fresh-access',
      refresh_token: '1//fresh-refresh',
      expires_in: 3600,
      ...(tokenScope ? { scope: tokenScope } : {}),
    });
  }
  if (u.hostname === 'openidconnect.googleapis.com') {
    return json({ email: userinfoEmail });
  }
  if (u.hostname === 'gmail.googleapis.com' && u.pathname.includes('/settings/sendAs')) {
    return json({ sendAs: [{ sendAsEmail: 'a@example.com' }, { sendAsEmail: 'alias@example.com' }] });
  }
  if (u.hostname === 'www.googleapis.com' && u.pathname === '/calendar/v3/users/me/calendarList') {
    return json({ items: calendarListItems });
  }
  throw new Error(`unexpected fetch in test: ${url}`);
}) as typeof fetch;

beforeEach(() => {
  fetchCalls = [];
  userinfoEmail = 'a@example.com';
  tokenScope = undefined;
  calendarListItems = [];
  globalThis.fetch = mockFetch;
  // Deterministic non-TTY: the paste flow must take the two-invocation agent
  // path even when a developer runs bun test from a live terminal.
  Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
  _resetCliExitVerdictForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (stdinTtyDesc) Object.defineProperty(process.stdin, 'isTTY', stdinTtyDesc);
  _resetCliExitVerdictForTests();
});

// ── Fixture helpers ──────────────────────────────────────────────────────────

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), 'gbrain-connect-'));
}

function gdir(home: string): string {
  return join(home, '.gbrain');
}

function vaultPath(home: string): string {
  return join(gdir(home), 'credentials.json');
}

function pendingPath(home: string): string {
  return join(gdir(home), 'google-connect-pending.json');
}

function heartbeatPath(home: string): string {
  return join(gdir(home), 'integrations', 'google', 'heartbeat.jsonl');
}

function readVault(home: string): VaultFileShape {
  return JSON.parse(readFileSync(vaultPath(home), 'utf-8')) as VaultFileShape;
}

function writeVault(home: string, clients: ProviderClientRecord[], credentials: Record<string, CredentialEntry> = {}): void {
  mkdirSync(gdir(home), { recursive: true });
  writeFileSync(vaultPath(home), JSON.stringify({ version: 1, clients, credentials }, null, 2) + '\n', 'utf-8');
}

function googleClient(): ProviderClientRecord {
  return { provider: 'google', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, created_at: new Date().toISOString() };
}

interface PendingShape {
  state: string;
  verifier: string;
  redirect_uri: string;
  scopes: string[];
  client_id: string;
  account_hint?: string;
  created_at: string;
}

function writePendingFile(home: string, over: Partial<PendingShape> = {}): PendingShape {
  const p: PendingShape = {
    state: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
    verifier: 'test-code-verifier-0000000000000000000000000000',
    redirect_uri: 'http://127.0.0.1:41999/',
    scopes: ['openid', 'email', GMAIL_SCOPE],
    client_id: CLIENT_ID,
    created_at: new Date().toISOString(),
    ...over,
  };
  mkdirSync(gdir(home), { recursive: true });
  writeFileSync(pendingPath(home), JSON.stringify(p, null, 2), { mode: 0o600 });
  return p;
}

function readHeartbeats(home: string): Array<{ event: string; status: string; details?: Record<string, unknown> }> {
  if (!existsSync(heartbeatPath(home))) return [];
  return readFileSync(heartbeatPath(home), 'utf-8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { event: string; status: string; details?: Record<string, unknown> });
}

function writeClientJsonFile(home: string): string {
  const p = join(home, 'client_secret_test.json');
  writeFileSync(
    p,
    JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: ['http://localhost'],
      },
    }),
    'utf-8',
  );
  return p;
}

interface Captured {
  out: string;
  err: string;
  verdict: number;
  exitCalled: number | undefined;
}

async function captured(fn: () => Promise<void>): Promise<Captured> {
  const outOrig = process.stdout.write.bind(process.stdout);
  const errOrig = process.stderr.write.bind(process.stderr);
  const exitOrig = process.exit;
  const prevExitCode = process.exitCode;
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  let exitCalled: number | undefined;
  _resetCliExitVerdictForTests();
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    outChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    errChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  process.exit = ((code?: number) => {
    exitCalled = code ?? 0;
    throw new Error('__exit__');
  }) as typeof process.exit;
  try {
    await fn();
  } catch (e) {
    if ((e as Error).message !== '__exit__') throw e;
  } finally {
    process.exit = exitOrig;
    process.stdout.write = outOrig;
    process.stderr.write = errOrig;
  }
  const verdict = currentExitCode();
  _resetCliExitVerdictForTests();
  process.exitCode = prevExitCode ?? 0;
  return { out: outChunks.join(''), err: errChunks.join(''), verdict, exitCalled };
}

/** Env base for every connect run: fixture home, no ambient client creds. */
function connectEnv(home: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GBRAIN_HOME: home,
    GOOGLE_CLIENT_ID: undefined,
    GOOGLE_CLIENT_SECRET: undefined,
    GBRAIN_OAUTH_RELAY_URL: undefined,
    ...extra,
  };
}

function parseErrorEnvelope(out: string): { ok: boolean; status: string; error: { code: string } } {
  return JSON.parse(out) as { ok: boolean; status: string; error: { code: string } };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('runGoogleConnect — needs_client_credentials (non-TTY, no creds anywhere)', () => {
  test('--json envelope: status, [SHOW USER] checklist in next_action, verdict 2', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      const r = await captured(() => runGoogleConnect(['--json']));
      const env = JSON.parse(r.out) as {
        ok: boolean;
        status: string;
        next_action: { command: string; user_message: string };
      };
      expect(env.ok).toBe(false);
      expect(env.status).toBe('needs_client_credentials');
      expect(env.next_action.command).toContain('--client-json');
      expect(env.next_action.user_message).toContain('[SHOW USER]');
      expect(env.next_action.user_message).toContain('[/SHOW USER]');
      expect(env.next_action.user_message).toContain('console.cloud.google.com');
      expect(r.verdict).toBe(2);
      expect(r.exitCalled).toBeUndefined(); // soft verdict, not a hard exit
      // Funnel: the attempt was recorded.
      expect(readHeartbeats(home).map((h) => h.event)).toContain('connect_started');
    });
  });

  test('human output prints the GCP checklist block verbatim', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      const r = await captured(() => runGoogleConnect([]));
      expect(r.out).toContain('[SHOW USER]');
      expect(r.out).toContain('Desktop app');
      expect(r.out).toContain('gbrain google connect --client-json');
      expect(r.verdict).toBe(2);
    });
  });
});

describe('runGoogleConnect — two-step paste flow', () => {
  test('step 1: --client-json + --paste (non-TTY) → awaiting_consent, 0600 pending file, client waits there until consent', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      const clientJson = writeClientJsonFile(home);
      const r = await captured(() =>
        runGoogleConnect(['--client-json', clientJson, '--paste', '--scopes', 'gmail', '--json']),
      );
      const env = JSON.parse(r.out) as {
        ok: boolean;
        status: string;
        next_action: { command: string; user_message: string };
      };
      expect(env.ok).toBe(false);
      expect(env.status).toBe('awaiting_consent');
      expect(env.next_action.command).toContain('--code');
      expect(env.next_action.user_message).toContain('[SHOW USER]');
      expect(env.next_action.user_message).toContain('accounts.google.com');
      expect(r.verdict).toBe(2);

      // Pending file: exists, secret-tight permissions, narrowed scope grant.
      expect(existsSync(pendingPath(home))).toBe(true);
      expect(statSync(pendingPath(home)).mode & 0o777).toBe(0o600);
      const pending = JSON.parse(readFileSync(pendingPath(home), 'utf-8')) as PendingShape;
      expect(pending.state).toMatch(/^[0-9a-f]{32}$/);
      expect(pending.scopes).toEqual(['openid', 'email', GMAIL_SCOPE]); // gmail-only + base
      expect(pending.client_id).toBe(CLIENT_ID);

      // GST-3849: the client is stored only together with a verified grant,
      // so before consent it waits in the 0600 pending record, not the vault.
      expect((pending as PendingShape & { client_secret?: string }).client_secret).toBeTruthy();
      expect(existsSync(join(home, '.gbrain', 'credentials.json')) ? readVault(home).clients : []).toHaveLength(0);

      // Funnel heartbeats so far.
      const events = readHeartbeats(home).map((h) => h.event);
      expect(events).toContain('connect_started');
      expect(events).toContain('client_creds_ok');
      expect(events).not.toContain('consent_ok');
    });
  });

  test('step 2: --code with the matching state → vault entry with the PENDING scopes, consent_ok heartbeat', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      // Step 1 narrows to gmail; step 2 passes NO --scopes, so a naive
      // implementation would stamp the default all-services scopes.
      const clientJson = writeClientJsonFile(home);
      await captured(() =>
        runGoogleConnect(['--client-json', clientJson, '--paste', '--scopes', 'gmail', '--json']),
      );
      const pending = JSON.parse(readFileSync(pendingPath(home), 'utf-8')) as PendingShape;

      const redirect = `http://127.0.0.1:41999/?code=4%2Fauthcode-test&state=${pending.state}`;
      const r = await captured(() => runGoogleConnect(['--code', redirect, '--json']));
      const env = JSON.parse(r.out) as {
        ok: boolean;
        status: string;
        account: string;
        scopes: string[];
        client_ref: string;
        next_action: { command: string };
      };
      expect(env.ok).toBe(true);
      expect(env.status).toBe('connected');
      expect(env.account).toBe('a@example.com');
      // The step-1 grant is the truth: gmail-only + base, never the defaults.
      expect(env.scopes).toEqual(['openid', 'email', GMAIL_SCOPE]);
      expect(env.client_ref).toBe('byo');
      expect(env.next_action.command).toContain('gbrain sources add');
      expect(env.next_action.command).toContain('--kind google --account a@example.com');
      expect(r.verdict).toBe(0);

      // Vault entry written with the tokens + sendAs identity set.
      const vault = readVault(home);
      const entry = vault.credentials['google:a@example.com'];
      expect(entry).toBeDefined();
      expect(entry.secret.access_token).toBe('ya29.fresh-access');
      expect(entry.secret.refresh_token).toBe('1//fresh-refresh');
      expect(entry.meta.scopes).toEqual(['openid', 'email', GMAIL_SCOPE]);
      expect(entry.meta.sendas_aliases).toEqual(['a@example.com', 'alias@example.com']);

      // The exchange bound the PKCE verifier + code from the pending flow.
      const tokenCall = fetchCalls.find((c) => c.url.includes('oauth2.googleapis.com'));
      expect(tokenCall).toBeDefined();
      const params = new URLSearchParams(tokenCall!.body);
      expect(params.get('grant_type')).toBe('authorization_code');
      expect(params.get('code')).toBe('4/authcode-test');
      expect(params.get('code_verifier')).toBe(pending.verifier);
      expect(params.get('redirect_uri')).toBe(pending.redirect_uri);

      // Pending state consumed; funnel complete.
      expect(existsSync(pendingPath(home))).toBe(false);
      const events = readHeartbeats(home).map((h) => h.event);
      expect(events).toContain('connect_started');
      expect(events).toContain('client_creds_ok');
      expect(events).toContain('consent_ok');
      expect(events).not.toContain('connect_error');
    });
  });

  test('narrowed grant: the token response `scope` field wins over the requested set in meta.scopes', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      // Step 1 requests the full default set (no --scopes → all 3 services)...
      const clientJson = writeClientJsonFile(home);
      await captured(() => runGoogleConnect(['--client-json', clientJson, '--paste', '--json']));
      const pending = JSON.parse(readFileSync(pendingPath(home), 'utf-8')) as PendingShape;
      expect(pending.scopes).toHaveLength(5); // openid + email + gmail/calendar/contacts

      // ...but the user unchecked calendar + contacts on the consent screen.
      // Google reports the NARROWED grant in the token response's `scope` —
      // and THAT is what the vault must persist, not the requested set.
      tokenScope = `openid email ${GMAIL_SCOPE}`;
      const redirect = `http://127.0.0.1:41999/?code=4%2Fauthcode-test&state=${pending.state}`;
      const r = await captured(() => runGoogleConnect(['--code', redirect, '--json']));
      const env = JSON.parse(r.out) as { ok: boolean; status: string; scopes: string[] };
      expect(env.ok).toBe(true);
      expect(env.status).toBe('connected');
      expect(env.scopes).toEqual(['openid', 'email', GMAIL_SCOPE]);
      expect(r.verdict).toBe(0);

      const entry = readVault(home).credentials['google:a@example.com'];
      expect(entry).toBeDefined();
      expect(entry.meta.scopes).toEqual(['openid', 'email', GMAIL_SCOPE]); // exactly the grant
    });
  });

  test('--code with a WRONG state → state_mismatch error envelope, hard exit 1', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      writeVault(home, [googleClient()]);
      const pending = writePendingFile(home);
      const redirect = `http://127.0.0.1:41999/?code=4%2Fabc&state=not-${pending.state}`;
      const r = await captured(() => runGoogleConnect(['--code', redirect, '--json']));
      const env = parseErrorEnvelope(r.out);
      expect(env.ok).toBe(false);
      expect(env.status).toBe('error');
      expect(env.error.code).toBe('state_mismatch');
      expect(r.exitCalled).toBe(1);
      // No token exchange ever fired.
      expect(fetchCalls.filter((c) => c.url.includes('oauth2.googleapis.com'))).toHaveLength(0);
      // The failure funnel recorded exactly one connect_error.
      const errors = readHeartbeats(home).filter((h) => h.event === 'connect_error');
      expect(errors).toHaveLength(1);
      expect(errors[0].details?.code).toBe('state_mismatch');
    });
  });

  test('--code against an EXPIRED pending (backdated created_at) → consent_timeout', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      writeVault(home, [googleClient()]);
      const pending = writePendingFile(home, {
        created_at: new Date(Date.now() - 11 * 60_000).toISOString(), // TTL is 10min
      });
      const redirect = `http://127.0.0.1:41999/?code=4%2Fabc&state=${pending.state}`;
      const r = await captured(() => runGoogleConnect(['--code', redirect, '--json']));
      const env = parseErrorEnvelope(r.out);
      expect(env.error.code).toBe('consent_timeout');
      expect(r.exitCalled).toBe(1);
      // The stale pending file was purged on read.
      expect(existsSync(pendingPath(home))).toBe(false);
    });
  });

  test('wrong_account_consented: --account a@ but userinfo says b@ → error, NO vault entry, ONE connect_error', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      writeVault(home, [googleClient()]);
      const pending = writePendingFile(home, { account_hint: 'a@example.com' });
      userinfoEmail = 'b@example.com'; // the user picked the wrong account in the browser
      const redirect = `http://127.0.0.1:41999/?code=4%2Fabc&state=${pending.state}`;
      const r = await captured(() =>
        runGoogleConnect(['--code', redirect, '--account', 'a@example.com', '--json']),
      );
      const env = parseErrorEnvelope(r.out);
      expect(env.ok).toBe(false);
      expect(env.error.code).toBe('wrong_account_consented');
      expect(r.exitCalled).toBe(1);
      // The tokens were never stored — for either account.
      expect(Object.keys(readVault(home).credentials)).toHaveLength(0);
      // Exactly ONE connect_error heartbeat (handleCredError is the single
      // funnel emission point), and no consent_ok.
      const beats = readHeartbeats(home);
      expect(beats.filter((h) => h.event === 'connect_error')).toHaveLength(1);
      expect(beats.map((h) => h.event)).not.toContain('consent_ok');
    });
  });
});

describe('runGoogleConnect — relay gates', () => {
  test('--via http://evil.example → relay_unreachable (refuses non-https custody)', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      const r = await captured(() => runGoogleConnect(['--via', 'http://evil.example', '--json']));
      const env = parseErrorEnvelope(r.out);
      expect(env.ok).toBe(false);
      expect(env.error.code).toBe('relay_unreachable');
      expect(r.exitCalled).toBe(1);
      expect(fetchCalls).toHaveLength(0); // never talked to the evil host
    });
  });

  test('--via gbrain.io without GBRAIN_OAUTH_RELAY_URL → relay_disabled (feature gate off)', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      const r = await captured(() => runGoogleConnect(['--via', 'gbrain.io', '--json']));
      const env = parseErrorEnvelope(r.out);
      expect(env.error.code).toBe('relay_disabled');
      expect(r.exitCalled).toBe(1);
      expect(fetchCalls).toHaveLength(0);
    });
  });
});

// ── runGoogleCalendars ───────────────────────────────────────────────────────

const FAMILY_CAL_ID = 'family0123456789@group.calendar.google.com';
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

/**
 * A connected account whose cached access token is still fresh (well past the
 * provider's 5-minute refresh margin), so the Calendar client never touches
 * the token endpoint: fetchCalls holds exactly the calendarList request.
 */
function googleEntry(email: string): CredentialEntry {
  return {
    id: `google:${email}`,
    provider: 'google',
    kind: 'oauth2',
    client_ref: 'byo',
    secret: {
      access_token: 'ya29.cached-access',
      refresh_token: '1//cached-refresh',
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    },
    meta: {
      account: email,
      scopes: ['openid', 'email', CALENDAR_SCOPE],
      client_id: CLIENT_ID,
      connected_at: new Date().toISOString(),
    },
  };
}

function connectedVault(home: string, ...emails: string[]): void {
  const credentials: Record<string, CredentialEntry> = {};
  for (const email of emails) credentials[`google:${email}`] = googleEntry(email);
  writeVault(home, [googleClient()], credentials);
}

interface CalendarsEnvelope {
  ok: boolean;
  status: string;
  account: string;
  calendars: Array<{ id: string; summary: string; primary: boolean; accessRole: string }>;
  next_action?: { command?: string; user_message?: string };
}

/**
 * Bun's console.error does NOT route through the process.stderr.write stub
 * that `captured` installs, so the account-resolution branches (which report
 * via console.error before exit 2) are observed through a spy instead.
 */
async function withConsoleErrorSpy(fn: () => Promise<void>): Promise<string> {
  const spy = spyOn(console, 'error').mockImplementation(() => {});
  let lines: string[] = [];
  try {
    await fn();
  } finally {
    lines = spy.mock.calls.map((call) => call.map(String).join(' '));
    spy.mockRestore();
  }
  return lines.join('\n');
}

describe('runGoogleCalendars', () => {
  beforeEach(() => {
    calendarListItems = [
      { id: 'a@example.com', summary: 'A Example', primary: true, accessRole: 'owner' },
      { id: FAMILY_CAL_ID, summary: 'Family', accessRole: 'reader' },
    ];
  });

  test('no connected Google account → exit 2 pointing at `gbrain google connect`, no API call', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      writeVault(home, [googleClient()]); // client on file, zero accounts
      let r: Captured | undefined;
      const errs = await withConsoleErrorSpy(async () => {
        r = await captured(() => runGoogleCalendars(['--json']));
      });
      expect(r?.exitCalled).toBe(2);
      expect(errs).toContain('No connected Google account');
      expect(errs).toContain('gbrain google connect');
      expect(r?.out).toBe('');
      expect(fetchCalls).toHaveLength(0);
    });
  });

  test('two connected accounts and no --account → exit 2 naming both', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      connectedVault(home, 'a@example.com', 'b@example.com');
      let r: Captured | undefined;
      const errs = await withConsoleErrorSpy(async () => {
        r = await captured(() => runGoogleCalendars([]));
      });
      expect(r?.exitCalled).toBe(2);
      expect(errs).toContain('Multiple Google accounts connected');
      expect(errs).toContain('--account <email>');
      expect(errs).toContain('a@example.com');
      expect(errs).toContain('b@example.com');
      expect(fetchCalls).toHaveLength(0);
    });
  });

  test('--account not in the vault → CredentialError not_connected naming the normalized account, no API call', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      connectedVault(home, 'a@example.com');
      let thrown: unknown;
      try {
        await captured(() => runGoogleCalendars(['--account', 'Nobody@Example.com']));
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(CredentialError);
      const err = thrown as CredentialError;
      expect(err.code).toBe('not_connected');
      expect(err.problem).toContain('nobody@example.com');
      expect(err.problem).toContain('gbrain google connect --account nobody@example.com');
      expect(fetchCalls).toHaveLength(0);
    });
  });

  test('--json emits the standard envelope: ok + status + account + calendars[] with the primary flagged', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      connectedVault(home, 'a@example.com');
      const r = await captured(() => runGoogleCalendars(['--json']));
      expect(r.exitCalled).toBeUndefined();
      expect(r.verdict).toBe(0);
      const env = JSON.parse(r.out) as CalendarsEnvelope;
      // The shared Google command contract (docs/guides/google-connect.md,
      // "For agents"): every --json response carries ok + status.
      expect(env.ok).toBe(true);
      expect(env.status).toBe('ok');
      expect(env.account).toBe('a@example.com');
      expect(env.calendars).toEqual([
        { id: 'a@example.com', summary: 'A Example', primary: true, accessRole: 'owner' },
        { id: FAMILY_CAL_ID, summary: 'Family', primary: false, accessRole: 'reader' },
      ]);
      expect(env.calendars.filter((c) => c.primary)).toHaveLength(1);
      // The follow-on command rides in next_action so an agent needs no
      // human-text parsing to learn how to ingest a secondary calendar.
      expect(env.next_action?.command).toContain('gbrain sources add');
      expect(env.next_action?.command).toContain('--account a@example.com');
      expect(env.next_action?.command).toContain('--calendar-id');
      // One calendarList round-trip; the cached token means no refresh call.
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toContain('/calendar/v3/users/me/calendarList');
    });
  });

  test('human output marks the primary with * and prints the sources add --calendar-id hint', async () => {
    const home = freshHome();
    await withEnv(connectEnv(home), async () => {
      connectedVault(home, 'a@example.com');
      const r = await captured(() => runGoogleCalendars(['--account', 'a@example.com']));
      expect(r.exitCalled).toBeUndefined();
      expect(r.verdict).toBe(0);
      expect(r.out).toContain('Calendars readable by a@example.com');
      expect(r.out).toContain('* A Example');
      expect(r.out).not.toContain('* Family');
      expect(r.out).toContain(`id: ${FAMILY_CAL_ID}`);
      expect(r.out).toContain('access: reader');
      expect(r.out).toContain('(* = primary');
      expect(r.out).toContain(
        'gbrain sources add <id> --kind google --account a@example.com --services calendar --calendar-id "<id>"',
      );
      expect(() => JSON.parse(r.out)).toThrow(); // human mode is not JSON
    });
  });
});

describe('multi-account BYO Google OAuth clients (#9201)', () => {
  const SECRET_A = 'fixture-first';
  const SECRET_B = 'fixture-second';
  const CLIENT_A: ProviderClientRecord = {
    provider: 'google',
    client_id: '111111-first.apps.googleusercontent.com',
    client_secret: SECRET_A,
    created_at: '2026-06-01T00:00:00.000Z',
  };
  const CLIENT_B: ProviderClientRecord = {
    provider: 'google',
    client_id: '222222-second.apps.googleusercontent.com',
    client_secret: SECRET_B,
    created_at: '2026-06-02T00:00:00.000Z',
  };

  function makeByoEntry(account: string, over: Partial<CredentialEntry> = {}): CredentialEntry {
    const expiredAccess = 'expired-fixture';
    const initialRefresh = `refresh-${account}`;
    return {
      id: `google:${account}`,
      provider: 'google',
      kind: 'oauth2',
      client_ref: 'byo',
      secret: {
        access_token: expiredAccess,
        refresh_token: initialRefresh,
        expiry: '2020-01-01T00:00:00.000Z',
      },
      meta: {
        account,
        scopes: ['openid', 'email', GMAIL_SCOPE],
        client_id: CLIENT_A.client_id,
        connected_at: '2026-06-01T00:00:00.000Z',
        consent_publish_state: 'production',
      },
      ...over,
    };
  }

  function readVaultJson(home: string): VaultFileShape {
    return JSON.parse(readFileSync(join(home, '.gbrain', 'credentials.json'), 'utf-8')) as VaultFileShape;
  }

  test('retains both provider-wide BYO clients when a second account connects and refreshes each with its issuer', async () => {
    const home = freshHome();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const vault = new FileVaultBackend();
      const alice = makeByoEntry('alice@example.com', { meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id } });
      const bob = makeByoEntry('bob@example.com', { meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id } });
      await vault.commitGrant({ entry: alice, client: CLIENT_A, expectedGeneration: null });
      await vault.commitGrant({ entry: bob, client: CLIENT_B, expectedGeneration: null });

      const calls: URLSearchParams[] = [];
      const fetchImpl: FetchImpl = async (_url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ''));
        calls.push(body);
        const nextAccess = `fresh-${calls.length}`;
        const nextRefresh = `rotated-${calls.length}`;
        return Response.json({
          access_token: nextAccess,
          refresh_token: nextRefresh,
          expires_in: 3600,
          scope: `openid email ${GMAIL_SCOPE}`,
        });
      };

      const reopened = new FileVaultBackend();
      await new GoogleTokenProvider(reopened, alice.id, fetchImpl).forceRefresh();
      await new GoogleTokenProvider(reopened, bob.id, fetchImpl).forceRefresh();

      expect(calls.map(c => c.get('client_id'))).toEqual([CLIENT_A.client_id, CLIENT_B.client_id]);
      expect(calls.map(c => c.get('client_secret'))).toEqual([CLIENT_A.client_secret, CLIENT_B.client_secret]);
      expect((await reopened.get(alice.id))?.secret.refresh_token).toBe('rotated-1');
      expect((await reopened.get(bob.id))?.secret.refresh_token).toBe('rotated-2');
      expect((await reopened.getClient('google'))?.client_id).toBe(CLIENT_B.client_id);
    });
  });

  test('pins legacy unbound BYO entries before adding a second client, leaves relay untouched, and refuses ambiguous legacy refresh', async () => {
    const home = freshHome();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const vault = new FileVaultBackend();
      await vault.putClient(CLIENT_A);
      const legacy = makeByoEntry('legacy@example.com');
      delete legacy.meta.client_id;
      const relay = makeByoEntry('relay@example.com', { client_ref: 'hosted-relay' });
      delete relay.meta.client_id;
      await vault.put(legacy);
      await vault.put(relay);

      await vault.putClient(CLIENT_B);
      expect((await vault.get(legacy.id))?.meta.client_id).toBe(CLIENT_A.client_id);
      expect((await vault.get(relay.id))?.meta.client_id).toBeUndefined();

      const ambiguous = makeByoEntry('ambig@example.com');
      delete ambiguous.meta.client_id;
      await vault.put(ambiguous);
      const calls: string[] = [];
      const fetchImpl: FetchImpl = async (url) => { calls.push(String(url)); return Response.json({}); };
      await expect(new GoogleTokenProvider(vault, ambiguous.id, fetchImpl).forceRefresh()).rejects.toMatchObject({
        code: 'client_record_mismatch',
      });
      expect(calls).toEqual([]);
    });
  });

  test('creds export and import preserve distinct issuing BYO clients and pin legacy bundles safely', async () => {
    const srcHome = freshHome();
    const dstHome = freshHome();
    const pass = 'synthetic-passphrase-9201';
    const bundlePath = join(srcHome, 'multi.bundle.json');

    await withEnv({ GBRAIN_HOME: srcHome, GBRAIN_TEST_PASS: pass }, async () => {
      const vault = new FileVaultBackend();
      const alice = makeByoEntry('alice@example.com', { meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id } });
      const bob = makeByoEntry('bob@example.com', { meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id } });
      await vault.commitGrant({ entry: alice, client: CLIENT_A, expectedGeneration: null });
      await vault.commitGrant({ entry: bob, client: CLIENT_B, expectedGeneration: null });

      const expAll = await captured(() => runCreds(['export', '--out', bundlePath, '--ids', `${alice.id},${bob.id}`, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(expAll.out).ok).toBe(true);
      const payload = importBundle(JSON.parse(readFileSync(bundlePath, 'utf-8')), pass);
      expect(payload.clients.map(c => c.client_id)).toEqual([CLIENT_A.client_id, CLIENT_B.client_id]);
    });

    await withEnv({ GBRAIN_HOME: dstHome, GBRAIN_TEST_PASS: pass }, async () => {
      const imp = await captured(() => runCreds(['import', bundlePath, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(imp.out).status).toBe('imported');
      const v = new FileVaultBackend();
      expect((await v.listClients('google')).map(c => c.client_id)).toEqual([CLIENT_A.client_id, CLIENT_B.client_id]);
    });

    const legacyHome = freshHome();
    const legacyBundle = join(legacyHome, 'legacy.bundle.json');
    const legEntry = makeByoEntry('legacy-imp@example.com');
    delete legEntry.meta.client_id;
    writeFileSync(legacyBundle, JSON.stringify(exportBundle({ credentials: [legEntry], clients: [CLIENT_B] }, pass)));
    await withEnv({ GBRAIN_HOME: legacyHome, GBRAIN_TEST_PASS: pass }, async () => {
      const v = new FileVaultBackend();
      const existing = makeByoEntry('existing@example.com', { meta: { ...makeByoEntry('existing@example.com').meta, client_id: CLIENT_A.client_id } });
      await v.commitGrant({ entry: existing, client: CLIENT_A, expectedGeneration: null });
      const imp = await captured(() => runCreds(['import', legacyBundle, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(imp.out).status).toBe('imported');
      expect((await v.get(legEntry.id))?.meta.client_id).toBe(CLIENT_B.client_id);
      expect(readVaultJson(legacyHome).clients.map(c => c.client_id)).toEqual([CLIENT_A.client_id, CLIENT_B.client_id]);
    });
  });

  test('google connect --reauth uses the account issuing client instead of the latest sibling client', async () => {
    const home = freshHome();
    await withEnv({
      GBRAIN_HOME: home,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      GBRAIN_OAUTH_RELAY_URL: undefined,
    }, async () => {
      const vault = new FileVaultBackend();
      const alice = makeByoEntry('alice@example.com', { meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id } });
      const bob = makeByoEntry('bob@example.com', { meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id } });
      await vault.commitGrant({ entry: alice, client: CLIENT_A, expectedGeneration: null });
      await vault.commitGrant({ entry: bob, client: CLIENT_B, expectedGeneration: null });

      const reauth = await captured(() => runGoogleConnect(['--reauth', 'alice@example.com', '--paste', '--json']));
      expect(JSON.parse(reauth.out).status).toBe('awaiting_consent');
      const pendingPath = join(home, '.gbrain', 'google-connect-pending.json');
      expect(existsSync(pendingPath)).toBe(true);
      const pending = JSON.parse(readFileSync(pendingPath, 'utf-8')) as { client_id: string };
      expect(pending.client_id).toBe(CLIENT_A.client_id);
    });
  });

  test('an account connected with a web page\'s client gets the steps for a Desktop client instead of a sign-in Google would refuse', async () => {
    const home = freshHome();
    await withEnv({
      GBRAIN_HOME: home,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      GBRAIN_OAUTH_RELAY_URL: undefined,
    }, async () => {
      const vault = new FileVaultBackend();
      const webClient: ProviderClientRecord = { ...CLIENT_A, account: 'alice@example.com', mode: 'personal', application: 'web' };
      const alice = makeByoEntry('alice@example.com', {
        meta: { ...makeByoEntry('alice@example.com').meta, client_id: webClient.client_id, client_mode: 'personal' },
      });
      await vault.commitGrant({ entry: alice, client: webClient, expectedGeneration: null });
      await vault.putClient(CLIENT_B);
      const before = readVaultJson(home);

      for (const args of [['--reauth', 'alice@example.com'], ['--account', 'alice@example.com'], ['--personal', '--account', 'alice@example.com']]) {
        const r = await captured(() => runGoogleConnect([...args, '--paste', '--json']));
        const answer = JSON.parse(r.out) as { status: string; next_action: { command: string; user_message: string } };
        expect(answer.status).toBe('needs_client_credentials');
        expect(answer.next_action.command).toBe('gbrain google connect --personal --account alice@example.com --client-json <path>');
        expect(answer.next_action.user_message).toContain('Connect it again on that page');
        expect(r.verdict).toBe(2);
        _resetCliExitVerdictForTests();
      }
      expect(existsSync(join(home, '.gbrain', 'google-connect-pending.json'))).toBe(false);
      expect(readVaultJson(home)).toEqual(before);

      const desktop = join(home, 'desktop.json');
      writeFileSync(desktop, JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }));
      const r = await captured(() => runGoogleConnect(['--personal', '--account', 'alice@example.com', '--client-json', desktop, '--paste', '--json']));
      expect(JSON.parse(r.out).status).toBe('awaiting_consent');
    });
  });

  test('ordinary --reauth of a Personal-mode account keeps client_mode personal instead of promoting to provider-wide BYO', async () => {
    const home = freshHome();
    await withEnv({
      GBRAIN_HOME: home,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      GBRAIN_OAUTH_RELAY_URL: undefined,
    }, async () => {
      const vault = new FileVaultBackend();
      const personalClient: ProviderClientRecord = {
        ...CLIENT_A,
        account: 'alice@example.com',
        mode: 'personal',
      };
      const alice = makeByoEntry('alice@example.com', {
        meta: { ...makeByoEntry('alice@example.com').meta, client_id: personalClient.client_id, client_mode: 'personal' },
      });
      await vault.commitGrant({ entry: alice, client: personalClient, expectedGeneration: null });

      const reauth = await captured(() => runGoogleConnect(['--reauth', 'alice@example.com', '--paste', '--json']));
      expect(JSON.parse(reauth.out).status).toBe('awaiting_consent');
      const pendingPath = join(home, '.gbrain', 'google-connect-pending.json');
      const pending = JSON.parse(readFileSync(pendingPath, 'utf-8')) as { client_id: string; client_mode?: string };
      expect(pending.client_id).toBe(personalClient.client_id);
      expect(pending.client_mode).toBe('personal');
    });
  });

  test('google disconnect --purge-client removes only the disconnected account unreferenced issuer and preserves sibling issuers', async () => {
    const home = freshHome();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const vault = new FileVaultBackend();
      const alice = makeByoEntry('alice@example.com', { meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id } });
      const bob = makeByoEntry('bob@example.com', { meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id } });
      const carol = makeByoEntry('carol@example.com', { meta: { ...makeByoEntry('carol@example.com').meta, client_id: CLIENT_B.client_id } });
      await vault.commitGrant({ entry: alice, client: CLIENT_A, expectedGeneration: null });
      await vault.commitGrant({ entry: bob, client: CLIENT_B, expectedGeneration: null });
      await vault.commitGrant({ entry: carol, client: CLIENT_B, expectedGeneration: null });

      // Disconnecting Alice purges CLIENT_A (now unreferenced) while keeping CLIENT_B (used by Bob & Carol).
      await captured(() => runGoogleDisconnect(['alice@example.com', '--purge-client', '--json']));
      expect(readVaultJson(home).clients.map(c => c.client_id)).toEqual([CLIENT_B.client_id]);

      // Disconnecting Bob keeps CLIENT_B because Carol still references it.
      await captured(() => runGoogleDisconnect(['bob@example.com', '--purge-client', '--json']));
      expect(readVaultJson(home).clients.map(c => c.client_id)).toEqual([CLIENT_B.client_id]);

      // Disconnecting an unknown account returns not_found and never erases any saved client.
      const miss = await captured(() => runGoogleDisconnect(['nobody@example.com', '--purge-client', '--json']));
      expect(JSON.parse(miss.out).status).toBe('not_found');
      expect(readVaultJson(home).clients.map(c => c.client_id)).toEqual([CLIENT_B.client_id]);

      // Disconnecting Carol purges CLIENT_B now that no account references it.
      await captured(() => runGoogleDisconnect(['carol@example.com', '--purge-client', '--json']));
      expect(readVaultJson(home).clients).toEqual([]);
    });
  });

  test('account-scoped BYO reauth preserves mode byo with account_scoped, and conflicting --account/--reauth is rejected', async () => {
    const home = freshHome();
    await withEnv({
      GBRAIN_HOME: home,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      GBRAIN_OAUTH_RELAY_URL: undefined,
    }, async () => {
      const vault = new FileVaultBackend();
      const importedByoClient: ProviderClientRecord = {
        ...CLIENT_A,
        account: 'alice@example.com',
        mode: 'byo',
      };
      const alice = makeByoEntry('alice@example.com', {
        meta: { ...makeByoEntry('alice@example.com').meta, client_id: importedByoClient.client_id, client_mode: 'byo' },
      });
      await vault.commitGrant({ entry: alice, client: importedByoClient, expectedGeneration: null });

      const reauth = await captured(() => runGoogleConnect(['--reauth', 'alice@example.com', '--paste', '--json']));
      expect(JSON.parse(reauth.out).status).toBe('awaiting_consent');
      const pendingPath = join(home, '.gbrain', 'google-connect-pending.json');
      const pending = JSON.parse(readFileSync(pendingPath, 'utf-8')) as { client_id: string; client_mode?: string; account_scoped?: boolean };
      expect(pending.client_id).toBe(importedByoClient.client_id);
      expect(pending.client_mode).toBe('byo');
      expect(pending.account_scoped).toBe(true);

      const conflict = await captured(() => runGoogleConnect(['--account', 'alice@example.com', '--reauth', 'bob@example.com', '--paste', '--json']));
      expect(conflict.exitCalled).toBe(1);
    });
  });

  test('creds export/import round-trips mixed static api_key + oauth2 vaults and preserves destination-only issuers across multi-grant import', async () => {
    const srcHome = freshHome();
    const dstHome = freshHome();
    const pass = 'fixture-mixed-9201';
    const mixedBundle = join(srcHome, 'mixed.bundle.json');
    const staticVal = 'fixture-static';
    const staticEntry: CredentialEntry = {
      id: 'openai:default',
      provider: 'openai',
      kind: 'api_key',
      client_ref: 'byo',
      secret: { token: staticVal },
      meta: { account: 'default', connected_at: '2026-06-01T00:00:00.000Z' },
    };

    await withEnv({ GBRAIN_HOME: srcHome, GBRAIN_TEST_PASS: pass }, async () => {
      const vault = new FileVaultBackend();
      await vault.put(staticEntry);
      const alice = makeByoEntry('alice@example.com', { meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id } });
      await vault.commitGrant({ entry: alice, client: CLIENT_A, expectedGeneration: null });
      const exp = await captured(() => runCreds(['export', '--out', mixedBundle, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(exp.out).ok).toBe(true);
    });

    await withEnv({ GBRAIN_HOME: dstHome, GBRAIN_TEST_PASS: pass }, async () => {
      const imp = await captured(() => runCreds(['import', mixedBundle, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(imp.out).status).toBe('imported');
      const v = new FileVaultBackend();
      expect((await v.get('openai:default'))?.kind).toBe('api_key');

      // Now import a 2-grant bundle where grant 1 carries CLIENT_B and grant 2 relies on destination-only CLIENT_A.
      const twoGrantPath = join(dstHome, 'two-grant.bundle.json');
      const bob = makeByoEntry('bob@example.com', { meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id } });
      const carol = makeByoEntry('carol@example.com', { meta: { ...makeByoEntry('carol@example.com').meta, client_id: CLIENT_A.client_id } });
      writeFileSync(twoGrantPath, JSON.stringify(exportBundle({ credentials: [bob, carol], clients: [CLIENT_B] }, pass)));
      // Delete alice first so CLIENT_A is only an unreferenced destination client before bob commits.
      await v.delete('google:alice@example.com');
      const imp2 = await captured(() => runCreds(['import', twoGrantPath, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(JSON.parse(imp2.out).status).toBe('imported');
      expect((await v.listClients('google')).map(c => c.client_id).sort()).toEqual([CLIENT_A.client_id, CLIENT_B.client_id]);
    });
  });

  test('creds import refuses unbound 0/2-client bundles and bound grants with missing issuers without mutating the destination vault', async () => {
    const home = freshHome();
    const pass = 'fixture-passphrase-9201';
    const existing = makeByoEntry('existing@example.com', { meta: { ...makeByoEntry('existing@example.com').meta, client_id: CLIENT_A.client_id } });

    const unboundZeroPath = join(home, 'unbound-zero.bundle.json');
    const unboundTwoPath = join(home, 'unbound-two.bundle.json');
    const missingBoundPath = join(home, 'missing-bound.bundle.json');
    const unboundEntry = makeByoEntry('unbound@example.com');
    delete unboundEntry.meta.client_id;
    const missingIssuerEntry = makeByoEntry('existing@example.com', {
      meta: { ...makeByoEntry('existing@example.com').meta, client_id: '999999-missing.apps.googleusercontent.com' },
    });

    writeFileSync(unboundZeroPath, JSON.stringify(exportBundle({ credentials: [unboundEntry], clients: [] }, pass)));
    writeFileSync(unboundTwoPath, JSON.stringify(exportBundle({ credentials: [unboundEntry], clients: [CLIENT_A, CLIENT_B] }, pass)));
    writeFileSync(missingBoundPath, JSON.stringify(exportBundle({ credentials: [missingIssuerEntry], clients: [] }, pass)));

    await withEnv({ GBRAIN_HOME: home, GBRAIN_TEST_PASS: pass }, async () => {
      const vault = new FileVaultBackend();
      await vault.commitGrant({ entry: existing, client: CLIENT_A, expectedGeneration: null });
      const before = readVaultJson(home);

      for (const bundlePath of [unboundZeroPath, unboundTwoPath, missingBoundPath]) {
        const res = await captured(() => runCreds(['import', bundlePath, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
        expect(res.exitCalled).toBe(1);
        expect(JSON.parse(res.out).ok).toBe(false);
        expect(readVaultJson(home)).toEqual(before);
      }

      // Export also refuses a bound BYO grant whose issuing client was removed from the vault.
      await vault.deleteClient('google');
      const expOut = join(home, 'broken-export.bundle.json');
      const expRes = await captured(() => runCreds(['export', '--out', expOut, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(expRes.exitCalled).toBe(1);
      expect(JSON.parse(expRes.out).ok).toBe(false);
      expect(existsSync(expOut)).toBe(false);
    });
  });

  test('creds import rejects a provider-wide bundle issuer shadowed by a destination account-scoped client with a different secret', async () => {
    const home = freshHome();
    const pass = 'fixture-passphrase-shadow';
    const destPersonal: ProviderClientRecord = {
      provider: 'google',
      account: 'alice@example.com',
      client_id: CLIENT_A.client_id,
      client_secret: ['old', 'personal', 'secret', 'val'].join('-'),
      created_at: '2026-08-19T00:00:00.000Z',
    };
    const bundleWide: ProviderClientRecord = {
      provider: 'google',
      client_id: CLIENT_A.client_id,
      client_secret: ['new', 'wide', 'secret', 'val'].join('-'),
      created_at: '2026-08-22T00:00:00.000Z',
    };
    const alice = makeByoEntry('alice@example.com', {
      meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_A.client_id },
    });
    const bundlePath = join(home, 'shadow.bundle.json');
    writeFileSync(bundlePath, JSON.stringify(exportBundle({ credentials: [alice], clients: [bundleWide] }, pass)));

    await withEnv({ GBRAIN_HOME: home, GBRAIN_TEST_PASS: pass }, async () => {
      const vault = new FileVaultBackend();
      await vault.putClient(destPersonal);
      const before = readVaultJson(home);

      const res = await captured(() => runCreds(['import', bundlePath, '--passphrase-env', 'GBRAIN_TEST_PASS', '--json']));
      expect(res.exitCalled).toBe(1);
      expect(JSON.parse(res.out).ok).toBe(false);
      expect(JSON.parse(res.out).error.message).toContain('shadow');
      expect(readVaultJson(home)).toEqual(before);
    });
  });

  test('google disconnect --purge-client after an earlier disconnect removes the retained account client and preserves sibling issuers', async () => {
    const home = freshHome();
    const personalA: ProviderClientRecord = {
      provider: 'google',
      account: 'alice@example.com',
      client_id: '555-personal.apps.googleusercontent.com',
      client_secret: ['personal', 'alice', 'val'].join('-'),
      created_at: '2026-08-20T00:00:00.000Z',
    };
    const alice = makeByoEntry('alice@example.com', {
      meta: { ...makeByoEntry('alice@example.com').meta, client_id: personalA.client_id, client_mode: 'personal' },
    });
    const bob = makeByoEntry('bob@example.com', {
      meta: { ...makeByoEntry('bob@example.com').meta, client_id: CLIENT_B.client_id },
    });

    await withEnv({ GBRAIN_HOME: home }, async () => {
      const vault = new FileVaultBackend();
      await vault.commitGrant({ entry: alice, client: personalA, expectedGeneration: null });
      await vault.commitGrant({ entry: bob, client: CLIENT_B, expectedGeneration: null });

      // First disconnect without --purge-client removes the grant and leaves personalA on disk.
      const first = await captured(() => runGoogleDisconnect(['alice@example.com', '--json']));
      expect(JSON.parse(first.out)).toMatchObject({ ok: true, status: 'disconnected' });
      expect((await vault.listClients('google')).map((c) => c.client_id).sort()).toEqual([
        CLIENT_B.client_id,
        personalA.client_id,
      ]);

      // Second disconnect with --purge-client removes personalA while preserving bob's issuer.
      const second = await captured(() => runGoogleDisconnect(['alice@example.com', '--purge-client', '--json']));
      expect(JSON.parse(second.out)).toMatchObject({ ok: true, status: 'client_purged' });
      expect((await vault.listClients('google')).map((c) => c.client_id)).toEqual([CLIENT_B.client_id]);

      // Third disconnect finds nothing left to remove.
      const third = await captured(() => runGoogleDisconnect(['alice@example.com', '--purge-client', '--json']));
      expect(JSON.parse(third.out)).toMatchObject({ ok: false, status: 'not_found' });
    });
  });

  test('google disconnect names the sources that still hold the account\'s synced pages and how to remove them', async () => {
    const home = freshHome();
    const alice = makeByoEntry('alice@example.com', {
      meta: { ...makeByoEntry('alice@example.com').meta, client_id: CLIENT_B.client_id },
    });
    const lookup = spyOn(linkedSources, 'findLinkedGoogleSources')
      .mockResolvedValue({ checked: true, ids: ['gmail-alice'] });
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const vault = new FileVaultBackend();
        await vault.commitGrant({ entry: alice, client: CLIENT_B, expectedGeneration: null });

        const res = await captured(() => runGoogleDisconnect(['alice@example.com', '--json']));
        const body = JSON.parse(res.out);
        expect(body).toMatchObject({
          ok: true,
          status: 'disconnected',
          linked_sources: ['gmail-alice'],
          synced_data_retained: true,
          next_action: { commands: ['gbrain sources remove gmail-alice --confirm-destructive'] },
        });
        expect(body.next_action.user_message).toContain('does not delete them');
        expect(lookup).toHaveBeenCalledWith('alice@example.com');

        // A second disconnect finds no grant, so it does not look up or report sources.
        lookup.mockClear();
        const again = await captured(() => runGoogleDisconnect(['alice@example.com', '--json']));
        expect(JSON.parse(again.out)).toMatchObject({ ok: false, status: 'not_found' });
        expect(JSON.parse(again.out).linked_sources).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();
      });
    } finally {
      lookup.mockRestore();
    }
  });
});
