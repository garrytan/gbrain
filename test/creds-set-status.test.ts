/**
 * GST-5665 / GST-5620 Track 2 PR 1:
 *  - Hardened gbrain creds set (fail-closed input rules, XOR --from-env/--stdin,
 *    positional secret refusal, TTY refusal, unset/empty/whitespace/multi-line exit 2,
 *    --replace overwrite & commitGrant() CAS, redacted creds_internal error traces)
 *  - Secret-free gbrain creds status [--provider | --ids] [--json]
 *    (ok, authoritative, checked_at, readiness: ready|expired|missing, zero secret leakage)
 *
 * Parallel-safe: never mutates global process.env. Every test uses a fresh
 * mkdtempSync GBRAIN_HOME and isolated env/vault seams.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FileVaultBackend, type CredentialVault, type GrantVault } from '../src/core/creds/vault.ts';
import { executeCreds, type CredsRuntimeDeps } from '../src/commands/creds.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const FIXED_NOW_MS = Date.parse('2026-12-07T20:00:00.000Z');
const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();
const fixedOffsetIso = (deltaMs: number): string => new Date(FIXED_NOW_MS + deltaMs).toISOString();
const HOUR_MS = 3_600_000;

let home = '';
let vaultPath = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-creds-set-status-'));
  vaultPath = join(home, '.gbrain', 'credentials.json');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function synthVal(tag: string): string {
  return ['fixture', 'cred', tag, '001'].join('-');
}

interface InProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runInProcess(args: string[], overrides: Partial<CredsRuntimeDeps> = {}): Promise<InProcessResult> {
  let stdout = '';
  let stderr = '';
  const vault = overrides.vault ?? new FileVaultBackend(vaultPath);
  const deps: CredsRuntimeDeps = {
    vault,
    env: {},
    stdinIsTTY: false,
    readStdin: async () => ({ ok: true, text: '', raw: Buffer.alloc(0) }),
    now: () => new Date(FIXED_NOW_MS),
    logDir: join(home, '.gbrain', 'creds', 'logs'),
    stdout: (chunk: string) => { stdout += chunk; },
    stderr: (chunk: string) => { stderr += chunk; },
    ...overrides,
  };
  const exitCode = await executeCreds(args, deps);
  return { exitCode, stdout, stderr };
}

async function runCliSubprocess(
  args: string[],
  opts: { env?: Record<string, string>; stdin?: string | 'devnull' } = {},
): Promise<InProcessResult> {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GBRAIN_')),
  ) as Record<string, string>;
  const proc = Bun.spawn(['bun', 'run', REPO + '/src/cli.ts', 'creds', ...args], {
    cwd: home,
    env: {
      ...baseEnv,
      GBRAIN_HOME: home,
      HOME: home,
      GBRAIN_NON_INTERACTIVE: '1',
      ...(opts.env ?? {}),
    },
    stdin: opts.stdin === 'devnull' || opts.stdin === undefined ? Bun.file('/dev/null') : 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (opts.stdin !== undefined && opts.stdin !== 'devnull') {
    const sink = proc.stdin as { write: (s: string) => void; flush?: () => void; end?: () => void };
    sink.write(opts.stdin);
    sink.flush?.();
    sink.end?.();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe('gbrain creds set — fail-closed input rules', () => {
  it('requires exact XOR of --from-env or --stdin (neither -> exit 2, nothing stored)', async () => {
    const res = await runInProcess(['set', 'exa', '--json']);
    expect(res.exitCode).toBe(2);
    const body = JSON.parse(res.stdout);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('creds_input_invalid');
    expect(body.error.problem.toLowerCase()).toContain('nothing stored');
    expect(body.error.fix).toContain('--from-env');
    expect(body.error.doc_url).toContain('docs/guides/credential-vault.md#creds_input_invalid');
    expect(existsSync(vaultPath)).toBe(false);
  });

  it('requires exact XOR of --from-env or --stdin (both -> exit 2, nothing stored)', async () => {
    const val = synthVal('xor-both');
    const res = await runInProcess(['set', 'exa', '--from-env', 'DEMO_EXA_VAL', '--stdin'], {
      env: { DEMO_EXA_VAL: val },
      readStdin: async () => ({ ok: true, text: val, raw: Buffer.from(val) }),
    });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toLowerCase()).toContain('nothing stored');
    expect(res.stderr).toContain('fix:');
    expect(res.stderr).not.toContain(val);
    expect(existsSync(vaultPath)).toBe(false);
  });

  it('rejects positional secret arguments immediately and never echoes them', async () => {
    const leakedCandidate = synthVal('positional-refused');
    const res = await runInProcess(['set', 'exa', leakedCandidate, '--from-env', 'DEMO_EXA_VAL', '--json'], {
      env: { DEMO_EXA_VAL: synthVal('env-val') },
    });
    expect(res.exitCode).toBe(2);
    const body = JSON.parse(res.stdout);
    expect(body.code).toBe('creds_input_invalid');
    expect(body.error.problem.toLowerCase()).toContain('nothing stored');
    expect(res.stdout).not.toContain(leakedCandidate);
    expect(res.stderr).not.toContain(leakedCandidate);
    expect(existsSync(vaultPath)).toBe(false);
  });

  it('rejects TTY --stdin before blocking or reading stdin', async () => {
    let readCalled = false;
    const res = await runInProcess(['set', 'exa', '--stdin', '--json'], {
      stdinIsTTY: true,
      readStdin: async () => {
        readCalled = true;
        return { ok: true, text: 'should-not-read', raw: Buffer.from('should-not-read') };
      },
    });
    expect(readCalled).toBe(false);
    expect(res.exitCode).toBe(2);
    const body = JSON.parse(res.stdout);
    expect(body.code).toBe('creds_stdin_tty');
    expect(body.error.problem.toLowerCase()).toContain('nothing stored');
    expect(body.error.fix).toContain("printf '%s'");
    expect(body.error.doc_url).toContain('docs/guides/credential-vault.md#creds_stdin_tty');
  });

  it('rejects unset --from-env with exit 2, creds_env_missing, nothing stored, exact Fix, per-code doc_url, and zero echo of the supplied argument', async () => {
    const expandedKeyLike = ['ExpandedAlpha', 'Secret', '999'].join('_');
    const res = await runInProcess(['set', 'exa', '--from-env', expandedKeyLike]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toLowerCase()).toContain('nothing stored');
    expect(res.stderr).not.toContain(expandedKeyLike);
    expect(res.stdout).not.toContain(expandedKeyLike);
    expect(res.stderr).toContain('fix:');
    expect(res.stderr).toContain('docs/guides/credential-vault.md#creds_env_missing');

    const jsonRes = await runInProcess(['set', 'exa', '--from-env', expandedKeyLike, '--json']);
    expect(jsonRes.exitCode).toBe(2);
    expect(jsonRes.stdout).not.toContain(expandedKeyLike);
    expect(jsonRes.stderr).not.toContain(expandedKeyLike);
    const body = JSON.parse(jsonRes.stdout);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('creds_env_missing');
    expect(body.error.code).toBe('creds_env_missing');
    expect(body.error.doc_url).toContain('#creds_env_missing');
    expect(body.error.problem.toLowerCase()).toContain('nothing stored');
    expect(body.error.fix).toBeTruthy();
  });

  it('rejects empty, whitespace-only, and multi-line values via --from-env and --stdin with exit 2 and creds_secret_empty', async () => {
    const badEnvValues = ['', '   \t  ', 'line-one\nline-two', 'line-one\r\nline-two', 'single-with-trailing-nl\n'];
    for (const raw of badEnvValues) {
      const res = await runInProcess(['set', 'exa', '--from-env', 'BAD_DEMO_VAR', '--json'], {
        env: { BAD_DEMO_VAR: raw },
      });
      expect(res.exitCode).toBe(2);
      const body = JSON.parse(res.stdout);
      expect(body.code).toBe('creds_secret_empty');
      expect(body.error.problem.toLowerCase()).toContain('nothing stored');
      expect(body.error.doc_url).toContain('docs/guides/credential-vault.md#creds_secret_empty');
      expect(res.stdout).not.toContain('line-one');
    }

    for (const raw of ['', '   ', '\n', '   \n', 'first\nsecond', 'first\nsecond\n', 'first\n\n']) {
      const res = await runInProcess(['set', 'exa', '--stdin', '--json'], {
        stdinIsTTY: false,
        readStdin: async () => ({ ok: true, text: raw, raw: Buffer.from(raw) }),
      });
      expect(res.exitCode).toBe(2);
      const body = JSON.parse(res.stdout);
      expect(body.code).toBe('creds_secret_empty');
      expect(body.error.problem.toLowerCase()).toContain('nothing stored');
      expect(res.stdout).not.toContain('first');
    }
    expect(existsSync(vaultPath)).toBe(false);
  });

  it('rejects invalid provider slugs and non-api_key/bearer kinds, while accepting single-char provider x', async () => {
    const val = synthVal('provider-check');
    const badProvider = await runInProcess(['set', 'Bad:Provider', '--from-env', 'V', '--json'], { env: { V: val } });
    expect(badProvider.exitCode).toBe(2);
    expect(JSON.parse(badProvider.stdout).code).toBe('creds_input_invalid');

    const badKind = await runInProcess(['set', 'exa', '--kind', 'oauth2', '--from-env', 'V', '--json'], { env: { V: val } });
    expect(badKind.exitCode).toBe(2);
    expect(JSON.parse(badKind.stdout).code).toBe('creds_input_invalid');

    const singleChar = await runInProcess(['set', 'x', '--from-env', 'V', '--json'], { env: { V: val } });
    expect(singleChar.exitCode).toBe(0);
    expect(JSON.parse(singleChar.stdout).credential.id).toBe('x:default');
  });

  it('refuses reserved OAuth-managed provider google without touching the vault', async () => {
    const val = synthVal('google-refused');
    const res = await runInProcess(
      ['set', 'google', '--account', 'alice@example.com', '--from-env', 'V', '--json'],
      { env: { V: val } },
    );
    expect(res.exitCode).toBe(2);
    const body = JSON.parse(res.stdout);
    expect(body.code).toBe('creds_input_invalid');
    expect(body.error.problem).toContain('gbrain google connect');
    expect(res.stdout).not.toContain(val);
    expect(existsSync(vaultPath)).toBe(false);
  });

  it('refuses overwriting an existing oauth2 grant even with --replace and preserves refresh_token and client_ref', async () => {
    const vault = new FileVaultBackend(vaultPath);
    const oauthRefresh = ['1//', 'synthetic', 'keep', 'refresh', '001'].join('');
    const oauthAccess = ['ya29', 'synthetic', 'keep', 'access', '001'].join('.');
    await vault.commitGrant({
      entry: {
        id: 'acme-oauth:default',
        provider: 'acme-oauth',
        kind: 'oauth2',
        client_ref: 'hosted-relay',
        secret: { access_token: oauthAccess, refresh_token: oauthRefresh, expiry: fixedOffsetIso(28 * HOUR_MS) },
        meta: { account: 'default', scopes: ['read'], connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });

    const val = synthVal('attempted-overwrite');
    for (const flags of [['--from-env', 'V', '--json'], ['--replace', '--from-env', 'V', '--json']]) {
      const res = await runInProcess(['set', 'acme-oauth', ...flags], { env: { V: val } });
      expect(res.exitCode).toBe(2);
      const body = JSON.parse(res.stdout);
      expect(body.code).toBe('creds_input_invalid');
      expect(body.error.problem).toContain('oauth2');
      expect(res.stdout).not.toContain(val);
    }

    const preserved = await vault.get('acme-oauth:default');
    expect(preserved?.kind).toBe('oauth2');
    expect(preserved?.client_ref).toBe('hosted-relay');
    expect(preserved?.secret.refresh_token).toBe(oauthRefresh);
    expect(preserved?.meta.grant_generation).toBe(1);
  });

  it('emits valid JSON and intact human output when storing short or JSON-token secrets', async () => {
    for (const [idx, shortVal] of ['1', 'true', 'ok'].entries()) {
      const provider = `short${idx}`;
      const resJson = await runInProcess(['set', provider, '--from-env', 'V', '--json'], {
        env: { V: shortVal },
      });
      expect(resJson.exitCode).toBe(0);
      const body = JSON.parse(resJson.stdout);
      expect(body.ok).toBe(true);
      expect(body.credential.id).toBe(`${provider}:default`);
      expect(body.credential.grant_generation).toBe(1);

      // Re-running without --replace hits creds_already_exists and still emits valid JSON.
      const dupJson = await runInProcess(['set', provider, '--from-env', 'V', '--json'], {
        env: { V: shortVal },
      });
      expect(dupJson.exitCode).toBe(2);
      const dupBody = JSON.parse(dupJson.stdout);
      expect(dupBody.ok).toBe(false);
      expect(dupBody.code).toBe('creds_already_exists');

      // Human replace output also keeps generation=2 intact.
      const repHuman = await runInProcess(['set', provider, '--replace', '--from-env', 'V'], {
        env: { V: shortVal },
      });
      expect(repHuman.exitCode).toBe(0);
      expect(repHuman.stdout).toContain('generation=2');
    }
  });
});

describe('gbrain creds set — storage, overwrite --replace guard, CAS conflict & redacted traces', () => {
  it('stores credential with metadata via --from-env and strips one trailing newline on --stdin', async () => {
    const val1 = synthVal('store-one');
    const res1 = await runInProcess([
      'set', 'exa',
      '--account', 'Work',
      '--kind', 'bearer',
      '--scopes', 'search,read',
      '--label', 'Exa primary',
      '--offline-capable',
      '--mutating',
      '--from-env', 'EXA_DEMO',
      '--json',
    ], { env: { EXA_DEMO: val1 } });
    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).not.toContain(val1);
    expect(res1.stderr).not.toContain(val1);
    const body1 = JSON.parse(res1.stdout);
    expect(body1).toMatchObject({
      ok: true,
      status: 'stored',
      replaced: false,
      revokes_device_copies: false,
      credential: {
        id: 'exa:work',
        provider: 'exa',
        account: 'work',
        kind: 'bearer',
        scopes: ['search', 'read'],
        label: 'Exa primary',
        grant_generation: 1,
        mutating: true,
        offline_capable: true,
      },
    });
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600);

    const vault = new FileVaultBackend(vaultPath);
    const stored = await vault.get('exa:work');
    expect(stored?.secret.token).toBe(val1);

    const val2 = synthVal('stdin-pipe');
    const res2 = await runInProcess(['set', 'firecrawl', '--stdin', '--json'], {
      stdinIsTTY: false,
      readStdin: async () => ({ ok: true, text: val2 + '\n', raw: Buffer.from(val2 + '\n') }),
    });
    expect(res2.exitCode).toBe(0);
    expect(res2.stdout).not.toContain(val2);
    const stored2 = await vault.get('firecrawl:default');
    expect(stored2?.secret.token).toBe(val2);
    expect(stored2?.meta.mutating).toBe(false);
    expect(stored2?.meta.offline_capable).toBe(false);
  });

  it('requires explicit --replace to overwrite existing provider:account and reports revocation consequence', async () => {
    const val1 = synthVal('orig-val');
    const val2 = synthVal('next-val');
    const first = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], { env: { V: val1 } });
    expect(first.exitCode).toBe(0);

    const refused = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], { env: { V: val2 } });
    expect(refused.exitCode).toBe(2);
    const refusedBody = JSON.parse(refused.stdout);
    expect(refusedBody.code).toBe('creds_already_exists');
    expect(refusedBody.error.problem.toLowerCase()).toContain('nothing stored');
    expect(refusedBody.error.fix).toContain('--replace');
    expect(refused.stdout).not.toContain(val2);

    const vault = new FileVaultBackend(vaultPath);
    expect((await vault.get('exa:default'))?.secret.token).toBe(val1);
    expect((await vault.get('exa:default'))?.meta.grant_generation).toBe(1);

    const replacedJson = await runInProcess(['set', 'exa', '--replace', '--from-env', 'V', '--json'], { env: { V: val2 } });
    expect(replacedJson.exitCode).toBe(0);
    const repBody = JSON.parse(replacedJson.stdout);
    expect(repBody).toMatchObject({
      ok: true,
      status: 'replaced',
      replaced: true,
      revokes_device_copies: true,
      credential: {
        id: 'exa:default',
        grant_generation: 2,
      },
    });
    expect(replacedJson.stdout).not.toContain(val2);

    const val3 = synthVal('third-val');
    const replacedText = await runInProcess(['set', 'exa', '--replace', '--from-env', 'V'], { env: { V: val3 } });
    expect(replacedText.exitCode).toBe(0);
    expect(replacedText.stdout.toLowerCase()).toContain('revoked on next sync');
    expect(replacedText.stdout).not.toContain(val3);
    expect((await vault.get('exa:default'))?.meta.grant_generation).toBe(3);
  });

  it('surfaces vault_generation_changed cleanly when commitGrant CAS detects a concurrent write', async () => {
    const val = synthVal('cas-race');
    const real = new FileVaultBackend(vaultPath);
    const racingVault: GrantVault = {
      get: (id) => real.get(id),
      put: (e) => real.put(e),
      list: (f) => real.list(f),
      delete: (id) => real.delete(id),
      getClient: (p) => real.getClient(p),
      putClient: (r) => real.putClient(r),
      deleteClient: (p) => real.deleteClient(p),
      listClients: (p) => real.listClients(p),
      getClientById: (p, cid, acct) => real.getClientById(p, cid, acct),
      casUpdateTokens: (id, g, patch) => real.casUpdateTokens(id, g, patch),
      async commitGrant(input) {
        await real.commitGrant({
          entry: { ...input.entry, secret: { token: synthVal('winner-writer') } },
          expectedGeneration: null,
        });
        return real.commitGrant(input);
      },
    };
    const res = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], {
      vault: racingVault,
      env: { V: val },
    });
    expect(res.exitCode).toBe(1);
    const body = JSON.parse(res.stdout);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('vault_generation_changed');
    expect(res.stdout).not.toContain(val);
    expect(res.stderr).not.toContain(val);
  });

  it('redacts unexpected internal errors (creds_internal) across stderr, JSON output, and 0600 trace files', async () => {
    const rawVal = synthVal('boom-secret-never-leak');
    const providerShaped = ['sk', 'demo', 'probe', '99887766'].join('-');
    const brokenVault: GrantVault = {
      async get() { return null; },
      async put() { throw new Error('unused'); },
      async list() { return []; },
      async delete() { return false; },
      async getClient() { return null; },
      async putClient() {},
      async deleteClient() { return false; },
      async listClients() { return []; },
      async getClientById() { return null; },
      async casUpdateTokens() { throw new Error('unused'); },
      async commitGrant() {
        const inner = new Error('disk write fault holding ' + rawVal + ' and ' + providerShaped);
        throw new Error('commit failed: payload=' + JSON.stringify({ val: rawVal }) + ' enc=' + encodeURIComponent(rawVal), { cause: inner });
      },
    };

    const res = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], {
      vault: brokenVault,
      env: { V: rawVal },
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain(rawVal);
    expect(res.stderr).not.toContain(rawVal);
    expect(res.stdout).not.toContain(providerShaped);
    expect(res.stderr).not.toContain(providerShaped);

    const body = JSON.parse(res.stdout);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('creds_internal');
    expect(body.error.doc_url).toContain('docs/guides/credential-vault.md#creds_internal');
    expect(typeof body.trace_path).toBe('string');
    expect(existsSync(body.trace_path)).toBe(true);
    expect(statSync(body.trace_path).mode & 0o777).toBe(0o600);

    const traceText = readFileSync(body.trace_path, 'utf-8');
    expect(traceText).toContain('[REDACTED]');
    expect(traceText).not.toContain(rawVal);
    expect(traceText).not.toContain(encodeURIComponent(rawVal));
    expect(traceText).not.toContain(providerShaped);
  });
});

describe('gbrain creds status — secret-free authoritative readiness snapshot', () => {
  it('returns ok, authoritative, checked_at, readiness ready|expired|missing, omits tier3_allowlist, and leaks zero secrets', async () => {
    const vault = new FileVaultBackend(vaultPath);
    const exaVal = synthVal('status-exa');
    const bearerExpiredVal = synthVal('status-bearer-expired');
    const bearerLiveVal = synthVal('status-bearer-live');
    const oauthAccess = ['ya29', 'synthetic', 'access', '001'].join('.');
    const oauthRefresh = ['1//', 'synthetic', 'refresh', '001'].join('');
    const oauthDeadAccess = ['ya29', 'synthetic', 'expired', '002'].join('.');

    await vault.commitGrant({
      entry: {
        id: 'exa:default',
        provider: 'exa',
        kind: 'api_key',
        client_ref: 'byo',
        secret: { token: exaVal },
        meta: { account: 'default', scopes: ['search'], connected_at: '2026-12-01T00:00:00.000Z', mutating: false, offline_capable: true },
      },
      expectedGeneration: null,
    });
    await vault.commitGrant({
      entry: {
        id: 'acme:expired',
        provider: 'acme',
        kind: 'bearer',
        client_ref: 'byo',
        secret: { token: bearerExpiredVal, expiry: fixedOffsetIso(-1 * HOUR_MS) },
        meta: { account: 'expired', connected_at: '2026-12-01T00:00:00.000Z', mutating: true, offline_capable: false },
      },
      expectedGeneration: null,
    });
    await vault.commitGrant({
      entry: {
        id: 'acme:live',
        provider: 'acme',
        kind: 'bearer',
        client_ref: 'byo',
        secret: { token: bearerLiveVal, expiry: fixedOffsetIso(4 * HOUR_MS) },
        meta: { account: 'live', connected_at: '2026-12-01T00:00:00.000Z', mutating: false, offline_capable: false },
      },
      expectedGeneration: null,
    });
    await vault.putClient({
      provider: 'google',
      client_id: 'demo-client.apps.googleusercontent.com',
      client_secret: ['demo', 'client', 'secret', '001'].join('-'),
      created_at: '2026-12-01T00:00:00.000Z',
    });
    await vault.commitGrant({
      entry: {
        id: 'google:alice@example.com',
        provider: 'google',
        kind: 'oauth2',
        client_ref: 'byo',
        secret: { access_token: oauthAccess, refresh_token: oauthRefresh, expiry: fixedOffsetIso(-2 * HOUR_MS) },
        meta: { account: 'alice@example.com', scopes: ['openid', 'email'], connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });
    await vault.commitGrant({
      entry: {
        id: 'google:norefresh@example.com',
        provider: 'google',
        kind: 'oauth2',
        client_ref: 'byo',
        secret: { access_token: oauthDeadAccess, expiry: fixedOffsetIso(-2 * HOUR_MS) },
        meta: { account: 'norefresh@example.com', scopes: ['openid'], connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });

    const allRes = await runInProcess(['status', '--json']);
    expect(allRes.exitCode).toBe(0);
    const body = JSON.parse(allRes.stdout);
    expect(body.ok).toBe(true);
    expect(body.authoritative).toBe(true);
    expect(body.checked_at).toBe(FIXED_NOW_ISO);
    expect('tier3_allowlist' in body).toBe(false);

    expect(body.credentials['exa:default']).toEqual({
      id: 'exa:default',
      provider: 'exa',
      account: 'default',
      kind: 'api_key',
      scopes: ['search'],
      grant_generation: 1,
      mutating: false,
      offline_capable: true,
      readiness: 'ready',
    });
    expect('status' in body.credentials['exa:default']).toBe(false);
    expect(body.credentials['acme:expired']).toMatchObject({
      readiness: 'expired',
      expiry: fixedOffsetIso(-1 * HOUR_MS),
      mutating: true,
      offline_capable: false,
    });
    expect(body.credentials['acme:live']).toMatchObject({
      readiness: 'ready',
      expiry: fixedOffsetIso(4 * HOUR_MS),
    });
    expect(body.credentials['google:alice@example.com']).toMatchObject({
      readiness: 'ready',
      expiry: fixedOffsetIso(-2 * HOUR_MS),
    });
    expect(body.credentials['google:norefresh@example.com']).toMatchObject({
      readiness: 'expired',
      expiry: fixedOffsetIso(-2 * HOUR_MS),
    });

    const provRes = await runInProcess(['status', '--provider', 'acme', '--json']);
    expect(provRes.exitCode).toBe(0);
    expect(Object.keys(JSON.parse(provRes.stdout).credentials).sort()).toEqual(['acme:expired', 'acme:live']);

    const idsRes = await runInProcess(['status', '--ids', 'exa:default,perplexity:default,acme:expired', '--json']);
    expect(idsRes.exitCode).toBe(0);
    const idsBody = JSON.parse(idsRes.stdout);
    expect(Object.keys(idsBody.credentials).sort()).toEqual(['acme:expired', 'exa:default', 'perplexity:default']);
    expect(idsBody.credentials['perplexity:default']).toEqual({
      id: 'perplexity:default',
      provider: 'perplexity',
      account: 'default',
      kind: null,
      scopes: [],
      grant_generation: 0,
      mutating: false,
      offline_capable: false,
      readiness: 'missing',
    });

    const conflictRes = await runInProcess(['status', '--provider', 'exa', '--ids', 'exa:default', '--json']);
    expect(conflictRes.exitCode).toBe(2);
    expect(JSON.parse(conflictRes.stdout).code).toBe('creds_input_invalid');

    for (const out of [allRes.stdout, allRes.stderr, provRes.stdout, idsRes.stdout]) {
      for (const s of [exaVal, bearerExpiredVal, bearerLiveVal, oauthAccess, oauthRefresh, oauthDeadAccess]) {
        expect(out).not.toContain(s);
      }
      expect(out).not.toContain('access_token');
      expect(out).not.toContain('refresh_token');
      expect(out).not.toContain('"token"');
    }
  });
});

describe('gbrain creds CLI subprocess end-to-end', () => {
  it('runs creds set (--from-env & --stdin) and creds status --json cleanly through src/cli.ts', async () => {
    const envVal = synthVal('cli-e2e-env');
    const stdinVal = synthVal('cli-e2e-stdin');

    const unset = await runCliSubprocess(['set', 'exa', '--from-env', 'MISSING_CLI_VAR', '--json']);
    expect(unset.exitCode).toBe(2);
    expect(JSON.parse(unset.stdout).code).toBe('creds_env_missing');

    const stored = await runCliSubprocess(
      ['set', 'exa', '--offline-capable', '--from-env', 'DEMO_CLI_VAR', '--json'],
      { env: { DEMO_CLI_VAR: envVal } },
    );
    expect(stored.exitCode).toBe(0);
    expect(stored.stdout).not.toContain(envVal);
    expect(stored.stderr).not.toContain(envVal);

    const piped = await runCliSubprocess(
      ['set', 'firecrawl', '--kind', 'bearer', '--mutating', '--stdin', '--json'],
      { stdin: stdinVal + '\n' },
    );
    expect(piped.exitCode).toBe(0);
    expect(piped.stdout).not.toContain(stdinVal);
    expect(piped.stderr).not.toContain(stdinVal);

    const status = await runCliSubprocess(['status', '--ids', 'exa:default,firecrawl:default,missing:default', '--json']);
    expect(status.exitCode).toBe(0);
    const parsed = JSON.parse(status.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.authoritative).toBe(true);
    expect(parsed.credentials['exa:default'].readiness).toBe('ready');
    expect(parsed.credentials['exa:default'].offline_capable).toBe(true);
    expect(parsed.credentials['firecrawl:default'].readiness).toBe('ready');
    expect(parsed.credentials['firecrawl:default'].mutating).toBe(true);
    expect(parsed.credentials['missing:default'].readiness).toBe('missing');
    expect(status.stdout).not.toContain(envVal);
    expect(status.stdout).not.toContain(stdinVal);
  });

  it('supports --flag=value syntax, rejects unknown flags and invalid env var names without echoing values, and degrades gracefully when trace logDir is unwritable', async () => {
    const val = synthVal('equals-syntax');
    const eqRes = await runInProcess([
      'set', 'exa',
      '--account=staging',
      '--kind=bearer',
      '--scopes=search,read',
      '--label=Staging key',
      '--offline-capable',
      '--from-env=DEMO_EQ',
      '--json',
    ], { env: { DEMO_EQ: val } });
    expect(eqRes.exitCode).toBe(0);
    expect(JSON.parse(eqRes.stdout).credential).toMatchObject({
      id: 'exa:staging',
      kind: 'bearer',
      scopes: ['search', 'read'],
      label: 'Staging key',
      offline_capable: true,
    });

    const stEq = await runInProcess(['status', '--ids=exa:staging,absent:one', '--json']);
    expect(stEq.exitCode).toBe(0);
    expect(JSON.parse(stEq.stdout).credentials['exa:staging'].readiness).toBe('ready');
    expect(JSON.parse(stEq.stdout).credentials['absent:one'].readiness).toBe('missing');

    // Unknown flag with secret value never echoes the value
    const leakedProbe = synthVal('unknown-flag-val');
    const unk = await runInProcess(['set', 'exa', '--token', leakedProbe, '--from-env', 'DEMO_EQ', '--json'], {
      env: { DEMO_EQ: val },
    });
    expect(unk.exitCode).toBe(2);
    expect(unk.stdout).not.toContain(leakedProbe);
    expect(unk.stderr).not.toContain(leakedProbe);

    // Passing a secret directly to --from-env rejects and never echoes it
    const badEnvNameProbe = ['bad', 'secret', 'not-a-var'].join('-');
    const badEnvName = await runInProcess(['set', 'exa', '--from-env', badEnvNameProbe, '--json']);
    expect(badEnvName.exitCode).toBe(2);
    expect(badEnvName.stdout).not.toContain(badEnvNameProbe);
    expect(badEnvName.stderr).not.toContain(badEnvNameProbe);

    // Human status and help outputs work cleanly without leaking secrets
    const humanStatus = await runInProcess(['status']);
    expect(humanStatus.exitCode).toBe(0);
    expect(humanStatus.stdout).toContain('exa:staging');
    expect(humanStatus.stdout).toContain('readiness=ready');
    expect(humanStatus.stdout).not.toContain(val);

    const setHelp = await runInProcess(['set', '--help']);
    expect(setHelp.exitCode).toBe(0);
    expect(setHelp.stdout).toContain('--from-env');
    expect(setHelp.stdout).toContain('--replace');

    const statusHelp = await runInProcess(['status', '--help']);
    expect(statusHelp.exitCode).toBe(0);
    expect(statusHelp.stdout).toContain('--ids');

    // Unwritable trace path (pointing logDir at an existing regular file) degrades without crashing or leaking
    const unwritableLogDir = vaultPath; // vaultPath is a regular file from the earlier set
    const faultVal = synthVal('unwritable-trace-secret');
    const brokenVault: GrantVault = {
      async get() { return null; },
      async put() { throw new Error('unused'); },
      async list() { return []; },
      async delete() { return false; },
      async getClient() { return null; },
      async putClient() {},
      async deleteClient() { return false; },
      async listClients() { return []; },
      async getClientById() { return null; },
      async casUpdateTokens() { throw new Error('unused'); },
      async commitGrant() { throw new Error('fault containing ' + faultVal); },
    };
    const degraded = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], {
      vault: brokenVault,
      env: { V: faultVal },
      logDir: unwritableLogDir,
    });
    expect(degraded.exitCode).toBe(1);
    const degradedBody = JSON.parse(degraded.stdout);
    expect(degradedBody.code).toBe('creds_internal');
    expect(degradedBody.trace_path).toBeUndefined();
    expect(degraded.stdout).not.toContain(faultVal);
    expect(degraded.stderr).not.toContain(faultVal);
  });

  it('refuses unsupported flags on export/list/remove/import before touching the vault (blocks full-vault export via --account)', async () => {
    const vault = new FileVaultBackend(vaultPath);
    await vault.commitGrant({
      entry: {
        id: 'exa:staging',
        provider: 'exa',
        kind: 'api_key',
        client_ref: 'byo',
        secret: { token: synthVal('export-guard-staging') },
        meta: { account: 'staging', connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });
    const outFile = join(home, 'should-not-exist.bundle.json');

    const badExport = await runInProcess(['export', '--out', outFile, '--account', 'staging', '--json']);
    expect(badExport.exitCode).toBe(2);
    expect(JSON.parse(badExport.stdout).code).toBe('creds_input_invalid');
    expect(existsSync(outFile)).toBe(false);

    // End-to-end through src/cli.ts (where CLI_FLAG_REGISTRY allows --account on creds)
    const proc = Bun.spawnSync({
      cmd: [process.execPath, join(REPO, 'src/cli.ts'), 'creds', 'export', '--out', outFile, '--account', 'staging', '--json'],
      env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: join(home, '.gbrain') },
    });
    expect(proc.exitCode).toBe(2);
    expect(existsSync(outFile)).toBe(false);

    for (const badArgs of [
      ['list', '--account', 'staging', '--json'],
      ['remove', 'exa:staging', '--account', 'staging', '--json'],
      ['import', outFile, '--replace', '--json'],
    ]) {
      const r = await runInProcess(badArgs);
      expect(r.exitCode).toBe(2);
      expect(JSON.parse(r.stdout).code).toBe('creds_input_invalid');
    }
  });

  it('never leaks unquoted tokens from a corrupt credentials.json in stderr, JSON, or trace files', async () => {
    const otherSecret = ['OTHER', 'VAULT', 'TOKEN', '999'].join('');
    mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
    writeFileSync(vaultPath, `{ "version": 1, "credentials": { "other:default": ${otherSecret} } }`, { mode: 0o600 });

    const statusRes = await runInProcess(['status', '--json']);
    expect(statusRes.exitCode).toBe(1);
    expect(statusRes.stdout).not.toContain(otherSecret);
    expect(statusRes.stderr).not.toContain(otherSecret);
    const statusBody = JSON.parse(statusRes.stdout);
    expect(statusBody.code).toBe('creds_internal');
    if (statusBody.trace_path) {
      expect(readFileSync(statusBody.trace_path, 'utf-8')).not.toContain(otherSecret);
    }

    const setRes = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], {
      env: { V: synthVal('corrupt-vault-set') },
    });
    expect(setRes.exitCode).toBe(1);
    expect(setRes.stdout).not.toContain(otherSecret);
    expect(setRes.stderr).not.toContain(otherSecret);
    const setBody = JSON.parse(setRes.stdout);
    expect(setBody.code).toBe('creds_internal');
    if (setBody.trace_path) {
      expect(readFileSync(setBody.trace_path, 'utf-8')).not.toContain(otherSecret);
    }
  });

  it('rejects embedded horizontal tabs, invalid UTF-8 stdin bytes, and commas/colons in --account while preserving existing credentials', async () => {
    const orig = synthVal('keep-original');
    const seed = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], { env: { V: orig } });
    expect(seed.exitCode).toBe(0);

    const withTab = ['part1', 'part2'].join('	');
    const tabEnv = await runInProcess(['set', 'exa', '--replace', '--from-env', 'V', '--json'], { env: { V: withTab } });
    expect(tabEnv.exitCode).toBe(2);
    expect(JSON.parse(tabEnv.stdout).code).toBe('creds_secret_empty');

    const tabStdin = await runInProcess(['set', 'exa', '--replace', '--stdin', '--json'], {
      stdinIsTTY: false,
      readStdin: async () => ({ ok: true, text: withTab, raw: Buffer.from(withTab) }),
    });
    expect(tabStdin.exitCode).toBe(2);
    expect(JSON.parse(tabStdin.stdout).code).toBe('creds_secret_empty');

    const badUtf8 = Buffer.from([0x61, 0xff, 0xfe, 0x62]);
    const utf8Stdin = await runInProcess(['set', 'exa', '--replace', '--stdin', '--json'], {
      stdinIsTTY: false,
      readStdin: async () => ({ ok: true, text: badUtf8.toString('utf8'), raw: badUtf8 }),
    });
    expect(utf8Stdin.exitCode).toBe(2);
    expect(JSON.parse(utf8Stdin.stdout).code).toBe('creds_input_invalid');

    const vault = new FileVaultBackend(vaultPath);
    expect((await vault.get('exa:default'))?.secret.token).toBe(orig);

    for (const badAcct of ['a,b', 'a:b']) {
      const r = await runInProcess(['set', 'exa', '--account', badAcct, '--from-env', 'V', '--json'], {
        env: { V: synthVal('acct-check') },
      });
      expect(r.exitCode).toBe(2);
      expect(JSON.parse(r.stdout).code).toBe('creds_input_invalid');
    }
  });

  it('requires atomic GrantVault CAS writes (refuses non-GrantVault without calling put) and accepts prototype-named providers like constructor', async () => {
    let putCalled = false;
    const nonCasVault: CredentialVault = {
      async get() { return null; },
      async put() { putCalled = true; },
      async list() { return []; },
      async delete() { return false; },
      async getClient() { return null; },
      async putClient() {},
      async deleteClient() { return false; },
    };
    const refused = await runInProcess(['set', 'exa', '--from-env', 'V', '--json'], {
      vault: nonCasVault,
      env: { V: synthVal('non-cas') },
    });
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).code).toBe('creds_internal');
    expect(putCalled).toBe(false);

    const proto = await runInProcess(['set', 'constructor', '--from-env', 'V', '--json'], {
      env: { V: synthVal('proto-provider') },
    });
    expect(proto.exitCode).toBe(0);
    expect(JSON.parse(proto.stdout).credential.id).toBe('constructor:default');
  });

  it('fails closed on malformed expiry, missing BYO OAuth client record, and normalizes --ids account case', async () => {
    const vault = new FileVaultBackend(vaultPath);
    await vault.commitGrant({
      entry: {
        id: 'acme:bad-expiry',
        provider: 'acme',
        kind: 'bearer',
        client_ref: 'byo',
        secret: { token: synthVal('bad-exp'), expiry: 'not-a-date' },
        meta: { account: 'bad-expiry', connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });
    await vault.commitGrant({
      entry: {
        id: 'acme:blank-expiry',
        provider: 'acme',
        kind: 'bearer',
        client_ref: 'byo',
        secret: { token: synthVal('blank-exp'), expiry: '' },
        meta: { account: 'blank-expiry', connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });
    await vault.commitGrant({
      entry: {
        id: 'exa:work',
        provider: 'exa',
        kind: 'api_key',
        client_ref: 'byo',
        secret: { token: synthVal('work-case') },
        meta: { account: 'work', connected_at: '2026-12-01T00:00:00.000Z' },
      },
      expectedGeneration: null,
    });
    await vault.putClient({
      provider: 'google',
      client_id: 'byo-client.apps.googleusercontent.com',
      client_secret: ['demo', 'byo', 'secret', '002'].join('-'),
      created_at: '2026-12-01T00:00:00.000Z',
    });
    await vault.commitGrant({
      entry: {
        id: 'google:byo@example.com',
        provider: 'google',
        kind: 'oauth2',
        client_ref: 'byo',
        secret: {
          access_token: ['ya29', 'exp', 'byo'].join('.'),
          refresh_token: ['1//', 'ref', 'byo'].join(''),
          expiry: fixedOffsetIso(-2 * HOUR_MS),
        },
        meta: {
          account: 'byo@example.com',
          client_id: 'byo-client.apps.googleusercontent.com',
          connected_at: '2026-12-01T00:00:00.000Z',
        },
      },
      expectedGeneration: null,
    });

    const beforeRemove = await runInProcess(['status', '--ids', 'acme:bad-expiry,acme:blank-expiry,exa:Work,google:BYO@EXAMPLE.COM', '--json']);
    expect(beforeRemove.exitCode).toBe(0);
    const body1 = JSON.parse(beforeRemove.stdout);
    expect(body1.credentials['acme:bad-expiry'].readiness).toBe('expired');
    expect(body1.credentials['acme:blank-expiry'].readiness).toBe('expired');
    expect(body1.credentials['exa:work'].readiness).toBe('ready');
    expect(body1.credentials['google:byo@example.com'].readiness).toBe('ready');

    // Removing the BYO client record makes the expired OAuth grant non-refreshable -> expired
    await vault.deleteClient('google');
    const afterRemove = await runInProcess(['status', '--ids', 'google:byo@example.com', '--json']);
    expect(afterRemove.exitCode).toBe(0);
    expect(JSON.parse(afterRemove.stdout).credentials['google:byo@example.com'].readiness).toBe('expired');
  });

  it('#13947: the command printed for a duplicate replaces the account it was about and leaves the other keys alone', async () => {
    const shim = join(home, 'gbrain');
    writeFileSync(shim, `#!/bin/sh\nexec bun run ${REPO}/src/cli.ts "$@"\n`, { mode: 0o755 });
    const vault = new FileVaultBackend(vaultPath);
    const tokens = async (): Promise<Record<string, string | undefined>> => Object.fromEntries(await Promise.all(
      ['default', 'reports', "it's;$home"].map(async a => [a, (await vault.get(`demo:${a}`))?.secret.token])));
    const expected: Record<string, string> = {};
    for (const account of ['default', 'reports', "it's;$HOME"]) {
      expected[account.toLowerCase()] = synthVal(`first-${Object.keys(expected).length}`);
      const saved = await runInProcess(['set', 'demo', '--account', account, '--from-env', 'V'], { env: { V: expected[account.toLowerCase()]! } });
      expect(saved.exitCode).toBe(0);
    }

    for (const account of Object.keys(expected)) {
      const refused = await runInProcess(['set', 'demo', ...(account === 'default' ? [] : ['--account', account]), '--from-env', 'V', '--json'], { env: { V: 'unused' } });
      const { code, error } = JSON.parse(refused.stdout);
      expect(code).toBe('creds_already_exists');
      expect(await tokens()).toEqual(expected);

      const printed = /gbrain creds set .*? --from-env <VAR>/.exec(error.fix)![0].replace('<provider>', 'demo').replace('<VAR>', 'NEXT_VALUE');
      expected[account] = synthVal(`next-${Object.keys(expected).indexOf(account)}`);
      const run = Bun.spawnSync(['sh', '-c', printed], {
        cwd: home,
        env: { PATH: `${home}:${process.env.PATH}`, HOME: home, GBRAIN_HOME: home, GBRAIN_NON_INTERACTIVE: '1', NEXT_VALUE: expected[account]! },
        stderr: 'pipe',
      });
      expect(run.stderr.toString()).not.toContain('nothing stored');
      expect(run.exitCode).toBe(0);
      expect(await tokens()).toEqual(expected);
    }
  }, 60_000);

  it('#13947: no other advice for a refused save names a command that would write another account', async () => {
    const { CredentialError } = await import('../src/core/creds/errors.ts');
    const { CODES } = await import('../src/core/error-registry.ts');
    const advice = (['creds_already_exists', 'creds_env_missing', 'creds_secret_empty', 'creds_stdin_tty'] as const)
      .flatMap(code => [new CredentialError(code).fix, CODES[code].suggestion ?? '']);
    let example = '';
    await runInProcess(['set', 'demo', '--account', 'reports', '--stdin'], {
      readStdin: async e => { example = e; return { ok: false, reason: 'timeout', message: e }; },
    });
    expect(example).toContain('demo --account reports --stdin');
    for (const text of [...advice, example]) {
      for (const [command] of text.matchAll(/gbrain creds set (?:<|demo).*?--(?:stdin|from-env)/g)) expect(command).toContain('--account');
    }
  });

  it('every new creds_* CredentialError resolves its per-code doc_url anchor in docs/guides/credential-vault.md', () => {
    const guide = readFileSync(join(REPO, 'docs/guides/credential-vault.md'), 'utf-8');
    const codes = [
      'creds_env_missing',
      'creds_secret_empty',
      'creds_stdin_tty',
      'creds_input_invalid',
      'creds_already_exists',
      'creds_internal',
    ] as const;
    const { CredentialError } = require('../src/core/creds/errors.ts') as typeof import('../src/core/creds/errors.ts');
    for (const code of codes) {
      const err = new CredentialError(code);
      expect(err.doc_url).toEndWith(`docs/guides/credential-vault.md#${code}`);
      expect(guide).toContain(`<a id="${code}"></a>`);
    }
  });
});
